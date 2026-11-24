# Slack public metadata

Four named operations work before connecting any Slack identity.
They require an installed anonymous definition, an explicit operation binding, and the usual TDAS caller authorization.
They never fetch workspace or Enterprise records.

| Operation | Fixed GET | Result |
| --- | --- | --- |
| `slack.audit.actions.list` | `https://api.slack.com/audit/v1/actions` | `actions` category-to-action-name arrays. |
| `slack.audit.schemas.list` | `https://api.slack.com/audit/v1/schemas` | `schemas` object definitions, including native type descriptions. |
| `slack.openid.configuration.get` | `https://slack.com/.well-known/openid-configuration` | Validated issuer, fixed endpoint metadata and supported protocol capabilities. |
| `slack.openid.keys.list` | `https://slack.com/openid/connect/keys` | Public RSA/RS256 signing keys: `kty`, `kid`, `alg`, `n`, `e`, and optional `use`. |

Use separate `authentication.method: "none"` definitions for the Audit base and the Slack origin.
Both input and options are empty strict objects.
Credentials are explicitly omitted from upstream requests, even though these definitions have no credential to send.
The Enterprise `slack-audit` token definition is separate and is not accepted by these anonymous operations.

The Audit catalog helps build filters and label dashboards before an Enterprise installation exists.
It does not grant access to `slack.audit.logs.list`, which still needs an Enterprise organization-owner user token and `auditlogs:read`.
Slack documents Audit API methods as Tier 3 with organization-wide limits; anonymous public traffic should still respect HTTP 429 and `Retry-After` without assuming a dedicated anonymous quota.
Responses are bounded by the shared 8 MiB JSON reader; there is no automatic retry, polling, or pagination.

OpenID endpoint URLs are metadata and are never followed.
The operations do not mint tokens, perform login, validate an identity token, or import signing keys into TDAS authentication.
A builder implementing login must use an appropriate OpenID client with issuer, audience, signature, nonce and expiry validation.
Unknown response fields and private JWK parameters are omitted from named outputs.
Unsupported key algorithms or changed fixed discovery destinations fail explicitly instead of being followed.
Capability arrays preserve native values: the live discovery endpoint returned `query` response mode while the documentation example showed `form_post`.

Anonymous GET verification on 2026-11-24 returned JSON from all four exact endpoints: actions 29,478 bytes, schemas 2,139 bytes, configuration 776 bytes and signing keys 450 bytes.
These are public availability checks, not evidence of Enterprise permissions or authenticated workflows.
Focused tests use synthetic fixtures and check exact destinations, anonymous requirements, projection, malformed envelopes and rate-limit handling without replay.

Further DLP reporting remains limited to documented native DLP audit action filters through the existing Audit Logs operation.
Slack's Discovery API is restricted to security/compliance use cases and approved partner applications; the public material does not establish a general-purpose DLP entity REST contract suitable for this package.
The reference `entity.*` methods concern Work Objects presentation callbacks, not a DLP inventory.
GovSlack definitions require a separate official domain/authentication review; this public package does not silently rewrite commercial Slack hosts.

Sources: [Audit Logs methods and actions](https://docs.slack.dev/reference/audit-logs-api/methods-actions-reference/), [Sign in with Slack discovery](https://docs.slack.dev/authentication/sign-in-with-slack/), [Discovery API restrictions](https://slack.com/help/articles/360002079527-A-guide-to-Slacks-Discovery-APIs), and [Work Objects implementation](https://docs.slack.dev/messaging/work-objects-implementation/).
