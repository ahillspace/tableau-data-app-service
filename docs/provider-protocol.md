# Provider protocol data

The connections component owns this finite configuration language.
Authentication acquisition, client authentication and native credential placement are independent.
The schema validates data at definition creation and redefinition; it never evaluates operator-authored code.

## Typed protocol data

```ts
type Selector = string[]; // own JSON object properties only, no expressions
type Scalar = string | number | boolean | null;
type Predicate = { path: Selector; equals: Scalar } | { path: Selector; exists: boolean }
  | { path: Selector; oneOf: string[] };
type ResponseRules = {
  successStatuses: number[];
  success?: Predicate[]; // all must pass
  failure?: Predicate[]; // any matches means failure, even on HTTP 200
  rejectedGrant?: Predicate[];
};
type TokenMapping = {
  accessToken: Selector; refreshToken?: Selector; expiresIn?: Selector; expiresAt?: Selector;
  scope?: Selector; scopeSeparator?: string;
  accountId?: Selector[]; accountName?: Selector[]; // first nonempty string, at most 4
};
type TokenResponse = { format: "json" | "form"; rules: ResponseRules; mapping: TokenMapping };
type ScopeParameter = { name: string; separator: " " | "," };
type JwtClaims = {
  algorithm: "RS256" | "ES256";
  issuer: string | { credential: "issuer" };
  subject?: string | { credential: "subject" | "issuer" };
  audience: string | { source: "selectedOrigin" };
  scope?: { source: "scopes"; separator: " " | "," };
  keyId?: string | { credential: "keyId"; required?: boolean };
  ttlSeconds: number; // 1..3600
};
type ClientAuthentication = { method: "none"; clientId?: string }
  | { method: "client_secret_basic" | "client_secret_post"; clientId: string }
  | { method: "private_key_jwt"; clientId: string; jwt: JwtClaims };
type Authentication =
  | { method: "authorization_code"; authorizationEndpoint: string; tokenEndpoint: string;
      refreshEndpoint?: string; refreshRedirectUri?: boolean; tokenRequestFormat?: "form" | "json"; clientAuthentication: ClientAuthentication;
      pkce: "S256" | "none"; scopeParameter: ScopeParameter;
      authorizeParameters?: Record<string,string>; tokenParameters?: Record<string,string>;
      refreshParameters?: Record<string,string>;
      response: TokenResponse; refreshResponse?: TokenResponse }
  | { method: "client_credentials"; tokenEndpoint: string;
      clientAuthentication: ClientAuthentication; scopeParameter: ScopeParameter;
      tokenParameters?: Record<string,string>; response: TokenResponse }
  | { method: "jwt_bearer"; tokenEndpoint: string;
      clientAuthentication: ClientAuthentication; jwt: JwtClaims;
      tokenParameters?: Record<string,string>; response: TokenResponse }
  | { method: "signed_jwt_exchange"; tokenEndpoint: string;
      jwt: Omit<JwtClaims, "audience"> & { audience?: string; backdateSeconds?: number };
      response: TokenResponse }
  | { method: "signed_jwt_direct"; jwt: JwtClaims }
  | { method: "tableau_pat"; apiVersion: string; siteContentUrl: string; siteId: string; sessionCacheSeconds: number }
  | { method: "static" }
  | { method: "none" };
```

