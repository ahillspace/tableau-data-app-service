# LinkedIn Marketing performance reporting

`linkedinMarketingProvider` exports three advertising reporting reads with the `linkedin-marketing-oauth` template.
The exact API base is `https://api.linkedin.com/rest`.
Named requests send `Linkedin-Version: 202611` and `X-Restli-Protocol-Version: 2.0.0`.
November 2026 is the current documented Marketing version at implementation time; this package pins it rather than silently changing behavior with a monthly release.
Plan an explicit version review before sunset.
See [Marketing versioning](https://learn.microsoft.com/en-us/linkedin/marketing/versioning?view=li-lms-2026-11).

An approved LinkedIn developer application must have Advertising API access and the consenting member must have reporting access to the advertising account.
The template requests only `r_ads_reporting` and no member-profile, demographic, lead-generation, organization administration or advertising-write scope.
Program access and member consent are separate prerequisites; adding a scope to a local definition does not grant API product approval.
See [increasing access](https://learn.microsoft.com/en-us/linkedin/marketing/increasing-access?view=li-lms-2026-11).

Register the service's HTTPS callback in the LinkedIn application.
Use the existing confidential authorization-code engine with client ID and sealed client secret, form `client_secret_post` exchange, and bearer credential placement.
The template uses LinkedIn's documented confidential-client flow with `pkce: none`; it does not assert support for Google's S256 flow on this LinkedIn endpoint.
Access tokens, client secrets and optional refresh tokens remain in connection custody rather than Data App settings or URLs.
LinkedIn returns token expiry; programmatic refresh tokens are issued only to eligible approved partners and have their own finite lifetime.
The existing mapper preserves an issued refresh token but does not separately track `refresh_token_expires_in`; if refresh expires or is rejected, reconnect through member consent.
Applications without refresh entitlement must reconnect when their access token expires.
See [authorization-code flow](https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow) and [programmatic refresh](https://learn.microsoft.com/en-us/linkedin/shared/authentication/programmatic-refresh-tokens).

Bind one exact `accountUrn`, such as `urn:li:sponsoredAccount:123`, in operation settings.
Inputs cannot change accounts, credentials, headers, pivot fields or API versions.
The package does not discover unrelated ad accounts or fetch human profile identities.

| Operation | Reporting pivot |
| --- | --- |
| `linkedin-marketing.accounts.report` | ACCOUNT |
| `linkedin-marketing.campaigns.report` | CAMPAIGN |
| `linkedin-marketing.creatives.report` | CREATIVE |

Each operation calls `GET /adAnalytics?q=analytics` with the fixed account filter, inclusive UTC start/end dates and `DAILY`, `MONTHLY` or `ALL` time granularity.
The local range bound is 366 inclusive days.
Rest.li structural punctuation remains literal, while the account URN resource key is percent encoded according to [protocol 2.0](https://learn.microsoft.com/en-us/linkedin/shared/api-guide/concepts/protocol-version).
The fixed fields are pivot URNs, returned date range, impressions, chargeable clicks, landing-page clicks, external website conversions and cost in account currency.
Monetary decimal strings are preserved without floating-point conversion; unsafe numeric counts fail instead of silently losing precision.
Missing optional metrics remain absent rather than being replaced by zero.
See the [metrics schema](https://learn.microsoft.com/en-us/linkedin/marketing/integrations/ads-reporting/ads-reporting-schema?view=li-lms-2026-11).

The endpoint does not support pagination, despite legacy paging-shaped examples in the documentation.
No cursor, start/count input or response link is followed or fabricated.
LinkedIn caps a response at 15,000 elements; exactly reaching that cap produces `outcome: possibly-truncated` and a warning.
Narrow the date range or use a separately reviewed native request with narrower campaign/creative filters when that happens.
Smaller responses have `outcome: bounded`, which does not claim independent reconciliation with Campaign Manager.
An empty response carries `empty-no-activity-or-no-access`, because the API cannot distinguish no activity from missing read access in that successful envelope.

Preserve returned dates when displaying results: older daily data can be rounded to month boundaries for ALL queries.
Provider retention, aggregation, attribution and accuracy rules can make sums across daily or lower-level reports differ from a report requested directly at the desired level.
These three reports intentionally exclude professional demographics and their privacy-threshold behavior.
See [reporting restrictions and accuracy](https://learn.microsoft.com/en-us/linkedin/marketing/integrations/ads-reporting/ads-reporting?view=li-lms-2026-11).

HTTP failures and 429 use bounded safe errors, preserve status and a numeric Retry-After hint when present, and never automatically replay.
The shared JSON reader caps response bodies at 8 MiB, in addition to the element limit.
Malformed reports, incorrect pivot resources and account mismatches fail explicitly.
Raw provider messages, paging URLs, user information and unrequested fields are omitted.
Native read requests can reach other documented `/rest` resources only within the connection's actual scopes and service policy; `r_ads_reporting` alone does not authorize campaign-management metadata.
Native callers must supply the documented version/protocol headers themselves.
No writes or paid advertising actions are implemented.

`test/linkedin-marketing.test.ts` exercises six synthetic registered-template tests: all report routes, both required headers, Rest.li encoding, fixed account authority, projections, decimal preservation, ambiguous empty reports, the 15,000-element warning and failure bounds.
No LinkedIn tenant, OAuth exchange, account entitlement, production report or application approval was exercised.
