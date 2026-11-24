# eBay Sell reporting

`ebaySellProvider` supplies `ebay-sell.inventory.list`, `ebay-sell.inventory.get` and `ebay-sell.traffic.daily` for the production Sell APIs.
The personal `ebay-sell` preset imports a sealed seller User access token, with upstream-managed renewal when using that static profile.
An application access token from client_credentials does not authorize these seller resources and is not a substitute for user consent.
The personal `ebay-sell-oauth` preset uses eBay seller consent, confidential client_secret_basic and the provider-specific registered RuName mapping for renewable user tokens.
The official eBay exchange does not specify PKCE, so this preset uses `pkce:none` rather than inventing unsupported parameters.

The required scopes are `sell.inventory.readonly`, `sell.analytics.readonly` and `commerce.identity.readonly`, each prefixed with `https://api.ebay.com/oauth/api_scope/`.
No identity name/address/email/phone scopes are requested.
Bind the immutable `sellerId` returned by eBay Identity, not the mutable username.
Every named operation first reads `https://apiz.ebay.com/commerce/identity/v1/user/` and verifies that ID before any seller report request.
Identity name/contact details are discarded and not returned to the app.
The Identity API is on `apiz.ebay.com`, distinct from the Sell APIs' `api.ebay.com` origin.
The three exact endpoint bases in each preset must remain allowed; app input cannot choose a host or another seller.
If the seller token changes owners, reporting fails rather than silently reading the new account.

For OAuth, register the eBay-generated production RuName in `authentication.ebayRuName` and configure its accepted URL to the service's actual saved public callback URL.
A RuName is an identifier generated in eBay Application Keys, not the callback URL itself; production and sandbox have different names and credentials.
Production consent is `https://auth.ebay.com/oauth2/authorize`; production token exchange is `https://api.ebay.com/identity/v1/oauth2/token`.
Both the consent request and initial code exchange send the same RuName as `redirect_uri`; state still binds the callback to the service's saved flow.
Refresh sends grant_type, refresh_token and the original/subset scope set with confidential Basic client authentication, without redirect_uri.
The documented refresh response contains access_token/expires_in/token_type and normally omits a new refresh token, so the existing sealed refresh token remains authoritative.
An expired/revoked refresh token or expanded consent scope requires new seller consent.
The sandbox equivalents are `auth.sandbox.ebay.com` for consent and `api.sandbox.ebay.com` for tokens; this production reporting profile does not claim sandbox analytics parity or silently switch environments.
No key, token or client secret belongs in public operation options.

Inventory list reads `/sell/inventory/v1/inventory_item` with a package page limit from 1 to 100, below the provider maximum of 200.
The current official schema describes `offset` as a zero-based page selector and `size` as page count; `total` is inventory-item count.
The helper preserves those native fields and obtains the next offset only from the provider's `next` URL, rather than inventing an offset arithmetic rule or interpreting size as rows.
It validates that URL's exact origin/path, sole limit/offset parameters, unchanged page size and forward bounded offset, then returns only a numeric `nextOffset` for a subsequent named call.
It never forwards a token to or follows an upstream-provided URL directly.
Inventory get encodes one SKU path segment and returns the requested SKU alongside projected native metadata.
The projection includes SKU/locale/condition, title/brand/MPN/ePID and ship-to-location quantity, omitting descriptions, images, seller locations, arbitrary aspects and buyer/order data.
Inventory item records cover this seller's Inventory API-managed catalog, not every listing created by another listing interface or proof of live offer publication.

Traffic is a fixed `DAY` report for operator-bound `marketplace:EBAY_US`, the only marketplace claimed by this first profile.
The host is the standard production control plane, not a promise of US data residency.
Input dates are strict calendar dates spanning at most 31 inclusive days.
The query requests only TOTAL_IMPRESSION_TOTAL, LISTING_VIEWS_TOTAL and TRANSACTION, preserving native header ordering, metric values and applicability flags.
These metrics are not interchangeable impressions/view/transaction totals, and applicable:false is not a trusted zero.
The report has no generic query input or automatic pagination; daily records are capped at 31 and source dates/lastUpdatedDate remain visible.
Provider report time zones, freshness and retention govern interpretation; do not assume this daily traffic report is a current inventory snapshot or a buyer/order ledger.
Warning IDs/domain/category remain visible while freeform error/warning text is removed.
HTTP errors, including permission/expiry/rate failures, remain explicit bounded failures with no automatic retry or credential fallback.
Native access remains separate authority; keep read scopes, endpoint restrictions and intended audiences even though named operations do not mutate listings.

Sources: [seller consent, RuName, refresh and environment endpoints](https://developer.ebay.com/develop/guides/sell/authorization), [official Inventory OpenAPI](https://developer.ebay.com/api-docs/master/sell/inventory/openapi/3/sell_inventory_v1_oas3.json), [official Analytics OpenAPI](https://developer.ebay.com/api-docs/master/sell/analytics/openapi/3/sell_analytics_v1_oas3.json), [official Identity OpenAPI](https://developer.ebay.com/api-docs/master/commerce/identity/openapi/3/commerce_identity_v1_oas3.json), and [traffic metric interpretation](https://edp.ebay.com/api-docs/sell/static/performance/traffic-report.html).
`test/ebay-sell.test.ts` covers synthetic owner preflight, private-data projection, constrained next offsets, encoded SKU, fixed traffic filters/applicability and both preset contracts.
No seller credential, live inventory/report call, buyer data or listing mutation was accessed.
