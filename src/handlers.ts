/**
 * The payload-to-operation mapping for each sandbox function (the five management operations), kept apart from background.ts
 * so it can be tested without starting the invoke server. Ingest (captureException) is not a sandbox function: it goes out
 * through the platform's plain egress under the `egress.fetch` `@binding` grant.
 */
import {
  assignIssue,
  createRelease,
  deployRelease,
  ignoreIssue,
  resolveIssue,
  type AuthenticatedSender,
  type SentryRelease,
} from "./outbound.ts";

export type HandlerDeps = { sender: AuthenticatedSender };

type Payload = Record<string, unknown>;

function body(payload: unknown): Payload {
  return (payload ?? {}) as Payload;
}

export const handlers = {
  create_release: (payload: unknown, deps: HandlerDeps) => {
    const { orgSlug, ...release } = body(payload);
    return createRelease(orgSlug as string, release as unknown as SentryRelease, deps.sender);
  },
  deploy_release: (payload: unknown, deps: HandlerDeps) => {
    const p = body(payload);
    return deployRelease(p["orgSlug"] as string, p["version"] as string, p["environment"] as string, deps.sender);
  },
  resolve_issue: (payload: unknown, deps: HandlerDeps) => resolveIssue(body(payload)["issueId"] as string, deps.sender),
  ignore_issue: (payload: unknown, deps: HandlerDeps) => ignoreIssue(body(payload)["issueId"] as string, deps.sender),
  assign_issue: (payload: unknown, deps: HandlerDeps) => {
    const p = body(payload);
    return assignIssue(p["issueId"] as string, p["assignee"] as string, deps.sender);
  },
} as const;

export type FunctionName = keyof typeof handlers;