Selectors have at most 8 nonempty segments of at most 128 characters and refuse prototype-related property names.
Client identity has one source, `clientAuthentication.clientId`; authorization_code requires it even when client authentication is none.
Authorization, token and private_key_jwt client assertions derive their client identity from that one value.
A private_key_jwt configuration must name that same client ID as issuer and, when supplied, subject; the engine always emits both claims from clientAuthentication.clientId.
Predicates are flat, at most 8 per list, with no regex, recursion, function evaluation or operator nesting.
Extra parameter maps have at most 32 literal entries and cannot override engine-owned grant_type, state, code, redirect_uri, PKCE, assertion or client authentication fields.
The engine creates fixed protocol substitutions for code, redirect URI, verifier, refresh token and assertions; templates cannot execute code.
Authorization-code grants send form-encoded parameters by default.
When the grant requires the original callback during renewal, `refreshRedirectUri: true` adds the service’s canonical redirect URI to the refresh body.
An explicit `tokenRequestFormat: "json"` sends the same grant and client-authentication parameters as a JSON object for both code exchange and refresh.
The token response format remains independently configured.
Refresh response mappings default to the initial mapping but may differ explicitly, as Slack user rotation requires.
Missing optional refresh token retains the existing refresh token; missing or malformed required access token makes the exchange fail safely.
Expiry is positive seconds from response receipt and is checked for finite safe arithmetic.
Account selectors may fall back from team to enterprise without introducing a general coalesce expression.
Protocol response bodies are bounded to 1 MiB, and credential exchange remains bounded to 30 seconds.
The JWT engine emits iat/exp itself and a fresh jti for private_key_jwt, using maintained libraries already present or Node/WebCrypto primitives.
A credential-sourced key ID is optional unless its selector sets `required: true`.
Required key IDs are checked when credentials are saved and before JWT signing; an import mapping must include `fields.keyId` for that requirement.
Reject algorithm/key mismatch, insecure algorithms, unsupported header fields and excessive TTL.
Private_key_jwt uses the definition's signingPrivateKey and literal client claims; it cannot reference connection credential fields or a selected native origin.
JWT bearer uses `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` and `assertion`, while private_key_jwt uses `client_assertion_type` and `client_assertion` independently.
Signed_jwt_direct has no token endpoint and places its JWT on the native request.
A `signed_jwt_exchange` posts a bearer assertion to the fixed token endpoint with an empty request body.
It supports a literal or omitted JWT audience and a 0-300 second issued-at backdate for clock skew.
The JWT expiration is measured from the signing time.
This method requires an `expiresAt` response selector for an absolute timestamp with a timezone.
Missing, invalid and past timestamps fail the exchange.
A response mapping may specify either `expiresAt` or `expiresIn`.
Only signed_jwt_direct permits selectedOrigin as audience; JWT bearer and private_key_jwt use an explicit configured audience.
A `tableau_pat` definition uses one exact versioned site API base and places its minted session in `X-Tableau-Auth`.
The operator sets a local session cache limit of 120 to 14,400 seconds with a default of 1,800.
A provider 401 discards only the session used on that request, preserving the original response and allowing the next explicit request to acquire a new session.
Sign-in rejection with Tableau code 401001 requires the connection owner to replace or correct their setup.
Explicit disconnect drops local access and attempts to sign out the last cached session.
See [Tableau reporting](tableau.md) for sites, permissions and upstream expiry.
For a static Meta connection with `meta-app-secret-proof` placement, the definition holds the application secret and the connection holds the owner's access token.
Checkout derives the Graph proof from the two current values under the connection lock.
The service replaces bearer authorization and any conflicting proof, proof timestamp or access token query parameter on the versioned Graph destination.
See [Meta Marketing](meta-marketing.md) for setup and token rotation.
With `bearer-client-id` placement, the service replaces the Authorization header with the issued bearer and sets one named header from the same OAuth application’s configured client ID.
This placement requires a single concrete API base and a client identifier suitable for a header.
The definition owns the client ID and the application secret remains confined to token acquisition.
Static Basic placement takes a structured username/password credential and encodes it once according to HTTP Basic rules.
Static `basic-api-key` placement accepts one raw sealed token and sends it as the HTTP Basic username with an empty password.
The service encodes the username and trailing colon at dispatch and replaces any caller-supplied Authorization header.
Static `header-pair` placement uses the same write-only credential shape, sending its two values in the distinct `usernameHeader` and `passwordHeader` on the native request.
The router replaces all caller copies of both header names case-insensitively.
Header names must satisfy the credential-header policy and each credential value must be valid as an HTTP header value.
Replacing this credential rotates both values together.
The console masks both values and labels them with the configured header names.
Token requests advertise the configured response format in the Accept header.
A form response uses application/x-www-form-urlencoded and a JSON response uses application/json.
Authorization-code refresh uses refreshResponse when configured and otherwise inherits response, including its format.
A matching rejectedGrant rule rejects a token grant even on HTTP 200 without a separate failure rule.
HTTP 429 and HTTP 5xx responses remain uncertain even when a rejectedGrant rule matches.
Refresh/exchange uses the existing honest `upstream: not-sent | may-have-been-sent` classification, with `refresh-uncertain` or `exchange-uncertain` after an ambiguous send.
Do not automatically replay the business request or claim that an uncertain credential exchange was refused.

