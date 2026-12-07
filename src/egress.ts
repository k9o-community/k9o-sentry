/**
 * k9o-sentry — plain (uncredentialed) egress for ingest.
 *
 * Sentry's DSN public key is a public-by-design identifier, not a credential
 *, so event ingest does not go through
 * the authenticated-send seam. It goes out through the platform's plain egress (`k9o.fetch`): the
 * manifest grants `egress.fetch` to `@binding`, so the destination host is whichever ingest host
 * the operator bound as an egress target. The platform refuses a host that is not so granted, an
 * internal host, an IP literal, and a credential header or token-named query parameter.
 *
 * Kept apart from outbound.ts so that file stays free of the SDK import and of any network call.
 */

import { createExtensionClient } from "@k9o/extension-runtime";

/** The shape of `k9o.fetch`, narrowed to what ingest sends. Tests inject their own. */
export type EgressFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<Response>;

/** Production default: the platform's egress proxy. The client is built per call (it reads the sandbox context). */
export const platformEgress: EgressFetch = (url, init) => createExtensionClient().fetch(url, init);
