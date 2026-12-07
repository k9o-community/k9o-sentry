import { describe, expect, test } from "bun:test";
import {
  captureException,
  createRelease,
  deployRelease,
  resolveIssue,
  ignoreIssue,
  assignIssue,
  parseDsn,
  refusingSender,
  SENTRY_MANAGEMENT_ROLE,
  type AuthenticatedSender,
  type EgressFetch,
  type SenderRequest,
  type SenderResponse,
} from "../src/outbound.ts";
import { ExtensionError } from "../src/error.ts";

type Call = { role: string; request: SenderRequest };

function fakeSender(res: Partial<SenderResponse> = {}): { sender: AuthenticatedSender; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    sender: {
      async send(role, request) {
        calls.push({ role, request });
        return { status: 200, headers: {}, body: '{"id":"abc"}', ...res };
      },
    },
  };
}

async function code(p: Promise<unknown>): Promise<ExtensionError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ExtensionError);
    return e as ExtensionError;
  }
  throw new Error("expected rejection");
}

const DSN = "https://0123456789abcdef0123456789abcdef@o123.ingest.sentry.io/789";
const KEY = "0123456789abcdef0123456789abcdef";

type EgressCall = { url: string; init: { method: string; headers: Record<string, string>; body: string } };

function fakeEgress(res: { status?: number; headers?: Record<string, string>; body?: string } = {}): {
  egress: EgressFetch;
  calls: EgressCall[];
} {
  const calls: EgressCall[] = [];
  return {
    calls,
    egress: async (url, init) => {
      calls.push({ url, init });
      return new Response(res.body ?? "{}", { status: res.status ?? 200, headers: res.headers ?? {} });
    },
  };
}

function eventOf(c: EgressCall) {
  return JSON.parse(c.init.body.split("\n")[2]!);
}

describe("parseDsn", () => {
  test("accepts a SaaS and a self-hosted https DSN", () => {
    expect(parseDsn(DSN)).toEqual({ host: "o123.ingest.sentry.io", publicKey: KEY, projectId: "789" });
    expect(parseDsn("https://abcdef1234@sentry.example.com/12/")).toEqual({ host: "sentry.example.com", publicKey: "abcdef1234", projectId: "12" });
    expect(parseDsn("https://abcdef1234@SENTRY.EXAMPLE.COM./5").host).toBe("sentry.example.com");
  });

  test("refuses non-https, password, port, query, fragment, extra path, IP literal, bad key, bad project id, non-strings", () => {
    const bad: unknown[] = [
      "http://abcdef1234@o1.ingest.sentry.io/1",
      "https://abcdef1234:pw@o1.ingest.sentry.io/1",
      "https://abcdef1234@o1.ingest.sentry.io:8443/1",
      "https://abcdef1234@o1.ingest.sentry.io/1?x=1",
      "https://abcdef1234@o1.ingest.sentry.io/1#f",
      "https://abcdef1234@o1.ingest.sentry.io/a/1",
      "https://abcdef1234@o1.ingest.sentry.io/",
      "https://abcdef1234@10.0.0.5/1",
      "https://abcdef1234@[::1]/1",
      "https://abcdef1234@localhost/1",
      "https://@o1.ingest.sentry.io/1",
      "https://short@o1.ingest.sentry.io/1",
      "https://abcdef12%2F34@o1.ingest.sentry.io/1",
      "https://abcdef1234@o1.ingest.sentry.io/1 2",
      "not a url",
      "",
      5,
      null,
      undefined,
      "https://abcdef1234@o1.ingest.sentry.io/" + "9".repeat(65),
    ];
    for (const d of bad) {
      let err: unknown;
      try {
        parseDsn(d);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ExtensionError);
      expect((err as ExtensionError).code).toBe("SENTRY_VALIDATION_ERROR");
      // the message must not echo the DSN (it carries the key)
      expect((err as ExtensionError).message).not.toContain("abcdef1234");
    }
  });
});

