/**
 * The packaged sandbox function for sentry: one invoke server serving the five management operations in `handlers`
 * (src/handlers.ts). `bun run build:function` bundles it to dist/function/background.js.
 *
 * The plugin token rides each frame, so each call builds its own route sender. The Sentry auth token is bound to the
 * `sentry-management` role by the platform; this code never holds it, and the management API origin is the operator's binding,
 * not a payload field. Ingest (captureException) is not served here.
 */
import { createExtensionClient, dispatchContextFromFrame, startInvokeServer } from "@k9o/extension-runtime";
import { handlers } from "./handlers.ts";
import { createRouteSender } from "./route-sender.ts";

const EXTENSION_SLUG = "sentry";

const registry = createExtensionClient({
  context: { pluginToken: "boot-inert", baseUrl: "http://127.0.0.1:0", projectId: "boot", projectSlug: "boot" },
});

for (const name of Object.keys(handlers) as (keyof typeof handlers)[]) {
  registry.functions.handle(name, async (req) => {
    const ctx = dispatchContextFromFrame(req.context).client;
    const { baseUrl, projectSlug, pluginToken } = ctx;
    if (baseUrl === undefined || projectSlug === undefined || pluginToken === undefined) {
      throw new Error("dispatch context incomplete: the frame carries no baseUrl, projectSlug or pluginToken");
    }
    const sender = createRouteSender({ baseUrl, projectSlug, extensionSlug: ctx.extensionSlug ?? EXTENSION_SLUG, pluginToken });
    return handlers[name](req.payload, { sender });
  });
}

startInvokeServer(registry.functions, { bff: registry.bff, hooks: registry.hooks });
