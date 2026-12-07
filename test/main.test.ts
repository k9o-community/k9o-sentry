import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { manifest } from "../manifest.ts";
import * as main from "../src/main.ts";
import { install, uninstall, receiveAlert, RETIRED_MESSAGE } from "../src/main.ts";
import { handlers } from "../src/handlers.ts";
import { SentryErrorCode } from "../src/error.ts";

describe("sentry manifest", () => {
  test("slug is 'sentry'", () => {
    expect(manifest.slug).toBe("sentry");
  });

  test("attribution.trailblazer is omitted (platform-assigned)", () => {
    expect(manifest.attribution?.trailblazer).toBeUndefined();
  });

  test("declares no webhook subscribe permission until the ingress is built", () => {
    expect(manifest.permissions.some((p) => p.domain === "webhooks")).toBe(false);
  });

  test("declares no hooks and no webhookIngress", () => {
    expect(manifest.hooks).toBeUndefined();
    expect((manifest as Record<string, unknown>)["webhookIngress"]).toBeUndefined();
  });

  test("requires and permissions are exactly the ruled set: one management role, one authenticated_send grant, the ingest egress.fetch @binding", () => {
    expect(manifest.requires).toEqual([
      {
        role: "sentry-management",
        shape: "bearer",
        issuer: "operator-endpoint",
        purpose:
          "Creates and deploys releases and resolves, ignores and assigns issues through the Sentry management API. Bearer auth token; the operator binds the management API origin.",
      },
    ]);
    expect(manifest.requires![0]!.purpose!.length).toBeLessThanOrEqual(200);
    expect(manifest.permissions).toEqual([
      { domain: "egress", action: "fetch", qualifier: "@binding" },
      { domain: "egress", action: "authenticated_send", qualifier: ["sentry-management"] },
    ]);
    expect(JSON.stringify(manifest.requires)).not.toContain("destinationHosts");
  });

  test("declares the five management operations as sandbox functions of src/background.ts", () => {
    const fns = manifest.surfaces.background_logic!.functions!;
    expect(fns.map((f) => f.name)).toEqual(["create_release", "deploy_release", "resolve_issue", "ignore_issue", "assign_issue"]);
    for (const f of fns) {
      expect(f).toMatchObject({ runtime: "bun", tier: "sandbox", entry_point: "src/background.ts" });
      expect(typeof f.description).toBe("string");
    }
    expect(fns.map((f) => f.name).sort()).toEqual(Object.keys(handlers).sort());
  });

  test("manifest text keeps no stale markers", () => {
    const text = readFileSync(join(import.meta.dir, "..", "manifest.ts"), "utf8");
    expect(text).not.toContain("PENDING platform support");
    expect(text).not.toContain('"sentry-api"');
  });
});

describe("sentry install (retired)", () => {
  test("refuses with SENTRY_CREDENTIAL_BROKER_UNAVAILABLE whatever it is given", async () => {
    const cases: unknown[][] = [
      [],
      [{ config: { SENTRY_DSN: "https://k@o1.ingest.sentry.io/7", SENTRY_AUTH_TOKEN: "t" } }],
      [{}, {}],
    ];
    for (const args of cases) {
      let err: unknown;
      try {
        await install(...args);
      } catch (e) {
        err = e;
      }
      expect((err as { code?: string }).code).toBe(SentryErrorCode.CREDENTIAL_BROKER_UNAVAILABLE);
      expect((err as Error).message).toBe(RETIRED_MESSAGE);
    }
  });

  test("uninstall is a harmless no-op", () => {
    expect(uninstall()).toBeUndefined();
  });

  test("main.ts re-exports the outbound seam", () => {
    for (const k of ["captureException", "parseDsn", "platformEgress", "refusingSender", "SENTRY_MANAGEMENT_ROLE", "createRelease", "deployRelease", "resolveIssue", "ignoreIssue", "assignIssue"]) {
      expect((main as Record<string, unknown>)[k]).toBeDefined();
    }
  });
});

describe("sentry receiveAlert", () => {
  test("normalises Sentry webhook payload to SentryAlert shape", () => {
    const alert = receiveAlert({
      data: {
        issue: {
          id: "issue_123",
          title: "ZeroDivisionError: division by zero",
          level: "error",
          permalink: "https://sentry.io/issues/issue_123/",
          project: { slug: "my-project" },
          lastSeen: "2026-05-15T10:00:00Z",
          environment: "production",
        },
        event: { environment: "staging" },
      },
    });
    expect(alert).toEqual({
      id: "issue_123",
      title: "ZeroDivisionError: division by zero",
      level: "error",
      environment: "staging",
      url: "https://sentry.io/issues/issue_123/",
      project: "my-project",
      timestamp: "2026-05-15T10:00:00Z",
    });
  });

  test("falls back to defaults on a bare payload", () => {
    const alert = receiveAlert({ id: 5 });
    expect(alert.id).toBe("5");
    expect(alert.title).toBe("Unknown error");
    expect(alert.level).toBe("error");
    expect(alert.environment).toBe("production");
    expect(alert.project).toBe("");
  });
});

describe("no vendor-credential custody in src", () => {
  const srcDir = join(import.meta.dir, "..", "src");
  const files = readdirSync(srcDir).filter((f) => f.endsWith(".ts"));

  test("src has files to check", () => {
    expect(files).toContain("outbound.ts");
  });

  test("no src file mentions kibo, client_secret, refresh_token, an authorization header or process.env (the route sender sends the plugin token to the platform's own route)", () => {
    const offenders: string[] = [];
    for (const f of files) {
      const text = readFileSync(join(srcDir, f), "utf8");
      const needles = f === "route-sender.ts" ? [/kibo/i, /client_secret/i, /refresh_token/i, /process\.env/] : [/kibo/i, /client_secret/i, /refresh_token/i, /authorization/i, /process\.env/];
      for (const needle of needles) {
        if (needle.test(text)) offenders.push(`${f}: ${needle}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("outbound.ts does not import the extension client or call fetch", () => {
    const text = readFileSync(join(srcDir, "outbound.ts"), "utf8");
    expect(text).not.toContain("@k9o/extension-runtime");
    expect(/\bfetch\s*\(/.test(text)).toBe(false);
  });
});
