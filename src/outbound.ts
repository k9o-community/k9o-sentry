/**
 * k9o-sentry — outbound Sentry operations.
 *
 * Event ingest (captureException) and the management API take different routes.
 *
 * INGEST carries no credential. The caller passes the project's DSN per call; its public key is
 * a public-by-design identifier, so it goes on
 * the request as the `sentry_key` query parameter, as Sentry's own SDK does for envelopes. The
 * request leaves through an injected `EgressFetch` (production: the platform's plain egress,
 * src/egress.ts). The DSN is never stored. The destination host is the DSN's host, which the
 * platform admits only if the operator bound it as an egress target.
 *
 * MANAGEMENT operations hold no credential either. Every request is handed to an injected
 * `AuthenticatedSender`, which mirrors the platform oracle verb `authenticated_send(role,
 * request)`: the extension builds the canonical request (method, path, headers, body); the
 * platform attaches the credential inside its own boundary, sends the request to the destination
 * the install's descriptor binds (never one the extension names), and returns only the
 * downstream response. That verb is not extension-callable yet, so the production default
 * (`refusingSender`) refuses with SENTRY_CREDENTIAL_BROKER_UNAVAILABLE and performs no I/O.
 *
 * Management operations (createRelease, deployRelease, resolveIssue,
 * ignoreIssue, assignIssue) talk to the Sentry MANAGEMENT API, a different
 * host and credential from ingest, so they use their own role
 * `sentry-management` (a bearer auth token, declared under `requires` in the
 * manifest). The request built here carries no credential header.
 *
 * Operations: captureException (POST https://<dsn host>/api/<projectId>/envelope/, plain
 * egress); createRelease (POST /api/0/organizations/{org}/releases/),
 * deployRelease (POST /api/0/organizations/{org}/releases/{version}/deploys/),
 * resolveIssue / ignoreIssue / assignIssue (PUT /api/0/issues/{id}/), role
 * `sentry-management`.
 */

import { ExtensionError, SentryErrorCode } from "./error.ts";
import { platformEgress, type EgressFetch } from "./egress.ts";

export type { EgressFetch } from "./egress.ts";

// ---------------------------------------------------------------------------
// Seam
// ---------------------------------------------------------------------------

export type SenderRequest = {
  method: string;
  /**
   * Path-relative request target (e.g. `/api/789/envelope/`). The destination
   * host is bound by the install; a sender must ignore any host.
   */
  url: string;
  headers?: Record<string, string>;
  body?: string;
};

export type SenderResponse = {
  status: number;
  headers: Record<string, string>;
  body: string;
};

/** Mirrors the oracle verb `authenticated_send(role, request)`. */
export interface AuthenticatedSender {
  send(role: string, request: SenderRequest): Promise<SenderResponse>;
}

/** Production default: refuses until the platform verb exists. */
export const refusingSender: AuthenticatedSender = {
  async send(): Promise<SenderResponse> {
    throw new ExtensionError(
      SentryErrorCode.CREDENTIAL_BROKER_UNAVAILABLE,
      "Sentry calls require the platform's authenticated-send verb, which is not available yet. " +
        "No request was made.",
    );
  },
};

// ---------------------------------------------------------------------------
// Types and validation
// ---------------------------------------------------------------------------

export type SentryUser = {
  id?: string;
  email?: string;
  ip_address?: string;
  username?: string;
};

export type SentryBreadcrumb = {
  timestamp: string;
  type?: string;
  category?: string;
  message?: string;
  level?: string;
  data?: Record<string, unknown>;
};

export type SentryRequest = {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  data?: unknown;
};

export type SentryContext = {
  environment?: string;
  release?: string;
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
  user?: SentryUser;
  request?: SentryRequest;
  breadcrumbs?: readonly SentryBreadcrumb[];
};

/** Sentry project ids are numeric; this also forbids path separators. */
const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** A DSN public key: hex in practice; letters and digits only so it can never carry a separator. */
const PUBLIC_KEY = /^[A-Za-z0-9]{8,64}$/;
const MAX_ERROR_BODY = 500;

function invalid(message: string): ExtensionError {
  return new ExtensionError(SentryErrorCode.VALIDATION_ERROR, message);
}

function isPlainObject(v: unknown): boolean {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function truncate(text: string): string {
  return text.length > MAX_ERROR_BODY ? `${text.slice(0, MAX_ERROR_BODY)}...` : text;
}

/**
 * A header whose NAME suggests a credential. A caller's `context.request.headers` is forwarded to Sentry as
 * event context; a credential-bearing header there would leave the project, so the VALUE is replaced
 * (Sentry's own convention) and the name kept. A pattern, not a list, so an unlisted vendor header such as
 * `x-vendor-token` is filtered too. Matching is case-insensitive.
 */
const CREDENTIAL_HEADER = /auth|cookie|token|secret|password|passwd|session|credential|api[-_]?key|private|signature/i;

/** Returns the request context with credential-bearing header values filtered. Other fields pass through. */
export function scrubRequest(request: SentryRequest | undefined): SentryRequest | undefined {
  if (request === undefined || request.headers === undefined || !isPlainObject(request.headers)) return request;
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    headers[name] = CREDENTIAL_HEADER.test(name) ? "[Filtered]" : value;
  }
  return { ...request, headers };
}