describe("captureException request shape", () => {
  test("POSTs to the DSN's own host at /api/<projectId>/envelope/ with the public key as a query parameter and no credential header", async () => {
    const { egress, calls } = fakeEgress();
    const err = new Error("boom");
    await captureException(err, DSN, { environment: "staging", release: "1.2.3", tags: { a: "b" } }, egress);
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(init.method).toBe("POST");
    const u = new URL(url);
    expect(u.protocol).toBe("https:");
    expect(u.host).toBe("o123.ingest.sentry.io");
    expect(u.pathname).toBe("/api/789/envelope/");
    expect(u.searchParams.get("sentry_key")).toBe(KEY);
    expect(u.searchParams.get("sentry_version")).toBe("7");
    expect([...u.searchParams.keys()].sort()).toEqual(["sentry_key", "sentry_version"]);
    expect(init.headers).toEqual({ "Content-Type": "application/x-sentry-envelope" });
    const names = Object.keys(init.headers).map((h) => h.toLowerCase());
    expect(names).not.toContain("authorization");
    expect(names).not.toContain("x-sentry-auth");
    // the key is a query parameter only: not in the body
    expect(init.body).not.toContain(KEY);

    const lines = init.body.split("\n");
    expect(lines).toHaveLength(3);
    const envHeader = JSON.parse(lines[0]!);
    expect(envHeader.event_id).toMatch(/^[0-9a-f]{32}$/);
    expect(typeof envHeader.sent_at).toBe("string");
    expect(JSON.parse(lines[1]!)).toEqual({ type: "event" });
    const event = JSON.parse(lines[2]!);
    expect(event.event_id).toBe(envHeader.event_id);
    expect(event.level).toBe("error");
    expect(event.exception.values[0].type).toBe("Error");
    expect(event.exception.values[0].value).toBe("boom");
    expect(event.environment).toBe("staging");
    expect(event.release).toBe("1.2.3");
    expect(event.tags).toEqual({ a: "b" });
  });

  test("uses the host of the DSN it is given (self-hosted), never a fixed one", async () => {
    const { egress, calls } = fakeEgress();
    await captureException(new Error("x"), "https://abcdef1234@sentry.example.com/3", {}, egress);
    expect(new URL(calls[0]!.url).host).toBe("sentry.example.com");
  });

  test("environment defaults to production", async () => {
    const { egress, calls } = fakeEgress();
    await captureException(new Error("x"), DSN, undefined, egress);
    expect(eventOf(calls[0]!).environment).toBe("production");
  });
});

describe("captureException validation (no call made)", () => {
  test("rejects a bad DSN and non-Error input before any send", async () => {
    const { egress, calls } = fakeEgress();
    for (const d of ["", "a/b", "../x", "https://k@o1.ingest.sentry.io/1", "7?x=1", 5 as unknown as string]) {
      expect((await code(captureException(new Error("e"), d, {}, egress))).code).toBe("SENTRY_VALIDATION_ERROR");
    }
    expect((await code(captureException("nope" as unknown as Error, DSN, {}, egress))).code).toBe("SENTRY_VALIDATION_ERROR");
    expect(calls).toHaveLength(0);
  });
});

describe("captureException error mapping", () => {
  const run = (res: { status?: number; headers?: Record<string, string>; body?: string }) =>
    captureException(new Error("e"), DSN, {}, fakeEgress(res).egress);

  test("401 and 403 -> auth failed with status", async () => {
    for (const status of [401, 403]) {
      const e = await code(run({ status }));
      expect(e.code).toBe("SENTRY_AUTH_FAILED");
      expect(e.details?.["status"]).toBe(status);
    }
  });

  test("429 -> rate limited with retry-after", async () => {
    const e = await code(run({ status: 429, headers: { "Retry-After": "30" } }));
    expect(e.code).toBe("SENTRY_RATE_LIMITED");
    expect(e.details?.["retryAfter"]).toBe("30");
  });

  test("400 and 500 -> api error with truncated body", async () => {
    const e = await code(run({ status: 400, body: "y".repeat(5000) }));
    expect(e.code).toBe("SENTRY_API_ERROR");
    expect(e.message.startsWith("Sentry API error 400: ")).toBe(true);
    expect(String(e.details?.["body"]).length).toBeLessThan(600);
    expect((await code(run({ status: 500, body: "boom" }))).code).toBe("SENTRY_API_ERROR");
  });

  test("a redirect or other non-2xx -> api error", async () => {
    for (const status of [300, 302, 404]) {
      expect((await code(run({ status }))).code).toBe("SENTRY_API_ERROR");
    }
  });

  test("2xx resolves", async () => {
    await run({ status: 200 });
    await run({ status: 202, body: "" });
  });

  test("a platform egress failure -> SENTRY_EGRESS_FAILED, and the error never carries the DSN key or URL", async () => {
    const egress: EgressFetch = async () => {
      throw new Error(`blocked: https://o123.ingest.sentry.io/api/789/envelope/?sentry_key=${KEY}`);
    };
    const e = await code(captureException(new Error("e"), DSN, {}, egress));
    expect(e.code).toBe("SENTRY_EGRESS_FAILED");
    expect(JSON.stringify({ m: e.message, d: e.details })).not.toContain(KEY);
    expect(e.message).not.toContain("blocked");
  });
});

