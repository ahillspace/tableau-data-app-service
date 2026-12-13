# Routing

The router forwards a Data App's native request to a provider with the right credential and streams the response back.
It owns the native request path, destination checks and streaming.
Credentials come from [connections](connections.md).
Native requests and each provider send in a named operation require current [service admission](identity.md#service-admission) at checkout.
Requests already sent to a provider can finish after access changes.

## Request shape

A Data App calls `/v1/native/{definitionId}/{path}`, or `/v1/native/{definitionId}` with no path, with any HTTP method, query, headers and body.
The router joins path and query to the first exact API host, or to the concrete host selected with Tableau-Service-Host when it matches a configured exact or constrained-pattern base URL.
If all hosts are patterns, a concrete selection is required; a wildcard literal is never an outbound destination.
For ordinary header and query credentials, the router preserves the raw path and joins it under the selected base path.
Some credential placements also bind the outbound request to a specific path, method or body, as described below.
A selected host must preserve scheme, effective port and base-path segment boundaries.
For ordinary header and query credentials, an explicitly selected `:443` is retained in the outgoing Host header even though it matches the implicit HTTPS port.
A wildcard occurs only inside the leftmost DNS label and cannot cross labels.
A nonmatching host or escaping path fails before sending credentials; see [host patterns](provider-protocol.md#host-patterns).

## What the router changes

On the request, the router:

- removes every `Tableau-Service-*` header, including the service bearer, which the SDK always sends as `Tableau-Service-Authorization`;
- removes the service's own cookies from `Cookie`, keeping every other cookie the app sends;
- removes hop-by-hop headers (`Connection` and the headers it names, `Keep-Alive`, `Proxy-*`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`, `Expect`) and `Host`, which the outgoing connection sets;
- applies the definition's credential placement to the outbound request, replacing the fields that placement owns.

On the response, the router removes hop-by-hop headers, `Proxy-*` headers, the provider's own `Access-Control-*` and `Strict-Transport-Security` headers and any `Tableau-Service-*` header, and adds CORS headers that expose every response header to the app.
The `Tableau-Service-` namespace belongs to the service, so a provider response can never pass for a service error.
Authenticated native responses override provider cache directives with `Cache-Control: private, no-store` to prevent reuse across viewers and selected provider hosts.
Provider `CDN-Cache-Control`, targeted `*-CDN-Cache-Control` and `Surrogate-Control` directives are removed, and delivery sets `CDN-Cache-Control: no-store` at the intermediary boundary.
TDAS supplies its own [HSTS policy](operations.md#https-response-policy), including on physical carrier responses.
Provider HSTS is absent from reconstructed native metadata.
Status, other headers, content type and body pass through.

The router sets no size limit on bodies or headers, no limit on method names, no content-type rule, and no cap on concurrent outgoing connections.
It blocks no provider endpoint.

## Streaming

Request and response bodies stream through with backpressure; the router never buffers a whole body.
A healthy stream has no total time limit.
Timeouts apply to connecting (10 seconds), to waiting for response headers (120 seconds), and to a stream in either direction that makes no progress (120 seconds), each configurable.
A client abort aborts the upstream request; an upstream abort ends the client response with an error.

## Retries

The router never retries a request.
A failure is reported with whether the request may have reached the provider:

| Code | Status | Meaning |
| --- | --- | --- |
| `upstream-unreachable` | 502 | Connection was never established, including a connect timeout; the provider did not receive the request. |
| `upstream-interrupted` | 502 | The connection failed after the request started; the provider may have acted. |
| `upstream-timeout` | 504 | The response headers or a stalled body timed out; the provider may have acted. |

A provider's own error is not a router failure; its status and body pass through unchanged.

## Destination checks

The router protects the credentials it holds and the network it runs in.

- Only HTTPS API hosts are reached, with TLS verified against Node's bundled certificate authorities and the system trust store.
- Each connection's resolved address is checked when the socket opens, so DNS changes cannot redirect a credential.
  Loopback, link-local, private, unique-local, multicast and cloud metadata addresses are refused unless the definition sets `privateHosts`; metadata addresses are refused always.
- Redirects are returned to the app, never followed by the router, so a credential never follows a redirect.

## Credential placement

| Placement | Request change |
| --- | --- |
| `bearer` | `Authorization: Bearer <token>`. |
| `header` | A named header with an optional prefix. |
| `query` | A named query parameter. |
| `basic` | HTTP Basic from a structured username/password credential. |
| `basic-api-key` | HTTP Basic with the token as username and an empty password. |
| `header-pair` | Place the two halves of a credential pair in the configured headers. |
| `bearer-client-id` | Send the access token as a bearer and the configured OAuth client ID in a second header. |
| `meta-app-secret-proof` | Send the token as a bearer and the derived proof in the query string. |
| `webhook-url` | Send a POST on the definition root to the sealed webhook path on its configured host. |
| `plaid-item` | Set the Plaid application headers and insert the connected owner's item token in the supported JSON reporting requests. |
| `aws-sigv4`, `aws-s3-read`, `aws-bedrock-model` | Sign the permitted request for the configured AWS service, S3 bucket or Bedrock model and region. |

The placement determines which fields the service sets and any method, endpoint and body restrictions needed to use that credential.
The [provider protocol](provider-protocol.md) details those limits.

## Capabilities

Operators can attach an installed provider package's named operation to a connection definition.
The router admits a request to `/v1/capabilities/{definitionId}/{name}` against current definition authority, then validates input and captures the typed options and definition generation.
Each upstream send uses ordinary native checkout and verified transport for that generation.
An admitted call can finish with captured options after a detach, while later calls are refused.
A handler result that fails validation returns `capability-result-invalid` and reports whether the provider may have acted.
A missing or hidden attachment answers 404, while a visible attachment whose code is unavailable answers 503.
Native endpoint access continues through the definition and connection.

## Failure and recovery

| Failure | Behavior |
| --- | --- |
| Checkout fails | The checkout's code and status from [connections](connections.md#connections-and-checkout) are returned; nothing is sent upstream. |
| Service bearer missing or invalid | `sign-in-required` with status 401; nothing is sent upstream. |
| Service admission denied or unverifiable | `403 admission-denied` or `503 admission-unavailable` blocks the next send, though earlier sends may have reached the provider. |
| Destination refused | `destination-refused` with status 502, naming the host, not the address. |
| TLS verification fails | `upstream-tls-failed` with status 502. |
| Upstream failure | One of the codes in [retries](#retries). |

## Extension

A definition declares its hosts and placement; an explicit code extension supplies capabilities.
A new placement is a new entry in the placement table, implemented once in the router.

## Opt-in browser transport

The browser SDK uses the versioned [native carrier](events-sdk.md#native-browser-carrier) for readable redirects and GET/HEAD bodies.
Only an authenticated POST can use the single `Tableau-Service-Native-Method` control, with GET or HEAD and response-carrier version 1; duplicate or unsupported controls fail before provider access.
A response carrier is used only after `Tableau-Service-Native-Response: 1`, for status 300-399 or tunneled HEAD responses.
The HTTP adapter alone supplies trusted provider provenance and filtered metadata, while the router consumes all reserved service headers.
Native bodies remain raw streamed bytes with ordinary authority, destination checks and no business replay.