function header(headers: Record<string, string> | undefined, name: string): string | undefined {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() === want) return v;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// captureException
// ---------------------------------------------------------------------------

export type ParsedDsn = { host: string; publicKey: string; projectId: string };

/**
 * parseDsn — `https://<publicKey>@<host>/<projectId>`. Strict: https only, no password, no port, no
 * query or fragment, one numeric-or-slug path segment, a DNS name (no IP literal). Throws a
 * validation error that never echoes the value (it carries the key).
 */
export function parseDsn(dsn: unknown): ParsedDsn {
  const bad = (why: string) => invalid(`dsn is not valid: ${why}.`);
  if (typeof dsn !== "string" || dsn.length === 0 || dsn.length > 512) throw bad("expected a DSN string");
  let u: URL;
  try {
    u = new URL(dsn);
  } catch {
    throw bad("not a URL");
  }
  if (u.protocol !== "https:") throw bad("must use https");
  if (u.password !== "") throw bad("must not carry a password");
  if (u.port !== "") throw bad("must not name a port");
  if (u.search !== "" || u.hash !== "") throw bad("must not carry a query or fragment");
  const publicKey = decodeURIComponent(u.username);
  if (!PUBLIC_KEY.test(publicKey)) throw bad("the public key is missing or malformed");
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  if (host === "" || !host.includes(".") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":") || host.startsWith("[")) {
    throw bad("the host must be a DNS name");
  }
  const segments = u.pathname.split("/").filter((p) => p !== "");
  if (segments.length !== 1 || u.pathname.replace(/\/+$/, "") !== `/${segments[0]}`) {
    throw bad("the path must be exactly /<projectId>");
  }
  const projectId = segments[0]!;
  if (!PROJECT_ID.test(projectId)) throw bad("the project id is malformed");
  return { host, publicKey, projectId };
}

/**
 * captureException — send an exception event to Sentry via envelope ingest.
 *
 * Builds a minimal Sentry envelope (header + event item) and POSTs it to the DSN's own host at
 * `/api/<projectId>/envelope/`, with the DSN public key as the `sentry_key` query parameter. The
 * DSN is supplied per call and never stored. Not a full Sentry SDK replacement — designed for
 * targeted Workflow-step error capture with structured context.
 */
export async function captureException(
  error: Error,
  dsn: string,
  context: SentryContext = {},
  egress: EgressFetch = platformEgress,
): Promise<void> {
  const { host, publicKey, projectId } = parseDsn(dsn);
  if (!(error instanceof Error)) {
    throw invalid("error must be an Error.");
  }

  if (context.user !== undefined && !isPlainObject(context.user)) {
    throw invalid("context.user must be an object.");
  }
  if (context.request !== undefined && !isPlainObject(context.request)) {
    throw invalid("context.request must be an object.");
  }
  if (context.breadcrumbs !== undefined && !Array.isArray(context.breadcrumbs)) {
    throw invalid("context.breadcrumbs must be an array.");
  }

  const eventId = crypto.randomUUID().replace(/-/g, "");
  const timestamp = new Date().toISOString();

  // Sentry envelope format: header\n{type header}\n{event payload}
  const envelopeHeader = JSON.stringify({ event_id: eventId, sent_at: timestamp });
  const itemHeader = JSON.stringify({ type: "event" });
  const event = JSON.stringify({
    event_id: eventId,
    timestamp,
    level: "error",
    exception: {
      values: [
        {
          type: error.name,
          value: error.message,
          stacktrace: error.stack
            ? {
                frames: error.stack
                  .split("\n")
                  .slice(1)
                  .map((line) => ({ filename: line.trim() })),
              }
            : undefined,
        },
      ],
    },
    environment: context.environment ?? "production",
    release: context.release,
    tags: context.tags,
    extra: context.extra,
    user: context.user,
    request: scrubRequest(context.request),
    breadcrumbs: context.breadcrumbs ? { values: context.breadcrumbs } : undefined,
  });

  const path = `/api/${projectId}/envelope/`;
  const url = `https://${host}${path}?sentry_version=7&sentry_key=${encodeURIComponent(publicKey)}`;
  let res: Response;
  try {
    res = await egress(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-sentry-envelope" },
      body: `${envelopeHeader}\n${itemHeader}\n${event}`,
    });
  } catch (e) {
    // The platform refused or failed the send (not bound, blocked target, timeout). Never echo the URL: it carries the key.
    throw new ExtensionError(
      SentryErrorCode.EGRESS_FAILED,
      `Sentry ingest could not be sent: ${e instanceof Error ? e.name : "egress failure"}. ` +
        "The DSN host must be bound as an egress target by the operator.",
      { path },
    );
  }

  const status = res.status;
  if (status === 429) {
    const retryAfter = res.headers.get("retry-after") ?? undefined;
    throw new ExtensionError(
      SentryErrorCode.RATE_LIMITED,
      `Sentry rate limit reached; retry after ${retryAfter ?? "unknown"}`,
      { status, retryAfter: retryAfter ?? null, path },
    );
  }
  if (status === 401 || status === 403) {
    throw new ExtensionError(SentryErrorCode.AUTH_FAILED, `Sentry rejected the request (${status}).`, {
      status,
      path,
    });
  }
  if (status < 200 || status >= 300) {
    const text = truncate(await res.text().catch(() => ""));
    throw new ExtensionError(SentryErrorCode.API_ERROR, `Sentry API error ${status}: ${text}`, {
      status,
      path,
      body: text,
    });
  }
}

