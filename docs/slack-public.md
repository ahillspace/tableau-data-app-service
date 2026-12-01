# Slack public metadata

Data Apps can read Slack's public Audit Logs and OpenID metadata through the native route.
Use anonymous definitions from `slack-audit-public` and `slack-openid-public` with the intended Tableau site audiences.

| Template | Relative path | Result |
| --- | --- | --- |
| `slack-audit-public` | `GET /actions` | Audit action names by category. |
| `slack-audit-public` | `GET /schemas` | Audit object schemas. |
| `slack-openid-public` | `GET /.well-known/openid-configuration` | Slack's OpenID issuer and protocol metadata. |
| `slack-openid-public` | `GET /openid/connect/keys` | Slack's public signing keys. |

For example, use `service.fetch("slack-audit-public", "/actions")` with the ID of your anonymous Audit Logs definition.
Enterprise audit records use a separate authorized `slack-audit` definition.
OpenID metadata and keys are public reference data.
To implement an OpenID login, use a client that verifies issuer, audience, signature, nonce and expiry.

Further DLP reporting remains limited to documented native DLP audit action filters through the native Audit Logs endpoint.
Slack's Discovery API is restricted to security/compliance use cases and approved partner applications; the public material does not establish a general-purpose DLP entity REST contract suitable for this package.
The reference `entity.*` methods concern Work Objects presentation callbacks, not a DLP inventory.
GovSlack definitions require a separate official domain/authentication review; this public package does not silently rewrite commercial Slack hosts.

Sources: [Audit Logs methods and actions](https://docs.slack.dev/reference/audit-logs-api/methods-actions-reference/), [Sign in with Slack discovery](https://docs.slack.dev/authentication/sign-in-with-slack/), [Discovery API restrictions](https://slack.com/help/articles/360002079527-A-guide-to-Slacks-Discovery-APIs), and [Work Objects implementation](https://docs.slack.dev/messaging/work-objects-implementation/).
