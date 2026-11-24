# Airbyte Cloud pipeline observability

`airbyteProvider` exports eleven opt-in read operations from `src/extensions/airbyte/operations.ts`.
Catalog template `airbyte-cloud` acquires short-lived bearer tokens through the application client-credentials flow at `https://api.airbyte.com/v1/applications/token`.
Create an application in Airbyte's Settings -> Account -> Applications, configure its client ID and sealed client secret, and explicitly install the required operation bindings.
The application inherits the creating user's permissions; it is not a separate grant of workspace access.
The TDAS client-credentials preset uses shared ownership, so operators must explicitly restrict the shared definition and bindings to intended callers.
No API scope string or user privilege escalation is requested.
The legacy portal API-key mechanism and self-managed deployment endpoints are outside this package.

The token exchange uses form `client_secret_post` with `grant_type=client_credentials`, matching Airbyte's maintained official SDK credential hook.
The published OpenAPI has an inconsistent `grant-type` property spelling while requiring `grant_type`; the implementation follows the working SDK request rather than reproducing that schema typo.
The response must include `expires_in`, and TDAS maps the provider lifetime instead of saving a three-minute access token as a permanent static key.
TDAS caches the token until its normal expiry boundary and acquires another through the shared credential engine; no refresh token or interactive OAuth callback is involved.
No application credentials or returned connector configurations are exposed through named results.

| Operations | Data |
| --- | --- |
| `airbyte.workspaces.list`, `workspaces.get` | Workspace identities, names and residency |
| `airbyte.sources.list`, `sources.get` | Source identities, type, workspace and definition |
| `airbyte.destinations.list`, `destinations.get` | Destination identities, type, workspace and definition |
| `airbyte.connections.list`, `connections.get` | Source/destination joins, state, schedule and configured streams |
| `airbyte.jobs.list`, `jobs.get` | Job identities, sync/reset/refresh/clear type, status and native metrics |
| `airbyte.streams.properties` | Cached stream names, supported sync modes and field/key/cursor paths |

Every operation uses the `airbyte.` prefix, fixed `https://api.airbyte.com/v1` host and GET routes.
No arbitrary HTTP headers, host, Config API call, connector execution command or sync dispatch is accepted.
Source/destination detail reads explicitly set `includeSecretCoordinates=false`, and projections omit the entire configuration regardless of what the provider returns.
Workspace notification addresses, mapper expressions, status reasons, diagnostic strings, raw application data and arbitrary returned links are also omitted.
Configured stream names/namespaces, sync modes, selected-field paths, primary keys and cursor-field paths remain available for coverage reporting.
A missing selected-fields list means the provider's default field-selection behavior, not zero selected fields.

List reads default to 20 and cap at 100 with caller-controlled nonnegative offsets.
UUID arrays use repeated query parameters consistent with the current official SDK/OpenAPI form-explode serialization.
The provider's `next` URL is never forwarded or returned.
Only a strictly advancing integer `nextOffset` is extracted after validating the exact API origin/path and absence of URL credentials/fragments; an invalid continuation fails rather than silently truncating the inventory.
Repeat the original filters and limit when using that offset.
There is no inferred end based solely on a short/empty page, no automatic page traversal and no snapshot consistency guarantee.
Omitted workspace filtering can return resources from all workspaces accessible to the application.
Use explicit workspace IDs when the Data App intends a narrower inventory.

Job filters support connection or workspace, status, job type, timestamp windows and a fixed set of documented created/updated ordering choices.
Supplying both connection and workspace filters is rejected because Airbyte otherwise ignores the workspace filter.
The current maintained schema includes `queued`, `refresh` and `clear` in addition to the older reference page's statuses/types.
Job IDs and counter fields are exact safe integers; unsafe IDs/metrics fail instead of silently losing precision.
Job metrics retain native byte/row counts and ISO-8601 duration strings, including zero values.
A failed job is confirmed reporting data and remains separate from failure to retrieve that job.
No sync, reset, clear, refresh, cancellation, source/destination creation or connection mutation is installed.
The current trigger API returns a job, but verified sources do not establish caller idempotency for an interrupted trigger, so dispatch is left to an independently designed explicit reconciliation flow.

Stream properties reads force `ignoreCache=false` and do not request an active schema reload from the source.
Results describe field paths and supported sync modes; the public endpoint does not promise a full JSON Schema, source samples or complete destination types.
Cached discovery can be stale or absent and must not be treated as proof that the source schema is unchanged.
The package does not fall back to the private/deprecated Config API to fill schema gaps.

Responses are bounded to 8 MiB, validated and projected; malformed results fail closed.
HTTP permission/not-found/transport errors retain upstream status through `airbyte-http-error` without returning raw RFC 7807 diagnostic contents.
A 429 produces `airbyte-rate-limited` and a validated integer `Retry-After` hint when supplied.
The package does not invent an undocumented fixed request quota, retry requests, walk pages or replay business actions.

Evidence: [current official SDK OpenAPI source](https://github.com/airbytehq/airbyte-platform/blob/63d665f6442d2b821fe3ed2a33b209c1b4132da3/airbyte-api/server-api/src/main/openapi/api_sdk.yaml), [official credential hook](https://github.com/airbytehq/airbyte-api-python-sdk/blob/main/src/airbyte_api/_hooks/clientcredentials.py), [Cloud base URL](https://docs.airbyte.com/developers/api-documentation), [application authentication](https://reference.airbyte.com/reference/authentication), [token endpoint](https://reference.airbyte.com/reference/createaccesstoken), [jobs](https://reference.airbyte.com/reference/listjobs), [stream properties](https://reference.airbyte.com/reference/getstreamproperties), and [errors](https://reference.airbyte.com/reference/error-messages).
Seven synthetic tests cover descriptor/template installation, real shared token-request encoding and expiry mapping, strict routes/secret projection, pagination validation, configured/discovered stream metadata, job states and errors.
No live application credentials, source calls or remote writes were used.
