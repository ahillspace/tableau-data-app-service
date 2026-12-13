# App Store Connect report metadata

Package and preset `app-store-connect`, export `appStoreConnectProvider`, supplies four read-only operations: `app-store-connect.report-requests.list`, `app-store-connect.reports.list`, `app-store-connect.report-instances.list`, and `app-store-connect.app-versions.list`.
The package reads existing resources only; it does not request report generation, provision analytics, submit apps, read individual crash payloads, or download report segments.
An empty report list is not a zero-crash or zero-sales measurement.

Use a dedicated team App Store Connect API key and seal its ES256 private key, issuer ID, and key ID using the normal JWT credential fields.
The preset requires the key ID and rejects an incomplete credential without replacing a working one.
Catalog templates do not update saved definitions.
Redefinition disconnects existing connections.
For an existing definition, redefine it with `authentication.jwt.keyId: {"credential":"keyId","required":true}`.
Then reconnect with the issuer, key ID and private key.
The preset uses direct signed JWT delivery with audience `appstoreconnect-v1` and a 600-second lifetime, below [Apple's normal 20-minute maximum](https://developer.apple.com/documentation/appstoreconnectapi/generating-tokens-for-api-requests).
No exchange endpoint, OAuth subscription credential, or developer session cookie is involved.
Choose the least-privilege API key role compatible with the selected reads; Apple recommends Sales and Reports when sharing an analytics key with a reporting processor in its [analytics report guide](https://developer.apple.com/documentation/appstoreconnectapi/downloading-analytics-reports).
Key role and account eligibility still determine access; the preset does not grant them.
Revoke the dedicated key in App Store Connect when retiring the connection.

Operator options fix numeric `appId`.
Existing [request inventory](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-apps-_id_-analyticsreportrequests.md) and [version inventory](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-apps-_id_-appstoreversions.md) use that exact app route.
For reports bind `requestId`, and for instances bind `reportId`, copied from the chosen app's discovery results.
The [reports route](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-analyticsreportrequests-_id_-reports.md) and [instances route](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-analyticsreports-_id_-instances.md) are rooted at those resource IDs; the API does not carry the app ID in those paths.
The operator must verify their app membership during setup; the package does not infer parent membership from an opaque report ID or continuously walk the app's complete request inventory.
Callers cannot select alternative app/request/report IDs or arbitrary endpoints.

Input accepts `limit` from 1 to 50 (default 25) and optional previous `next` URL as `cursor`.
Each call returns one bounded page, not a full report dataset.
Next links must preserve exact Apple origin, resource path, limit, and a single native cursor, without includes, expansions, or other parameters.
Resource relationships, download links, arbitrary attributes, and raw upstream error details are omitted.
Request metadata retains access type and inactivity status; reports retain name/category; instances retain granularity/processing date; versions retain selected platform/version/release status fields.
Report processing dates describe processing, not necessarily the reporting interval or freshness of all source data.
Native 403 and throttling remain errors, validated Retry-After is exposed when available, and no business request is replayed automatically.

Synthetic tests verify all four result projections, credential mode/preset validation, fixed wire routes, native cursor restrictions, invalid responses, and one-request throttling.
No Apple account, report provisioning, paid API call, or real app data was used.
