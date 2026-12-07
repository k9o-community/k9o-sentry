# Sentry

Manages Sentry releases and issues from workflows.

## Contents

1. [Quick start](#1-quick-start)
2. [What it does and does not do](#2-what-it-does-and-does-not-do)
3. [Requirements](#3-requirements)
4. [Install and configure](#4-install-and-configure)
5. [Troubleshooting](#5-troubleshooting)
6. [What it stores and where it sends data](#6-what-it-stores-and-where-it-sends-data)
7. [Limits](#7-limits)
8. [Placeholders](#8-placeholders)
9. [Where to go next](#9-where-to-go-next)

## 1. Quick start

Install the extension, and bind a Sentry auth token and the management API origin to the role `sentry-management` ([section 4](#4-install-and-configure)). Then resolve an issue:

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
import { createClient } from "@k9o/core";

const k9o = createClient({
  baseUrl: "<gateway-url>",
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const issue = await k9o.extensions.get("sentry").functions.resolveIssue({ issueId: "<issue-id>" });
console.log(issue);
```

The result holds the issue's `id` and `status`, and `assignedTo` when Sentry returns one.

Each function has a Platform SDK sample (`.ts`) and a curl sample (`.sh`) in [snippets/illustrative/](snippets/illustrative/).

## 2. What it does and does not do

Each function sends a request to the Sentry management API through the platform's authenticated-send route. The platform attaches your auth token as a bearer credential. The extension never holds or sees the token, and the management API origin is your binding, not a field in the call.

| Function | Sentry call | Payload | Result |
|---|---|---|---|
| `create_release` | `POST /api/0/organizations/{org}/releases/` for the given projects | `orgSlug`, `version`, `environment`, `projects`; optional `commitSha`, `authorName`, `authorEmail`, `ref`, `url`, `dateReleased` | `version`, `dateCreated` |
| `deploy_release` | `POST /api/0/organizations/{org}/releases/{version}/deploys/` | `orgSlug`, `version`, `environment` | none |
| `resolve_issue` | `PUT /api/0/issues/{id}/` with a resolved status | `issueId` | the issue |
| `ignore_issue` | `PUT /api/0/issues/{id}/` with an ignored status | `issueId` | the issue |
| `assign_issue` | `PUT /api/0/issues/{id}/` with an assignee (user or team) | `issueId`, `assignee` | the issue |

**Not served as functions.** The package contains code that builds a Sentry event envelope from a DSN (`captureException`) and code that normalises an issue-alert webhook payload (`receiveAlert`). Neither is exposed as a function, and the extension declares no webhook ingress, so it neither sends events nor receives alerts. The DSN is never stored.

**Routes.** The OpenAPI file lists `/install`, `/uninstall` and routes under `/issues/{issue_id}`. The package registers no handler for them.

## 3. Requirements

- A project with the extension installed.
- A credential role named `sentry-management` (shape `bearer`), bound to a Sentry auth token. You bind the management API origin.

## 4. Install and configure

The extension has no setting. It asks for these permissions:

- `egress authenticated_send` on the `sentry-management` role.
- `egress fetch` to the egress target you bind (`@binding`), for event ingest by code that calls it directly.

## 5. Troubleshooting

| You see | Cause | Fix |
|---|---|---|
| `SENTRY_VALIDATION_ERROR` | A payload field is missing or malformed. No request is made. | Read the message, which names the field. |
| `SENTRY_AUTH_FAILED` | Sentry answered 401 or 403. | Check the token bound to `sentry-management`. |
| `SENTRY_NOT_FOUND` | Sentry answered 404. | Check the organization slug, version or issue id. |
| `SENTRY_RATE_LIMITED` | Sentry answered 429. | Wait for the time in the message, then call again. |
| `SENTRY_API_ERROR` | Sentry answered with another error status, or with a response the function cannot read. | Read the message. |
| `SENTRY_CREDENTIAL_BROKER_UNAVAILABLE` | The platform's authenticated send did not complete. No Sentry response was received. | Check the binding of `sentry-management`. |

## 6. What it stores and where it sends data

The extension declares no tables and stores no data.

The function payload goes to the management API origin you bind, through the platform's authenticated send. If your network restricts outbound traffic from the platform, allow that host.

## 7. Limits

| Limit | Value |
|---|---|
| `orgSlug`, `issueId` | 1 to 64 letters, digits, `_` or `-` |
| `version` | at most 200 characters; for `deploy_release`, no `/`, backslash or control character, and not `.` or `..` |
| each entry of `projects` | at most 64 characters |
| `environment` | at most 512 characters |
| `assignee` | at most 200 characters |
| Sentry error body in a message | cut at 500 characters |

## 8. Placeholders

| Placeholder | Meaning |
|---|---|
| `<gateway-url>` | The base URL of your platform API: scheme and host. |
| `<org-slug>` | The slug of your organization. |
| `<project-slug>` | The slug of your project. |
| `<issue-id>` | The id of a Sentry issue. |
| `<sentry-org-slug>` | The slug of your Sentry organization. |
| `<sentry-project-slug>` | The slug of a Sentry project. |
| `<release-version>` | The version of the release. |
| `<environment>` | The environment of the release or deploy. |
| `<assignee>` | The user or team to assign. |
| `$K9O_BASE_URL` | Base URL of your platform API (curl samples). |
| `$K9O_PROJECT` | The slug of your project (curl samples). |
| `$K9O_API_KEY` | Your project API key, read from the environment. |

## 9. Where to go next

- [OpenAPI file](../openapi.yaml)
- [Manifest](../manifest.ts): functions, permissions and the credential role.