A shared client-credentials definition can set `tokenRequestFormat: "marketo-identity"` for a LaunchPoint custom service.
TDAS accepts that format only for the exact Identity endpoint on the same Marketo instance as its `/rest` API base.
It sends the grant type, client ID and sealed client secret in an HTTPS POST query and requires an expiring bearer response.
The API-only owner's email is discarded and business reads send the bearer in the Authorization header.
[Marketo setup](marketo.md)

Salesforce Marketing Cloud Engagement uses `sfmc-identity` on a shared client-credentials definition.
The token request is JSON and carries the installed package's client ID, sealed client secret, numeric business unit MID and read scope.
The definition binds the exact tenant authorization and REST hosts.
An exchange must return that REST origin and a finite bearer lifetime before TDAS sends the business request.
[Marketing Cloud access tokens](https://developer.salesforce.com/docs/marketing/marketing-cloud/guide/access-token-s2s.html)

Salesforce Data 360 supports `dataCloudExchange: {salesforceOrigin}` on its shared Salesforce JWT bearer definition.
TDAS signs the core JWT using the sealed consumer key, subject and RSA private key.
It verifies the core org's returned instance URL, then exchanges its short-lived core access token at the fixed core org's `/services/a360/token` endpoint.
The resulting Data 360 bearer and its expiry enter the normal sealed connection cache after the returned Data 360 instance matches the saved tenant.
TDAS never derives a request destination from either token response.
The combined exchange shares a single deadline and database connection lock.
[Data Cloud Direct API authentication](https://developer.salesforce.com/docs/data/data-cloud-query-guide/references/data-cloud-query-api-reference/c360a-direct-api-connected-app.html)

An eBay seller authorization-code definition sets `ebayRuName` to the name generated for its registered redirect URL.
The service sends that name in the browser authorization request and initial form token exchange.
The eBay application must register the service's normal OAuth callback URL as the accepted URL for that name.
Callback state, identity binding, expiry and single-use enforcement still belong to the service.
The refresh grant omits the redirect parameter.
[Seller authorization and renewal](https://developer.ebay.com/develop/guides/sell/authorization)

Domo's `domo-identity` format sends GET to the fixed Domo token endpoint with grant type and `data` scope in its query.
The application secret travels only in HTTP Basic authentication.
The sealed bearer is scoped to the Domo datasets API base and its reported lifetime.
[Domo authentication reference](https://raw.githubusercontent.com/DomoApps/domo-documentation-hub/master/openapi/platform/authentication.yaml)

Static `plaid-item` placement binds a public client ID to the exact Plaid Sandbox or Production origin.
The definition holds the sealed application secret and each authorized connection holds its own sealed item access token.
The router accepts JSON POST for accounts/get, transactions/sync and investments/holdings/get and enforces a 64 KiB incoming limit.
It constructs the Plaid application headers, pins the API version, and inserts the current item token into the outgoing JSON body.
The endpoint and accepted outer request fields exclude transfers, credential exchange and item changes.
[Plaid protocols and headers](https://plaid.com/docs/api/)

Static `aws-sigv4` placement selects a fixed service and region.
Supported commercial endpoints are regional Athena, DynamoDB, Glue, Redshift Data API, CloudWatch Logs and Cost Explorer in `us-east-1`.
Every signed request uses POST at the exact HTTPS origin root with a JSON object, the service's JSON protocol version and its matching `X-Amz-Target` action.
The signer supplies the date, payload hash and authorization and includes the sealed session token for temporary credentials.
Only the selected content type and target are accepted from the request headers.
The request body limit is 1 MiB.
Signed calls use the calling connection's keys and the configured region.
[Credential setup and expiry](connections.md#secret-entry-and-ownership)

Static `aws-bedrock-model` placement signs bounded JSON POST requests for Converse and CountTokens at one saved model and regional Bedrock Runtime endpoint.
The credential signs the exact UTF-8 body and URI under the AWS service name `bedrock`.
[Bedrock model and credential setup](bedrock.md)

Static `aws-s3-read` placement signs GET or HEAD on exactly one virtual-hosted regional bucket.
The object path preserves repeated slashes and literal UTF-8 keys, and the credential signs only supported read query parameters and request headers, including If-Match, Range and checksum mode.
The bucket root accepts ListObjectsV2 and HeadBucket.
IAM controls both the native and named surfaces.
Named report bindings additionally constrain the object prefix, columns and byte/row limits.
[Amazon S3 signing and report reads](amazon-s3.md)

A static definition can select `credentialPlacement: { kind: "webhook-url" }` and one exact HTTPS base.
The operator or personal owner supplies a token-shaped credential containing the full webhook URL.
The origin and public path prefix must match, and the remaining literal path segments may contain letters, numbers, dots, underscores, hyphens and tildes.
Root POST requests use that private path at dispatch.
Query strings, fragments, embedded credentials, path traversal, wildcard bases and credentialed protocol callbacks are rejected.
The public connection definition, discovery and service logs retain the public base.

## Catalog and import

```ts
type CredentialImport = {
  format: "json";
  fields: { privateKey: Selector; issuer: Selector; subject?: Selector; keyId?: Selector };
  tokenEndpoint?: Selector; // compare with authentication.tokenEndpoint, never adopt
};
type CatalogTemplate = {
  id: string; name: string; description: string;
  definition: Partial<Definition>;
};
```

`GET /v1/admin/catalog` returns `{templates: CatalogTemplate[]}` and never executable hooks or secrets.
The operator catalog lists the templates supplied by this release, including provider-specific and generic API key and OAuth definitions.
The [provider catalog guide](presets.md) describes setup and links provider-specific documentation.
The console selects a template locally and submits an ordinary independent DefinitionWrite.
Required empty properties are completed by the operator before submission.
No template stores real account, tenant, deployment, endpoint override, audience site or credential data.
The Google template selects client_email, private_key and private_key_id from JSON and compares token_uri against its configured token endpoint after strict HTTPS URL normalization.
Reject missing expected token_uri, mismatch, URL credentials, fragments and unsupported source fields used as destinations.
An imported URL never becomes an outbound destination.
When the JWT subject selects `credential.subject`, an import mapping must include `fields.subject`; definition creation and redefinition reject an unsatisfiable mapping before credentials are entered.
In-place edits retain an existing protocol and do not recheck these mapping consistency rules; credential writes still validate the actual input against that protocol.
Slack bot/user templates carry scope parameter differences, nested initial user token mapping, independent refresh mappings, HTTP-200 failure predicates, lookup, revoke and webhook data.
Static Slack tokens use a static definition with Slack host and webhook defaults, not optional OAuth behavior hidden behind a missing client ID.

## Account lookup and revocation

```ts
type RequestValue = { literal: string } | { source: "accessToken" | "refreshToken" | "clientId" };
type ProtocolRequest = {
  url: string; method: "GET" | "POST" | "DELETE";
  credential: "none" | "accessToken";
  parameters?: Record<string,RequestValue>;
  encoding: "query" | "form" | "json";
  response: ResponseRules;
};
type AccountLookup = ProtocolRequest & { id: Selector[]; name?: Selector[] };
```

URLs are fixed explicit HTTPS endpoints, validated as definition data and executed through shared outbound transport.
Request credential placement follows the definition and parameters use only the three named sources above.
Lookup failure is informational and never discards an otherwise valid connection.
Disconnect ends local authority and deletes the credential regardless of remote revocation success.
Revoke failure is recorded with a stable safe code and never restores the connection.
Do not hold a database transaction open merely for informational lookup or post-disconnect revoke.

## Host patterns

Accept exact HTTPS base URLs and one wildcard within the leftmost DNS label, such as `https://*-aiplatform.googleapis.com`.
The wildcard matches one or more DNS-label characters and never crosses a dot; reject patterns in other labels or multiple wildcards.
Normalize URL hostname, default port and path; reject credentials, query, fragment and encoded path traversal.
Host matching retains the scheme, effective port and path segment boundary, so `/api` does not match `/apix`.
An app selects a concrete configured base URL or a concrete matching origin/base URL through Tableau-Service-Host.
An absent selector uses the first exact configured host; if there is no exact entry, return `host-selection-required`.
A wildcard string itself is never a default or an outbound address.
The exact global Google host is a separate entry from the regional wildcard.
Keep socket-time private/metadata address checks, verified TLS and returned redirects for every transport path.

## Inbound verification

Webhook data consists of a finite verifier, optional handshake and an event mapping.
The engine supports these verifier primitives rather than provider names in routing:

| Primitive | Required configuration | Bytes and matching |
| --- | --- | --- |
| `hmac` | Algorithm sha256, signature header, prefix, encoding hex/base64, optional timestamp header and tolerance, signed parts | Ordered parts are literal UTF-8 bytes, raw timestamp bytes and original body bytes; decoded signatures compare in constant time. |
| `compound-hmac` | Header name, timestamp key, signature key, separator, sha256, hex encoding, tolerance | Parse repeated signature keys, reject ambiguous timestamp values, construct timestamp + literal separator + raw body, accept any matching current signature. |
| `body-secret` | Batch selector and per-item secret selector | Constant-time compare each item with signingSecret, then remove that field from every delivered item. |

Signed parts are an array of at most 5 `{literal:string}`, `{timestamp:true}` or `{rawBody:true}` values, not a string template language.
Timestamps are strict epoch seconds and tolerance checks both old and far-future values.
No timestamp is required when the protocol does not supply one.
A signed Slack form may carry declarative Block Kit responses for fixed option menus and modal validation.
The app ID and workspace list are exact, and the service verifies Slack’s timestamped signature before evaluating these rules.
Suggestion queries and rejected submissions receive immediate replies and never enter the event stream.
See [interactive Slack reports](slack-block-kit.md) for limits and configuration.
The handshake union is `verified-json-echo` with a predicate/path and `query-echo` with a parameter and plain-text response.
A query echo is a protocol handshake only, runs before business verification, emits no event and uses `text/plain; charset=utf-8`, no-store and nosniff.
Event mapping uses bounded selectors for event ID/type/account, optional first-present account selectors and optional one-level batch iteration of at most 1000 items.
No nested event loops or arbitrary payload transforms exist.
Strip the configured body-secret field and known verification-only envelope fields before event payload fan-out and never log a raw webhook body.
Slack data uses v0 timestamp/raw-body HMAC and a verified JSON challenge.
Signed HMAC deliveries can select a URL-encoded `form` parser with a `fields` map from published field names to bounded input selectors.
The optional `jsonParameter` decodes an embedded JSON object, and `when` restricts admitted payloads to a configured predicate.
The parser verifies the signature before decoding, caps the signed form at 1 MiB and 128 distinct parameters, and projects the chosen fields before event extraction.
Slack command and block-action templates use this projection to exclude callback authorities and raw message content.
GitHub data uses X-Hub-Signature-256 raw-body HMAC with sha256= and no invented timestamp.
Stripe data uses Stripe-Signature t/v1 members, repeated v1 values and timestamp-dot-raw-body HMAC.
Graph basic data validates each value[].clientState and echoes URL-decoded validationToken as plain text without fan-out.
Graph rich encrypted notifications and automatic subscription lifecycle are unsupported.
Events remain optional lossy Redis/SSE delivery; handshakes must not create deduplication entries or business events.

## Webhook schema

```ts
type EventValue = { json: Selector } | { header: string } | { literal: string };
type Webhook = {
  verification:
    | { kind: "hmac"; algorithm: "sha256"; header: string; prefix: string;
        form?: { jsonParameter?: string; when?: Predicate; fields: Record<string, Selector> };
        encoding: "hex" | "base64";
        timestamp?: { header: string; toleranceSeconds: number };
        bodyTimestamp?: { path: Selector; unit: "seconds" | "milliseconds"; toleranceSeconds: number };
        parts: ({ literal: string } | { timestamp: true } | { rawBody: true })[] }
    | { kind: "compound-hmac"; algorithm: "sha256"; header: string;
        timestampKey: string; signatureKey: string; encoding: "hex";
        separator: string; toleranceSeconds: number }
    | { kind: "body-secret"; batch: Selector; secret: Selector };
  handshake?:
    | { kind: "verified-json-echo"; when: Predicate; value: Selector;
        response: "json" | "text"; responseKey?: string }
    | { kind: "query-echo"; parameter: string; response: "text" };
  event: {
    batch?: Selector; id?: EventValue; type: EventValue;
    account: EventValue[]; payload?: Selector | { fields: Record<string, Selector> };
    omit?: Selector[];
  };
};
```

Event selectors are relative to each selected batch item and header selectors refer to the original delivery headers.
An absent event ID uses a SHA-256 digest of the verified original bytes plus the batch index, for best-effort duplicate suppression only.
Account alternatives are first-present nonempty strings, bounded to four values.
The engine forcibly strips the configured body-secret path before fan-out even if event.omit is absent, and configured omit has at most eight paths.
Handshake responses are 200 with the selected content type; JSON echo requires a responseKey, while query echo is text-only.
All configured locations/names are validated with bounded lengths; malformed or excessive batches fail before any item is published.


## Protocol references and limits

The JWT bearer grant and JWT client authentication use different OAuth parameters, as specified by [RFC 7523](https://datatracker.ietf.org/doc/html/rfc7523).
The service imposes the one-hour TTL limit and finite selectors as its own bounded configuration choices.
Slack verification signs the timestamp and original body with a version prefix, following [Slack request verification](https://docs.slack.dev/authentication/verifying-requests-from-slack/).
For JSON HMAC deliveries, `bodyTimestamp` checks a numeric timestamp in the verified body against the selected tolerance in either direction.
Use `event.payload.fields` to publish only selected named values while retaining event ID, type and account extraction from the original signed item.
GitHub verification signs the original payload without a timestamp, following [GitHub delivery validation](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries).
Stripe's official [webhook implementation](https://github.com/stripe/stripe-node/blob/master/src/Webhooks.ts) establishes timestamp-dot-body signing and repeated signature handling.
Graph basic notification validation and plain-text token echo follow [Microsoft's webhook delivery contract](https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks).
These references establish protocol facts, not proof that an installation has passed live provider acceptance.

## Failure, recovery and extension

Malformed mappings, unsupported methods and invalid destinations are rejected before persistence.
An uncertain token operation keeps its uncertainty and cannot authorize a replay of business work.
Missing webhook verification material refuses event ingress without affecting native credential checkout.
A provider using these primitives needs template data only.
A genuinely new authentication or verification protocol adds one shared implementation and representative production-path tests.
