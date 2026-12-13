# Events and SDK

This document covers optional live provider events and the browser SDK.
Shared types are in [contracts](contracts.md).

## Events

Events are optional and off by default.
Setting `REDIS_URL` turns them on.
With events off, the service creates no Redis client and needs no Redis.
The stream returns the ordinary `404 not-found` response, while ingestion returns `404 events-off`.

### Event sources

A definition selects [typed verification, handshake and extraction data](provider-protocol.md#inbound-verification) for deliveries at POST /v1/events/ingest/{definitionId}.
The shared Events owner interprets that data and never runs an operator-authored script.
A source that needs one verifies deliveries with the definition's sealed signing secret, and a delivery that fails verification is refused before anything is published.
The ingest route reads the body as raw bytes, because provider signatures cover the exact bytes.
Signed-form definitions select fields for publication after verification and return their acknowledgment before fan-out.
JSON and signed-form fields must contain valid UTF-8, including percent-encoded form bytes.
Malformed text returns `400 event-invalid` before publication.
The service does not replace malformed characters.
For Slack commands and Block Kit actions, configure one of the [signed form templates](slack-workflows.md#receive-a-slash-command-or-a-block-kit-action).
An event carries an ID, its definition ID, an event type, the provider account it concerns, the provider's payload, and a receive time.
Webhook JSON integers outside JavaScript's safe integer range are preserved as strings containing their original number text before event mapping.
Safe integers remain numbers.
This also applies to JSON embedded in signed forms.
Verified webhook ingestion is independent of viewer access.
For shared and personal definitions alike, delivery requires an admitted subscriber whose site is in the definition's audience.

### Verification boundaries

Slack uses timestamped raw-body HMAC; GitHub uses raw-body HMAC without an invented timestamp requirement.
Stripe supports compound timestamp headers and multiple candidate signatures.
Graph basic notifications compare each clientState in constant time and remove verification material before fan-out.
The Graph validationToken handshake returns URL-decoded plain text and emits no business event.
Rich encrypted Graph notifications and automatic subscription lifecycle are not implemented.
A missing webhook signing secret refuses ingress but never blocks normal native checkout.
Disabled Events rejects ingress before collecting a request body.
Webhook ingress has a one MiB body budget, enforced while collecting bytes before verification; oversized deliveries return `request-too-large`.
Verification uses original request bytes, bounded selectors and constant-time comparisons.
Jira secure admin webhooks use raw-body HMAC with a fixed site binding; this does not imply support for OAuth/Connect webhook registration authentication.
Azure DevOps Service Hooks can use the narrowly scoped http-basic verifier with a public fixed username and sealed inbound signingSecret password, separate from outbound credentials.
Basic ingress requires one canonical Authorization header and rejects duplicates before normalization, unsigned handshakes and event selectors that expose credential headers.
It authenticates a shared password over the normal HTTPS boundary, without claiming a signed body or freshness.
Raw-body digest event IDs let consumers recognize byte-identical retries, but the service has no durable replay/duplicate ledger and no guarantee of complete delivery.
Handshake requests never enter fan-out or emit business events.

### Fan-out

The receiving API replica answers the provider first, then publishes each event to Redis publish and subscribe.
Every API replica subscribes to the exact channel derived from its canonical installation public origin and delivers to its own streams.
All replicas of one installation must share its public origin.
Give independently administered installations distinct public origins and a separate Redis account for each installation when they share a Redis server.
Restrict each account's Pub/Sub channel ACL to its exact channel, `tableau-data-app-service:events:v1:<digest>`, where `<digest>` is the lowercase hexadecimal SHA-256 of the canonical public origin with no trailing slash.
Use separate Redis servers if the deployment cannot enforce per-account channel permissions.
Changing the public origin changes the event channel and has no replay or bridge across the change.
Delivery is lossy: there is no replay and no stored backlog.
Before per-client delivery, each API replica keeps at most 256 queued events plus one active authority check and skips events with no local subscription.
If that queue fills, the oldest queued event is discarded and a `fan-out-overflow` loss indication is recorded for its affected streams.
Pending loss indications coalesce: a stream retains its first pending reason until it can send `possible-loss`, so an overflow may be represented by an already pending loss reason.
Shutdown discards pending deliveries and closes streams.

### Streams

A Data App opens a server-sent event stream at `GET /v1/events/stream?definitions=a,b` with its app bearer, naming up to 50 definitions.
Each definition must exist, be enabled, include the caller's site in its audience and have an event source; otherwise the stream is refused with an ordinary JSON error before it starts.

The stream sends these frames:

| Frame | Meaning |
| --- | --- |
| `event` | One event the identity may receive. |
| `possible-loss` | Events may have been missed, with a reason: `stream-start`, `slow-client`, `fan-out-overflow`, `fan-out-reconnected` or `fan-out-unavailable`. |
| `end` | The service closed the stream for good, with a reason: `session-expired`, `session-ended` or `service-stopping`. |

Every stream starts with `possible-loss` because nothing before it is replayed.
A comment heartbeat is sent every 25 seconds.
Each stream buffers up to 256 frames for a slow client; when the buffer fills, the oldest events are dropped and the client gets `possible-loss`.
TDAS checks the session and [service admission](identity.md#service-admission) on opening and again every 30 seconds or sooner when the session or group decision expires.
While rechecking, TDAS withholds events, including buffered frames.
If admission is denied or cannot be verified, the stream closes with `session-ended` and discards pending events.

### Failure

A Redis failure stops event fan-out, and streams report `possible-loss` with `fan-out-unavailable`, then `fan-out-reconnected` when it recovers.
If publication fails while the bus remains ready, the receiving replica signals `fan-out-unavailable` to its streams subscribed to the affected definition.
The replica retains one pending loss indication in memory for the installation and retries sending it independently of ordinary events.
When Redis accepts the notice, other replicas signal `fan-out-unavailable` on their open streams even if their own connections stayed healthy.
Missed provider events are never replayed.
All replicas must be upgraded to receive these additional notices during a rolling update.
Older replicas continue ordinary event delivery and ignore the notices.
Recovery notices are best effort and have no durable storage.
A publishing replica that stops before its notice succeeds can leave healthy replicas without a loss signal, and a disconnected subscriber can miss a notice.
If the current definition cannot be checked for a delivery, streams subscribed to that definition receive `possible-loss` with `fan-out-unavailable`.
Later events resume on the same stream once the definition can be checked again.
The app uses the loss signal to reconcile missed changes.
Public API readiness returns empty HTTP 503 when the event bus is disconnected while events are on, without naming its checks.
The operator status API retains dependency observations.
Native requests, Jobs, sign-in and the operator API do not depend on Redis.

## Browser SDK

The base SDK is an ES module with no runtime dependencies, served at `/v1/tools/sdk/index.js`.
It keeps the active bearer in memory.
Where browser storage works, a normal same-tab reload or replacement Service can restore from an encrypted token without a prompt.
First use and pages without a usable token need an explicit sign-in click.
The popup can reuse the first-party sign-in on the service origin.
The build fails if the minified base module reaches 15 KiB.

The following example expects buttons with IDs `sign-in`, `retry`, `connect` and `request`, plus text elements `identity` and `session-status`.

```ts
import { createService } from "https://service.example/v1/tools/sdk/index.js";

const service = createService({ origin: "https://service.example", appId: "sales-notes" });
const signInButton = document.querySelector<HTMLButtonElement>("#sign-in")!;
const retryButton = document.querySelector<HTMLButtonElement>("#retry")!;
const connectButton = document.querySelector<HTMLButtonElement>("#connect")!;
const requestButton = document.querySelector<HTMLButtonElement>("#request")!;
const identity = document.querySelector<HTMLElement>("#identity")!;
const sessionStatus = document.querySelector<HTMLElement>("#session-status")!;

function showAccount() {
  const session = service.session;
  if (!session) return;
  identity.textContent = `${session.userName} (${session.siteContentUrl})`;
  sessionStatus.textContent = "";
  signInButton.hidden = retryButton.hidden = true;
  connectButton.disabled = requestButton.disabled = false;
}

async function restoreSession() {
  sessionStatus.textContent = "";
  identity.textContent = "";
  signInButton.hidden = retryButton.hidden = true;
  connectButton.disabled = requestButton.disabled = true;
  try {
    if (await service.restore()) showAccount();
    else signInButton.hidden = false;
  } catch (error) {
    sessionStatus.textContent = "Your sign-in could not be checked. Retry when available.";
    retryButton.hidden = false;
  }
}

signInButton.addEventListener("click", async () => {
  try {
    await service.signIn(); // Call directly from the click to open the popup.
    showAccount();
  } catch (error) {
    sessionStatus.textContent = String(error);
  }
});
retryButton.addEventListener("click", restoreSession);
void restoreSession();

// Select a definition the viewer can use before enabling provider actions.
connectButton.addEventListener("click", () => service.connect("crm"));
requestButton.addEventListener("click", async () => {
  const response = await service.fetch("crm", "/v2/contacts");
  // Render the provider response in your app.
});
```

### Surface

| Member | Does |
| --- | --- |
| `createService({ origin, appId, attribution?, fetch?, window? })` | Creates the client; `attribution` overrides what is read from the page. |
| `restore()` | Uses this Service's private token, or loads its saved encrypted token before a selection, without a prompt. Resolves `false` locally without a usable token, or on HTTP 401 or 403. Other failures reject. |
| `signIn()` | Opens a popup synchronously from a user gesture for this Service, then completes proof-bound sign-in. |
| `session`, `signedIn` | The current session and whether one is held. |
| `attribution()` | The site content URL, workbook and view the SDK declares. |
| `signOut()` | Drops active page credentials and invalidates pending sign-ins, Connect attempts, restores and automatic retries. Retains private and saved restore ability. Does not revoke server or Tableau sessions. |
| `request(path, init?)` | Call a rooted route on the service origin with the current bearer and receive a `Response`. |
| `fetch(definitionId, path, init)` | A native request; `path` starts with `/`. |
| `capability(definitionId, name, input)` | Calls a named operation attached to the definition. |
| `definitions()`, `definition(id)` | Definitions the viewer's site may use, with ownership, setup options, connection status and account. |
| `connect(definitionId)` | Runs the OAuth connect popup for a personal definition; call from a user gesture. |
| `setCredential(definitionId, credential)` | Stores a typed personal credential, including a token, signing credential, Tableau PAT or supported catalog JSON import. Returns the committed definition with optional account enrichment for that saved connection. |
| `disconnect(definitionId)` | Disconnects the viewer's own connection. |
| `jobs.submit(handler, input, { definition, key? })` | Admits a Job; a random UUID key is used when `key` is omitted. |
| `jobs.list({ state?, limit?, before? })` | Lists owned Jobs; pass the last returned Job ID as `before` for the next page. |
| `jobs.get`, `jobs.result`, `jobs.cancel`, `jobs.wait` | Reads, lists, fetches the result of, cancels, or polls a Job until it finishes. |
| `events.subscribe(definitionIds, onEvent, { onLoss, onEnd })` | Opens a stream that reconnects with a backoff of 1 to 30 seconds and returns `{ close }`. |
| `readAttribution(...urls)` | Reads site, workbook and view from Tableau URLs. |

### Behavior

- Call `restore()` on startup and show the selected account before enabling protected actions.
  A fresh Service tries its saved encrypted token before selecting a viewer.
  Without a usable saved or in-memory token, `restore()` resolves `false` without a network request.
  Offer a sign-in button whose click calls `signIn()` directly.
  Successful redemption supplies a private `restoreToken` and attempts a bounded encrypted save before `signIn()` resolves.
  Successful restore supplies a bearer without replacing the token or rewriting its saved ciphertext.
- Saved tokens use sessionStorage and a stable non-exportable AES-GCM 256-bit key in IndexedDB.
  Each save uses a fresh random IV and binds the normalized TDAS origin and app ID to the ciphertext.
  The browser scopes storage to its partition, the app origin and the page session.
  A normal same-tab reload or replacement Service can use the saved token within that scope.
  Independent tabs start fresh, though a window opened from another tab may initially inherit a copy of its sessionStorage.
  Same-origin code with equivalent storage access can use the browser key.
  Non-exportability does not isolate the token from that code or imply hardware protection.
- The SDK skips saved-token access in opaque or unknown window origins, including sandboxed HTTPS documents whose window origin is `null`.
  Denied or unsupported storage and failures of optional reload encryption leave interactive sign-in and same-Service in-memory renewal working.
  A fresh page then needs a sign-in click.
  Interactive sign-in requires secure random bytes and a SHA-256 digest to create its proof and fails if either operation is unavailable.
  The active bearer is never persisted.
- Where persistence works, the most recently accepted interactive sign-in selects the saved token for a matching storage scope.
  Existing Services keep their own selected token and never load a different viewer from storage, including after a 401.
  If a replacement token cannot be saved, the old saved selection is removed only while sessionStorage is accessible and can be changed.
  Inaccessible storage cannot be cleared.
  If access later returns, a later load may restore the earlier account if TDAS still accepts its token.
  Show the restored account before enabling protected actions.
  Local `signOut()` clears active credentials and pending work while retaining restore ability, including the matching saved token.
  Cancelled or superseded work cannot later install credentials or save a token.
- If `restore()` returns `false`, offer interactive sign-in so Tableau can verify a newly listed account.
  On a protected call, `403 admission-denied` means the account cannot use this installation.
  A `503 admission-unavailable` error means verification failed and may succeed later.
  Neither error triggers automatic replay of the protected call.
  Restore clears active page credentials on 401 or 403.
  Only 401 clears this Service's restore token.
  It removes matching saved ciphertext only while sessionStorage is accessible and can be changed.
  Expired or revoked tokens and sessions, lost site trust and the sign-in limit still prevent restore.
  A 503, transport failure or malformed session response rejects and permits a later restore attempt with the retained token.
  Concurrent restores share one attempt.
  Sign-out or a replacement interactive sign-in resolves a pending shared restore as `false` without waiting for its network request or response body.
  Protected calls waiting on that attempt reject with `sign-in-required`.
- `fetch` returns the provider’s status, headers and streamed body as a `Response`; a versioned browser carrier makes redirects inspectable and permits GET/HEAD bodies without replay.
- All SDK API calls use `credentials: "omit"`, including redemption and restore.
  Calls that carry the bearer use `redirect: "error"`, so an unexpected front-door redirect fails without forwarding the bearer.
  Provider redirects use a physical 200 carrier and reconstruct an inspectable native Response; they are not followed.
- Service errors are thrown as `ServiceError` with the stable code, the status, any field errors and an `upstream` field that says whether the provider may have received the request.
  A named operation can report the original provider HTTP status in `upstreamStatus`, including an expired sync cursor (410).
  For a named operation that reports a rate-limit delay, the SDK exposes the provider delay in `retryAfterSeconds`.
  When a later step fails after the provider allocated a resource, a supporting operation returns its kind and ID on the error in `confirmedResource`.
  On native and capability routes the service marks its own errors with `Tableau-Service-Error: 1`, and the router removes that header from provider responses, so a provider response is never taken for a service error.
- A pending `connect()` rejects with `sign-in-required` after sign-out or a replacement interactive sign-in, including while its start or final definition lookup is pending.
  A same-viewer bearer restore does not cancel Connect.
- If restoration changes the viewer identity, the SDK throws `viewer-changed` without resending; show the newly restored account and require a fresh viewer action.
- A marked `401 sign-in-required` response means the service rejected the bearer before calling a provider.
  For a request body that can be replayed, the SDK attempts one restore and resends once only after a successful restore with the same deployment, site and user.
  If restore resolves `false`, the request throws `sign-in-required` and the app can offer sign-in from a viewer click.
  If restore rejects, the request propagates that error without replay, including `503 admission-unavailable`, transport errors and `session-response-invalid`.
  Handle those failures separately from interactive sign-in and allow a later retry.
  A provider's own 401 is returned to the app and never resent.
- `restore` and `signIn` read the page's attribution (site content URL, workbook and view) from the page URL and referrer, and send it with the app ID.
- A service popup failure rejects the pending `signIn()` or `connect()` with the reported stable code, including `internal-error` for an unexpected failure.
  The error preserves the popup page's HTTP status, and the SDK closes the failed popup.
  SDK-local errors and messages from older service versions without an HTTP status retain status 0.
  The app can offer another attempt from a viewer click.
- SDK errors include `popup-blocked`, `popup-closed`, `sign-in-cancelled`, `session-response-invalid`, `connect-incomplete`, `invalid-path` and `invalid-options`.
  A malformed session envelope is rejected before the SDK adopts its credentials.

The SDK validates only what it needs to talk to the service.

### Discover an installation

From the service URL, fetch `/v1/discovery` for the built browser SDK and its types.
Installations with `TOOLS_HTML_ENABLED=true` also link a working example and Tableau sign-in guidance.
HTML tools default off.
Anonymous discovery has no catalogs, optional service availability or release version.
Base and optional SDK assets remain publicly downloadable regardless of HTML mode.
After app sign-in, `service.request("/v1/discovery")` returns the viewer's current service actions, provider definitions, connection readiness and attached operation contracts.
Use the returned definition ID, qualified operation name and input contract to call `service.capability(definitionId, name, input)`.

The SDK waits for a promise returned by `onEvent` or `onLoss` before delivering another frame.
A synchronous exception or rejected promise ends the subscription with `onEnd("event-callback-failed", error)` after disposing its reader.
Callback failures never trigger transport reconnection.
Closing the subscription or signing out releases the reader without waiting for a pending callback and prevents further delivery.
The SDK cannot cancel work already started by a callback.
A disabled stream's ordinary 404 is terminal and calls `onEnd("not-found", error)` without reconnecting.
Enabled but unavailable event transport remains retryable with backoff.

### Work with a Storage workspace

After sign-in, read `links.storageSdk`, `links.storageSdkTypes` and `links.filesSdkTypes` in authenticated discovery for the matching optional module and its declarations.
After sign-in, use the same service instance and the workspace ID supplied by the author.

```ts
import { workspace } from "/v1/tools/sdk/storage.js";

const project = workspace(service, workspaceId);
const data = await project.graphql(query, variables);
const { data: entries, error } = await project.files.from("assets").list();
if (error) throw error;
```

GraphQL execution errors raise `StorageGraphQLError` with `errors` and any partial `data`.
Files methods return `{ data, error }`.
The workspace's grants determine which operations the viewer may perform.
See [Relational Storage](storage.md) and [Files](files.md#http-routes).

### Native browser carrier

The SDK opts in with `Tableau-Service-Native-Response: 1`; ordinary native HTTP clients retain their existing direct statuses and manual redirect behavior.
Every HEAD request, and a GET with a supplied body including an empty string, uses POST to the same route with `Tableau-Service-Native-Method` naming HEAD or GET.
Using POST for HEAD keeps service error JSON readable, including `sign-in-required` for session recovery; the provider still receives HEAD and its response has no body.
Other requests retain their normal method.
FormData must omit an explicit Content-Type so the browser generates its matching boundary.
Responses with native status 300-399 and responses to tunneled HEAD requests use physical status 200, `Tableau-Service-Native-Origin: provider` and `Tableau-Service-Native-Metadata`.
Metadata is base64url UTF-8 JSON `{version:1,status,headers}` with a 65,536-character encoded limit; it contains filtered native header pairs and no body.
The SDK validates controls and constructs a Response with native status, headers and the existing body stream; invalid controls cancel the stream and reject as `native-protocol-error` without replay.
HEAD and bodyless statuses have null bodies; representation length/encoding stay in metadata without framing a nonexistent physical payload.
Body-bearing carriers keep physical representation encoding/length, so the browser decodes once as with an ordinary response.
A reconstructed Response has an empty URL and statusText, type `default` and redirected `false`; inspect its native status, headers and body.

Cancelling a Job wait or another signalled request stops that caller’s pending session-recovery wait immediately and prevents its send or replay.
Other callers continue sharing the same restore attempt; cancellation does not sign out the page or invalidate another caller’s authentication work.
