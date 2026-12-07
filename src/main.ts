/**
 * k9o-sentry — core connector logic.
 *
 * Two surfaces:
 *   captureException() — outbound, in outbound.ts: builds a Sentry envelope
 *     request from a per-call DSN and sends it through the platform's plain
 *     egress (src/egress.ts). The management operations hand their requests to
 *     an injected AuthenticatedSender and refuse by default
 *     (SENTRY_CREDENTIAL_BROKER_UNAVAILABLE) until the platform's
 *     authenticated-send verb is extension-callable.
 *   receiveAlert() — inbound: parses and normalises a Sentry issue-alert
 *     webhook payload into a SentryAlert that Pathmaker Workflows can branch on.
 *
 * Install is not handled here: an extension holds no vendor
 * credential, so no auth token is accepted or stored, and no DSN is stored
 * (the DSN is a per-call parameter).
 */

import { ExtensionError, SentryErrorCode } from "./error.ts";

// Outbound operations (ingest through plain egress; management behind the authenticated-send seam, refusing by default).
export {
  captureException,
  createRelease,
  deployRelease,
  resolveIssue,
  ignoreIssue,
  assignIssue,
  refusingSender,
  parseDsn,
  SENTRY_MANAGEMENT_ROLE,
  type SentryContext,
  type SentryUser,
  type SentryBreadcrumb,
  type SentryRequest,
  type SentryRelease,
  type ReleaseResult,
  type IssueResult,
  type AuthenticatedSender,
  type EgressFetch,
  type ParsedDsn,
  type SenderRequest,
  type SenderResponse,
} from "./outbound.ts";
export { platformEgress } from "./egress.ts";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type SentryAlert = {
  id: string;
  title: string;
  level: "fatal" | "error" | "warning" | "info" | "debug";
  environment: string;
  url: string;
  project: string;
  timestamp: string;
};

/** Why every credential-handling entry point refuses. */
export const RETIRED_MESSAGE =
  "Sentry install is retired until the platform's credential service is available. An extension may not hold a DSN or auth token, so credentials are bound and attached by the platform, which does not offer authenticated send to extensions yet (ruling 2026-10-10).";

/** Retired: refuses. See RETIRED_MESSAGE. */
export async function install(..._args: unknown[]): Promise<never> {
  throw new ExtensionError(SentryErrorCode.CREDENTIAL_BROKER_UNAVAILABLE, RETIRED_MESSAGE);
}

/** Retired: nothing is held, so there is nothing to clear. */
export function uninstall(): void {}

// ---------------------------------------------------------------------------
// Inbound
// ---------------------------------------------------------------------------

/**
 * receiveAlert — parse an inbound Sentry issue-alert webhook payload.
 *
 * Sentry POSTs to the extension's runtime API when an issue-alert fires.
 * This function normalises the raw payload into a SentryAlert for downstream
 * Workflow branches (e.g., "if level is fatal → page on-call").
 */
export function receiveAlert(rawPayload: Record<string, unknown>): SentryAlert {
  const data = rawPayload["data"] as Record<string, unknown> | undefined;
  const issue = (data?.["issue"] ?? rawPayload) as Record<string, unknown>;

  return {
    id: String(issue["id"] ?? ""),
    title: String(issue["title"] ?? "Unknown error"),
    level: (issue["level"] as SentryAlert["level"]) ?? "error",
    environment: String(
      (data?.["event"] as Record<string, unknown> | undefined)?.["environment"] ??
        issue["environment"] ??
        "production",
    ),
    url: String(issue["permalink"] ?? issue["url"] ?? ""),
    project: String(
      (issue["project"] as Record<string, unknown> | undefined)?.["slug"] ?? "",
    ),
    timestamp: String(issue["lastSeen"] ?? new Date().toISOString()),
  };
}
