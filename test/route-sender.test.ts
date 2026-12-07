import { describe, expect, test } from "bun:test";
import { createRouteSender } from "../src/route-sender.ts";
import { createRelease, resolveIssue, SENTRY_MANAGEMENT_ROLE } from "../src/outbound.ts";
import { handlers } from "../src/handlers.ts";

const CTX = { baseUrl: "https://gw.example.test", projectSlug: "proj", extensionSlug: "sentry", pluginToken: "tok-plugin-abc" };

function fakeFetch(reply: { ok?: boolean; status?: number; body: unknown }) {
  const calls: { url: string; init: { method: string; headers: Record<string, string>; body: string } }[] = [];
  const f = async (url: string, init: { method: string; headers: Record<string, string>; body: string }) => {
    calls.push({ url, init });
    return { ok: reply.ok ?? true, status: reply.status ?? 200, text: async () => (typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body)) };
  };
  return { f, calls };
}
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

describe("createRouteSender", () => {
  test("posts the path to the credential route for the management role with the plugin token, and decodes the reply", async () => {
    const { f, calls } = fakeFetch({ body: { data: { status: 201, headers: {}, body: b64('{"version":"1.2.3","dateCreated":"t"}'), bodyEncoding: "base64" } } });
    const out = await createRelease("my-org", { version: "1.2.3", environment: "production", projects: ["web"] }, createRouteSender(CTX, f));
    expect(out).toEqual({ version: "1.2.3", dateCreated: "t" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://gw.example.test/@proj/extensions/sentry/credentials/${SENTRY_MANAGEMENT_ROLE}/send`);
    expect(calls[0]!.url).toContain("/credentials/sentry-management/send");
    expect(calls[0]!.init.headers.authorization).toBe("Bearer tok-plugin-abc");
    const sent = JSON.parse(calls[0]!.init.body);
    expect(sent).toMatchObject({ method: "POST", path: "/api/0/organizations/my-org/releases/" });
    expect(sent).not.toHaveProperty("url");
    expect(JSON.stringify(sent.headers ?? {}).toLowerCase()).not.toContain("authorization");
  });

  test("the request carries no host or absolute URL anywhere", async () => {
    const { f, calls } = fakeFetch({ body: { data: { status: 200, headers: {}, body: '{"id":"7","status":"resolved"}' } } });
    await resolveIssue("7", createRouteSender(CTX, f));
    const sent = JSON.parse(calls[0]!.init.body);
    expect(sent.path).toBe("/api/0/issues/7/");
    expect(JSON.stringify(sent)).not.toMatch(/https?:\/\//);
    expect(Object.keys(sent).sort()).toEqual(["body", "headers", "method", "path"]);
  });

  test.each(["https://evil.test/api/0/issues/1/", "//evil.test/x", "api/0/issues/1/", "/a/../b", "/a/./b", "/a\\b", "/a\nb", ""])("refuses target %j before any call", async (target) => {
    const { f, calls } = fakeFetch({ body: {} });
    await expect(createRouteSender(CTX, f).send(SENTRY_MANAGEMENT_ROLE, { method: "GET", url: target })).rejects.toMatchObject({ code: "SENTRY_CREDENTIAL_BROKER_UNAVAILABLE" });
    expect(calls).toHaveLength(0);
  });

  test("a platform refusal carries its status and code only, not its message", async () => {
    const { f } = fakeFetch({ ok: false, status: 403, body: { error: { code: "K9O_DESTINATION_REFUSED", message: "leaks tok-plugin-abc" } } });
    const err = await createRouteSender(CTX, f).send(SENTRY_MANAGEMENT_ROLE, { method: "PUT", url: "/api/0/issues/1/" }).catch((e) => e);
    expect(err.code).toBe("SENTRY_CREDENTIAL_BROKER_UNAVAILABLE");
    expect(err.details).toEqual({ platformStatus: 403, platformCode: "K9O_DESTINATION_REFUSED" });
    expect(JSON.stringify(err.details) + err.message).not.toContain("tok-plugin-abc");
  });

  test("an unreadable reply is refused", async () => {
    const { f } = fakeFetch({ body: "<html>" });
    await expect(createRouteSender(CTX, f).send(SENTRY_MANAGEMENT_ROLE, { method: "PUT", url: "/api/0/issues/1/" })).rejects.toMatchObject({ code: "SENTRY_CREDENTIAL_BROKER_UNAVAILABLE" });
  });

  test("an upstream 401 reaches the operation's own error mapping", async () => {
    const { f } = fakeFetch({ body: { data: { status: 401, headers: {}, body: b64("nope"), bodyEncoding: "base64" } } });
    await expect(resolveIssue("7", createRouteSender(CTX, f))).rejects.toMatchObject({ code: "SENTRY_AUTH_FAILED", details: { status: 401 } });
  });
});

describe("handlers", () => {
  test("each declared function maps its payload to the operation, sending under the management role", async () => {
    const seen: { role: string; method: string; url: string }[] = [];
    const sender = {
      async send(role: string, r: { method: string; url: string }) {
        seen.push({ role, method: r.method, url: r.url });
        return { status: 200, headers: {}, body: '{"version":"v","dateCreated":"t","id":"9","status":"resolved"}' };
      },
    };
    await handlers.create_release({ orgSlug: "o", version: "v", environment: "p", projects: ["a"] }, { sender });
    await handlers.deploy_release({ orgSlug: "o", version: "v", environment: "p" }, { sender });
    await handlers.resolve_issue({ issueId: "9" }, { sender });
    await handlers.ignore_issue({ issueId: "9" }, { sender });
    await handlers.assign_issue({ issueId: "9", assignee: "user:1" }, { sender });
    expect(seen.map((s) => s.role)).toEqual(Array(5).fill("sentry-management"));
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      "POST /api/0/organizations/o/releases/",
      "POST /api/0/organizations/o/releases/v/deploys/",
      "PUT /api/0/issues/9/",
      "PUT /api/0/issues/9/",
      "PUT /api/0/issues/9/",
    ]);
  });
});