// ---------------------------------------------------------------------------
// Management API (role `sentry-management`)
// ---------------------------------------------------------------------------

/**
 * Credential role for the Sentry management API (bearer auth token). Distinct
 * from ingest, which carries no credential: one credential binding names exactly one host.
 */
export const SENTRY_MANAGEMENT_ROLE = "sentry-management";

/** Organisation and project slugs and issue ids: no path separators possible. */
const SLUG = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_VERSION = 200;

function slugSegment(value: unknown, name: string, op: string): string {
  if (typeof value !== "string" || !SLUG.test(value)) {
    throw invalid(`${op}: ${name} must be 1-64 characters of letters, digits, '_' or '-'.`);
  }
  return encodeURIComponent(value);
}

function requiredString(value: unknown, name: string, op: string, max = 512): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) {
    throw invalid(`${op}: ${name} is required (non-empty string, at most ${max} characters).`);
  }
  return value;
}

/** Release version as a path segment: Sentry forbids slashes, newlines, '.' and '..'. */
function versionSegment(version: unknown, op: string): string {
  const v = requiredString(version, "version", op, MAX_VERSION);
  // eslint-disable-next-line no-control-regex
  if (v === "." || v === ".." || /[\\/\u0000-\u001f\u007f]/.test(v)) {
    throw invalid(`${op}: version must not contain '/', '\\', control characters, or be '.' or '..'.`);
  }
  return encodeURIComponent(v);
}

