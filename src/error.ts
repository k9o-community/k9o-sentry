/**
 * ExtensionError — typed error envelope per broadcast-011 Rule 2 cement.
 *
 * Extension-emitted errors carry a typed `<SLUG_SCREAMING>_*` code via the
 * envelope shape declared in openapi.yaml K9oErrorEnvelope component.
 * Tests using `.rejects.toThrow("<message>")` continue to pass because
 * ExtensionError extends Error and preserves the original message.
 *
 *
 *  - Extension errors use `<SLUG_SCREAMING_CASE>_*` prefix in code field
 *  - Gateway-substrate errors use `K9O_*` prefix (extension correctly doesn't emit those)
 */

export class ExtensionError extends Error {
  constructor(
    public readonly code: string,
    message?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message ?? code);
    this.name = "ExtensionError";
  }
}

/**
 * SENTRY_* codes emitted by the outbound operation (src/outbound.ts) and the
 * retired entry points (src/main.ts). VALIDATION_ERROR keeps the value the
 * install path used before the credential seam.
 */
export const SentryErrorCode = {
  VALIDATION_ERROR: "SENTRY_VALIDATION_ERROR",
  AUTH_FAILED: "SENTRY_AUTH_FAILED",
  NOT_FOUND: "SENTRY_NOT_FOUND",
  RATE_LIMITED: "SENTRY_RATE_LIMITED",
  API_ERROR: "SENTRY_API_ERROR",
  CREDENTIAL_BROKER_UNAVAILABLE: "SENTRY_CREDENTIAL_BROKER_UNAVAILABLE",
  EGRESS_FAILED: "SENTRY_EGRESS_FAILED",
} as const;