describe("refusingSender (production default for the management operations)", () => {
  test("management calls reject with SENTRY_CREDENTIAL_BROKER_UNAVAILABLE and make no fetch", async () => {
    const realFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response("{}");
    }) as unknown as typeof fetch;
    try {
      const direct = await code(refusingSender.send(SENTRY_MANAGEMENT_ROLE, { method: "PUT", url: "/api/0/issues/1/" }));
      expect(direct.code).toBe("SENTRY_CREDENTIAL_BROKER_UNAVAILABLE");
      expect(direct.message).toContain("authenticated-send");
      const mgmt: Array<() => Promise<unknown>> = [
        () => createRelease("org", { version: "1", environment: "p", projects: ["a"] }),
        () => deployRelease("org", "1", "prod"),
        () => resolveIssue("1"),
        () => ignoreIssue("1"),
        () => assignIssue("1", "user:1"),
      ];
      for (const call of mgmt) {
        expect((await code(call())).code).toBe("SENTRY_CREDENTIAL_BROKER_UNAVAILABLE");
      }
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("captureException optional context fields (user, request, breadcrumbs)", () => {
  test("forwarded into the event when given, absent when not", async () => {
    const a = fakeEgress();
    const user = { id: "u1", email: "a@b.c" };
    const request = { url: "https://x/y", method: "GET", headers: { Accept: "a" } };
    const breadcrumbs = [{ timestamp: "2026-01-01T00:00:00Z", category: "nav", message: "m" }];
    await captureException(new Error("e"), DSN, { user, request, breadcrumbs }, a.egress);
    const ev = eventOf(a.calls[0]!);
    expect(ev.user).toEqual(user);
    expect(ev.request).toEqual(request);
    expect(ev.breadcrumbs).toEqual({ values: breadcrumbs });
    const b = fakeEgress();
    await captureException(new Error("e"), DSN, {}, b.egress);
    const ev2 = eventOf(b.calls[0]!);
    expect("user" in ev2).toBe(false);
    expect("request" in ev2).toBe(false);
    expect("breadcrumbs" in ev2).toBe(false);
  });

  test("credential-bearing request headers are filtered before they leave (any case, unlisted names too); others and the other request fields pass", async () => {
    const { egress, calls } = fakeEgress();
    const request = {
      url: "https://app.example/x",
      method: "POST",
      headers: {
        Authorization: "Bearer secret-token",
        COOKIE: "sid=abc",
        "x-api-key": "k-123",
        "Proxy-Authorization": "Basic zzz",
        "PRIVATE-TOKEN": "glpat-1",
        "X-Vendor-Session": "sess-9",
        Accept: "application/json",
        "User-Agent": "ua",
      },
    };
    await captureException(new Error("e"), DSN, { request }, egress);
    const body = calls[0]!.init.body;
    for (const leaked of ["secret-token", "sid=abc", "k-123", "zzz", "glpat-1", "sess-9"]) expect(body.includes(leaked)).toBe(false);
    const ev = JSON.parse(body.split("\n")[2]!);
    expect(ev.request.headers.Authorization).toBe("[Filtered]");
    expect(ev.request.headers.COOKIE).toBe("[Filtered]");
    expect(ev.request.headers["PRIVATE-TOKEN"]).toBe("[Filtered]");
    expect(ev.request.headers["X-Vendor-Session"]).toBe("[Filtered]");
    expect(ev.request.headers.Accept).toBe("application/json");
    expect(ev.request.headers["User-Agent"]).toBe("ua");
    expect(ev.request.url).toBe("https://app.example/x");
    expect(ev.request.method).toBe("POST");
    expect(request.headers.Authorization).toBe("Bearer secret-token");
  });

  test("malformed user / request / breadcrumbs rejected with no call", async () => {
    const { egress, calls } = fakeEgress();
    const bad: unknown[] = [{ user: "x" }, { user: [] }, { request: 5 }, { request: [] }, { breadcrumbs: {} }, { breadcrumbs: "x" }];
    for (const ctx of bad) {
      expect((await code(captureException(new Error("e"), DSN, ctx as never, egress))).code).toBe("SENTRY_VALIDATION_ERROR");
    }
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Management API (ported from root B), role sentry-management
// ---------------------------------------------------------------------------

function noCredential(r: SenderRequest) {
  const names = Object.keys(r.headers ?? {}).map((h) => h.toLowerCase());
  for (const bad of ["authorization", "x-sentry-auth", "x-api-key", "cookie"]) {
    expect(names).not.toContain(bad);
  }
  expect(r.url.startsWith("/api/0/")).toBe(true);
  expect(r.url.includes("://")).toBe(false);
  expect(r.body ?? "").not.toContain("sentry_key");
}

const JSON_HEADERS = { Accept: "application/json", "Content-Type": "application/json" };

async function expectStatuses(call: (s: AuthenticatedSender) => Promise<unknown>) {
  const cases: Array<[Partial<SenderResponse>, string]> = [
    [{ status: 401 }, "SENTRY_AUTH_FAILED"],
    [{ status: 403 }, "SENTRY_AUTH_FAILED"],
    [{ status: 404 }, "SENTRY_NOT_FOUND"],
    [{ status: 429, headers: { "Retry-After": "7" } }, "SENTRY_RATE_LIMITED"],
    [{ status: 400, body: "bad" }, "SENTRY_API_ERROR"],
    [{ status: 500, body: "boom" }, "SENTRY_API_ERROR"],
    [{ status: 302 }, "SENTRY_API_ERROR"],
  ];
  for (const [res, want] of cases) {
    const e = await code(call(fakeSender(res).sender));
    expect(e.code).toBe(want);
    if (want === "SENTRY_RATE_LIMITED") expect(e.details?.["retryAfter"]).toBe("7");
  }
}

describe("createRelease", () => {
  const REL = {
    version: "1.2.3",
    environment: "production",
    projects: ["web", "api"],
    commitSha: "abc",
    authorName: "Al",
    authorEmail: "al@x.y",
    ref: "main",
    url: "https://x/r",
    dateReleased: "2026-01-01T00:00:00Z",
  };

  test("request shape + mapping", async () => {
    const { sender, calls } = fakeSender({ body: JSON.stringify({ version: "1.2.3", dateCreated: "t", extra: 1 }) });
    const out = await createRelease("my-org", REL, sender);
    const { role, request: r } = calls[0]!;
    expect(role).toBe("sentry-management");
    expect(SENTRY_MANAGEMENT_ROLE).toBe("sentry-management");
    expect(r.method).toBe("POST");
    expect(r.url).toBe("/api/0/organizations/my-org/releases/");
    expect(r.headers).toEqual(JSON_HEADERS);
    noCredential(r);
    expect(JSON.parse(r.body!)).toEqual({
      version: "1.2.3",
      projects: ["web", "api"],
      commits: [{ id: "abc", author_name: "Al", author_email: "al@x.y" }],
      ref: "main",
      url: "https://x/r",
      dateReleased: "2026-01-01T00:00:00Z",
    });
    expect(out).toEqual({ version: "1.2.3", dateCreated: "t" });
  });

  test("minimal body omits optional fields (environment is not sent)", async () => {
    const { sender, calls } = fakeSender({ body: JSON.stringify({ version: "1", dateCreated: "t" }) });
    await createRelease("o", { version: "1", environment: "p", projects: ["a"] }, sender);
    expect(JSON.parse(calls[0]!.request.body!)).toEqual({ version: "1", projects: ["a"] });
  });

  test("validation rejects with no call", async () => {
    const { sender, calls } = fakeSender({ body: "{}" });
    const ok = { version: "1", environment: "p", projects: ["a"] };
    const bad: Array<[string, unknown]> = [
      ["", ok], ["a/b", ok], ["..", ok], ["o", null],
      ["o", { ...ok, version: "" }], ["o", { ...ok, version: "v".repeat(201) }],
      ["o", { ...ok, environment: "" }], ["o", { ...ok, projects: [] }],
      ["o", { ...ok, projects: "web" }], ["o", { ...ok, projects: [""] }], ["o", { ...ok, projects: [5] }],
    ];
    for (const [org, rel] of bad) {
      expect((await code(createRelease(org, rel as never, sender))).code).toBe("SENTRY_VALIDATION_ERROR");
    }
    expect(calls).toHaveLength(0);
  });

  test("status mapping and malformed response", async () => {
    await expectStatuses((s) => createRelease("o", { version: "1", environment: "p", projects: ["a"] }, s));
    for (const body of ["not json", "[]", "{}", JSON.stringify({ version: "1" })]) {
      const e = await code(
        createRelease("o", { version: "1", environment: "p", projects: ["a"] }, fakeSender({ body }).sender),
      );
      expect(e.code).toBe("SENTRY_API_ERROR");
    }
  });
});

describe("deployRelease", () => {
  test("request shape; version encoded; any 2xx body resolves", async () => {
    const { sender, calls } = fakeSender({ status: 201, body: "" });
    expect(await deployRelease("my-org", "app@1.0+build 5", "staging", sender)).toBeUndefined();
    const { role, request: r } = calls[0]!;
    expect(role).toBe("sentry-management");
    expect(r.method).toBe("POST");
    expect(r.url).toBe("/api/0/organizations/my-org/releases/app%401.0%2Bbuild%205/deploys/");
    expect(r.headers).toEqual(JSON_HEADERS);
    noCredential(r);
    expect(JSON.parse(r.body!)).toEqual({ environment: "staging" });
  });

  test("validation rejects with no call", async () => {
    const { sender, calls } = fakeSender({ status: 201 });
    const bad: Array<[string, string, string]> = [
      ["", "1", "e"], ["a b", "1", "e"], ["o", "", "e"], ["o", "  ", "e"], ["o", ".", "e"], ["o", "..", "e"],
      ["o", "a/b", "e"], ["o", "a\\b", "e"], ["o", "a\nb", "e"], ["o", "v".repeat(201), "e"], ["o", "1", ""],
    ];
    for (const [o, v, e] of bad) {
      expect((await code(deployRelease(o, v, e, sender))).code).toBe("SENTRY_VALIDATION_ERROR");
    }
    expect((await code(deployRelease("o", 5 as never, "e", sender))).code).toBe("SENTRY_VALIDATION_ERROR");
    expect(calls).toHaveLength(0);
  });

  test("status mapping", async () => {
    await expectStatuses((s) => deployRelease("o", "1", "e", s));
  });
});

describe("issue operations", () => {
  const ISSUE = { id: "42", status: "resolved", assignedTo: { type: "user", id: "7", name: "Al" }, junk: 1 };
  const ops: Array<[string, (id: string, s: AuthenticatedSender) => Promise<unknown>, Record<string, unknown>]> = [
    ["resolveIssue", (id, s) => resolveIssue(id, s), { status: "resolved" }],
    ["ignoreIssue", (id, s) => ignoreIssue(id, s), { status: "ignored" }],
    ["assignIssue", (id, s) => assignIssue(id, "user:7", s), { assignedTo: "user:7" }],
  ];

  for (const [name, call, body] of ops) {
    test(`${name}: request shape + mapping`, async () => {
      const { sender, calls } = fakeSender({ body: JSON.stringify(ISSUE) });
      const out = await call("42", sender);
      const { role, request: r } = calls[0]!;
      expect(role).toBe("sentry-management");
      expect(r.method).toBe("PUT");
      expect(r.url).toBe("/api/0/issues/42/");
      expect(r.headers).toEqual(JSON_HEADERS);
      noCredential(r);
      expect(JSON.parse(r.body!)).toEqual(body);
      expect(out).toEqual({ id: "42", status: "resolved", assignedTo: "Al" });
    });

    test(`${name}: issueId validated, path-safe`, async () => {
      const { sender, calls } = fakeSender({ body: JSON.stringify(ISSUE) });
      for (const id of ["", "a/b", "..", "1?x=1", "x".repeat(65), 5 as unknown as string]) {
        expect((await code(call(id, sender) as Promise<unknown>)).code).toBe("SENTRY_VALIDATION_ERROR");
      }
      expect(calls).toHaveLength(0);
    });

    test(`${name}: status mapping and malformed response`, async () => {
      await expectStatuses((s) => call("1", s));
      for (const body of ["nope", "[]", "{}", JSON.stringify({ id: "1" })]) {
        expect((await code(call("1", fakeSender({ body }).sender))).code).toBe("SENTRY_API_ERROR");
      }
    });
  }

  test("assignedTo mapping: string kept, null/absent omitted, object falls back to id", async () => {
    const run = async (assignedTo: unknown) =>
      resolveIssue("1", fakeSender({ body: JSON.stringify({ id: "1", status: "x", assignedTo }) }).sender);
    expect((await run("team:9")).assignedTo).toBe("team:9");
    expect("assignedTo" in (await run(null))).toBe(false);
    expect((await run({ id: "7" })).assignedTo).toBe("7");
    expect("assignedTo" in (await run({ type: "user" }))).toBe(false);
  });

  test("assignIssue validates assignee with no call", async () => {
    const { sender, calls } = fakeSender({ body: JSON.stringify(ISSUE) });
    for (const who of ["", "   ", undefined as never, 3 as never, "u".repeat(201)]) {
      const e = await code(assignIssue("1", who, sender));
      expect(e.code).toBe("SENTRY_VALIDATION_ERROR");
      expect(e.message).toContain("assignee");
    }
    expect(calls).toHaveLength(0);
  });
});