async function callManagement(
  sender: AuthenticatedSender,
  op: string,
  method: "POST" | "PUT",
  path: string,
  payload: Record<string, unknown>,
  expectJson: boolean,
): Promise<Record<string, unknown>> {
  const res = await sender.send(SENTRY_MANAGEMENT_ROLE, {
    method,
    url: path,
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const status = res.status;

  if (status === 429) {
    const retryAfter = header(res.headers, "retry-after");
    throw new ExtensionError(
      SentryErrorCode.RATE_LIMITED,
      `Sentry rate limit reached; retry after ${retryAfter ?? "unknown"}`,
      { status, retryAfter: retryAfter ?? null, path },
    );
  }
  if (status === 401 || status === 403) {
    throw new ExtensionError(SentryErrorCode.AUTH_FAILED, `Sentry ${op} rejected the request (${status}).`, {
      status,
      path,
    });
  }
  if (status === 404) {
    throw new ExtensionError(SentryErrorCode.NOT_FOUND, `Sentry ${op}: resource not found (404).`, {
      status,
      path,
    });
  }
  if (status < 200 || status >= 300) {
    const text = truncate(res.body ?? "");
    throw new ExtensionError(SentryErrorCode.API_ERROR, `Sentry ${op} API error ${status}: ${text}`, {
      status,
      path,
      body: text,
    });
  }
  if (!expectJson) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    throw new ExtensionError(SentryErrorCode.API_ERROR, `Sentry ${op} returned a non-JSON response`, {
      status,
      path,
      body: truncate(res.body ?? ""),
    });
  }
  if (!isPlainObject(parsed)) {
    throw new ExtensionError(SentryErrorCode.API_ERROR, `Sentry ${op} returned no object.`, { status, path });
  }
  return parsed as Record<string, unknown>;
}

// -- releases ---------------------------------------------------------------

export type SentryRelease = {
  version: string;
  commitSha?: string;
  authorName?: string;
  authorEmail?: string;
  environment: string;
  projects: readonly string[];
  ref?: string;
  url?: string;
  dateReleased?: string;
};

export type ReleaseResult = {
  version: string;
  dateCreated: string;
};

/** POST /api/0/organizations/{org}/releases/ */
export async function createRelease(
  orgSlug: string,
  release: SentryRelease,
  sender: AuthenticatedSender = refusingSender,
): Promise<ReleaseResult> {
  const org = slugSegment(orgSlug, "orgSlug", "createRelease");
  if (release === null || typeof release !== "object") {
    throw invalid("createRelease: release is required.");
  }
  requiredString(release.version, "release.version", "createRelease", MAX_VERSION);
  requiredString(release.environment, "release.environment", "createRelease");
  if (!Array.isArray(release.projects) || release.projects.length === 0) {
    throw invalid("createRelease: release.projects must not be empty.");
  }
  for (const proj of release.projects) {
    requiredString(proj, "release.projects entry", "createRelease", 64);
  }

  const commits = release.commitSha
    ? [
        {
          id: release.commitSha,
          ...(release.authorName ? { author_name: release.authorName } : {}),
          ...(release.authorEmail ? { author_email: release.authorEmail } : {}),
        },
      ]
    : undefined;

  const body: Record<string, unknown> = {
    version: release.version,
    projects: release.projects,
    ...(commits ? { commits } : {}),
    ...(release.ref ? { ref: release.ref } : {}),
    ...(release.url ? { url: release.url } : {}),
    ...(release.dateReleased ? { dateReleased: release.dateReleased } : {}),
  };

  const path = `/api/0/organizations/${org}/releases/`;
  const json = await callManagement(sender, "createRelease", "POST", path, body, true);
  if (typeof json["version"] !== "string" || typeof json["dateCreated"] !== "string") {
    throw new ExtensionError(SentryErrorCode.API_ERROR, "Sentry createRelease returned no release.", {
      status: 200,
      path,
    });
  }
  return { version: json["version"], dateCreated: json["dateCreated"] };
}

/** POST /api/0/organizations/{org}/releases/{version}/deploys/ */
export async function deployRelease(
  orgSlug: string,
  version: string,
  environment: string,
  sender: AuthenticatedSender = refusingSender,
): Promise<void> {
  const org = slugSegment(orgSlug, "orgSlug", "deployRelease");
  const ver = versionSegment(version, "deployRelease");
  requiredString(environment, "environment", "deployRelease");
  await callManagement(
    sender,
    "deployRelease",
    "POST",
    `/api/0/organizations/${org}/releases/${ver}/deploys/`,
    { environment },
    false,
  );
}

// -- issues -----------------------------------------------------------------

export type IssueResult = {
  id: string;
  status: string;
  assignedTo?: string;
};

async function updateIssue(
  op: string,
  issueId: string,
  payload: Record<string, unknown>,
  sender: AuthenticatedSender,
): Promise<IssueResult> {
  const seg = slugSegment(issueId, "issueId", op);
  const path = `/api/0/issues/${seg}/`;
  const json = await callManagement(sender, op, "PUT", path, payload, true);
  if (typeof json["id"] !== "string" || typeof json["status"] !== "string") {
    throw new ExtensionError(SentryErrorCode.API_ERROR, `Sentry ${op} returned no issue.`, {
      status: 200,
      path,
    });
  }
  const out: IssueResult = { id: json["id"], status: json["status"] };
  // Sentry returns `assignedTo` as an actor object; keep the typed string form.
  const a = json["assignedTo"];
  if (typeof a === "string") out.assignedTo = a;
  else if (isPlainObject(a)) {
    const o = a as Record<string, unknown>;
    const label = typeof o["name"] === "string" ? o["name"] : typeof o["id"] === "string" ? o["id"] : undefined;
    if (label !== undefined) out.assignedTo = label;
  }
  return out;
}

/** PUT /api/0/issues/{id}/ with { status: "resolved" } */
export async function resolveIssue(
  issueId: string,
  sender: AuthenticatedSender = refusingSender,
): Promise<IssueResult> {
  return updateIssue("resolveIssue", issueId, { status: "resolved" }, sender);
}

/** PUT /api/0/issues/{id}/ with { status: "ignored" } */
export async function ignoreIssue(
  issueId: string,
  sender: AuthenticatedSender = refusingSender,
): Promise<IssueResult> {
  return updateIssue("ignoreIssue", issueId, { status: "ignored" }, sender);
}

/** PUT /api/0/issues/{id}/ with { assignedTo: assignee } */
export async function assignIssue(
  issueId: string,
  assignee: string,
  sender: AuthenticatedSender = refusingSender,
): Promise<IssueResult> {
  const who = requiredString(assignee, "assignee", "assignIssue", 200);
  return updateIssue("assignIssue", issueId, { assignedTo: who }, sender);
}
