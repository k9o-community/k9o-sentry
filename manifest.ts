/**
 * k9o-sentry — Sentry error monitoring connector.
 *
 * Pattern F: Observability connector — bidirectional.
 *   Outbound: captureException() builds a Sentry envelope request from a
 *             per-call DSN and sends it through the platform's plain egress
 *             (src/outbound.ts, src/egress.ts). The management operations hand
 *             their requests to an injected AuthenticatedSender.
 *   Inbound:  receiveAlert() — parses Sentry issue-alert webhook payload
 *             and emits a normalised SentryAlert object for Workflow triggers.
 *
 * Management operations run as sandbox functions (src/background.ts) that send path-only requests through the platform's
 * authenticated-send route under the role `sentry-management` (issuer operator-endpoint; the operator binds the origin).
 *
 * This package holds NO vendor credential. Install
 * is retired and refuses with SENTRY_CREDENTIAL_BROKER_UNAVAILABLE; the
 * management operations refuse the same way until the platform's
 * authenticated-send verb is extension-callable. No auth token is accepted,
 * stored or read, and the DSN is never stored (it is a per-call parameter).
 *
 * `requires` declares ONLY the management role "sentry-management" (shape
 * `bearer`: a Sentry auth token sent as `Authorization: Bearer <token>` to the
 * origin the operator binds; it differs from the ingest host). The grant is
 * `egress.authenticated_send` for that one role.
 *
 * Event ingest (captureException) declares NO role. The DSN public key is a
 * public-by-design identifier, not a credential, so the caller passes the DSN per call and the
 * request goes through the platform's plain egress. The permission
 * `egress.fetch` to `@binding` means the ingest host is whichever one the
 * operator binds as an egress target (it is customer-specific:
 * `o<org>.ingest[.<region>].sentry.io`, or self-hosted). Nothing is stored.
 *
 * Ported from root B, role "sentry-management":
 * createRelease POST /api/0/organizations/{org}/releases/, deployRelease POST
 * /api/0/organizations/{org}/releases/{version}/deploys/, resolveIssue /
 * ignoreIssue / assignIssue PUT /api/0/issues/{id}/. captureException also
 * gained optional user, request and breadcrumbs context fields.
 *
 * No `hooks` declared: the validator refuses hooks without
 * surfaces.runtime_api.function, which this package does not have. The
 * enable/purge handlers it named had no implementation in src/.
 */

import type { Manifest } from "@k9o/extension-manifest";
import { MANIFEST_VERSION_V2_LAUNCH } from "@k9o/extension-manifest";

export const manifest: Manifest = {
  manifest_version: MANIFEST_VERSION_V2_LAUNCH,
  slug: "sentry",
  name: "Sentry",
  version: "1.0.2",
  publisher: {
    name: "Kilimanjaro",
    url: "https://kilimanjaro.dev"
  },
  description:
    "Sentry error monitoring integration: capture exceptions from Pathmaker Workflows and receive Sentry issue-alert webhooks as Workflow triggers. Error context flows into automated triage, escalation, and incident response.",
  permissions: [
    { domain: "egress", action: "fetch", qualifier: "@binding" },
    { domain: "egress", action: "authenticated_send", qualifier: ["sentry-management"] },
  ],
  requires: [
    {
      role: "sentry-management",
      shape: "bearer",
      issuer: "operator-endpoint",
      purpose:
        "Creates and deploys releases and resolves, ignores and assigns issues through the Sentry management API. Bearer auth token; the operator binds the management API origin.",
    },
  ],
  surfaces: {
    console: null,
    runtime_api: { spec: "./openapi.yaml" },
    background_logic: {
      runtime_tier: "wasm",
      functions: [
        {
          name: "create_release",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "src/background.ts",
          description: "Creates a release in a Sentry organization for the given projects.",
        },
        {
          name: "deploy_release",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "src/background.ts",
          description: "Records a deploy of a release to an environment.",
        },
        {
          name: "resolve_issue",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "src/background.ts",
          description: "Marks a Sentry issue resolved.",
        },
        {
          name: "ignore_issue",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "src/background.ts",
          description: "Marks a Sentry issue ignored.",
        },
        {
          name: "assign_issue",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "src/background.ts",
          description: "Assigns a Sentry issue to a user or team.",
        },
      ],
    },
  },
  attribution: {
    built_by: "Kilimanjaro",
    function_category: "observability-monitoring",
  },
};
