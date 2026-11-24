# PandaDoc document workflow reporting

The `pandadoc` package provides four reads for document metadata, lifecycle status and a compact event timeline.
It does not create, send, edit, sign, download, embed or delete documents.
Each invocation makes one upstream GET with no automatic retry or hidden follow-up action.

## Read-only registered OAuth

Register an OAuth application in the intended PandaDoc workspace, confirm API availability in the account's plan, and register the service's exact callback URI.
Set the client ID and seal its client secret through normal definition-secret setup.
The preset uses `https://app.pandadoc.com/oauth2/authorize` and `https://api.pandadoc.com/oauth2/access_token`.
It requests only `read`, including the documented scope field in form token exchange/refresh requests.
It does not request `write` or the deprecated combined `read+write` spelling.
See [authorization](https://developers.pandadoc.com/reference/authorize-a-user.md), [token exchange](https://developers.pandadoc.com/reference/access-token) and the vendor's [OpenAPI](https://github.com/PandaDoc/pandadoc-openapi-specification/blob/main/openapi.json).

The supported confidential flow uses form `client_secret_post`, normal service-managed state and expiry/refresh mapping.
The vendor's documented flow does not establish PKCE support, so this preset does not claim it.
The one-use authorization code must be exchanged promptly; expired/rejected grants require reconnecting.
The provider does not replay a failed API call after refreshing or infer a successful consent from a synthetic token test.
New integrations use OAuth as recommended by the current [authentication overview](https://developers.pandadoc.com/reference/auth-overview); legacy API-Key authentication is not installed by this preset.

All data requests use the exact `https://api.pandadoc.com` origin and Bearer placement.
No returned workspace, document, storage or recipient URL becomes a credential destination.
The native router's configured exact allowlist remains authoritative.
The preset defaults to personal ownership and follows the connected user's actual workspace/document authority.
A deliberately shared definition uses that one user for its configured app audience, not each viewer's own PandaDoc identity.
No workspace role, recipient permission or plan capability is granted by installing the package.

## Four reporting operations

| Operation | Request |
| --- | --- |
| `pandadoc.documents.list` | GET `/public/v1/documents`, one creation-window/page query. |
| `pandadoc.documents.status` | GET `/public/v1/documents/{documentId}`. |
| `pandadoc.documents.details` | GET `/public/v1/documents/{documentId}/details`, compact projection. |
| `pandadoc.documents.audit` | GET `/public/v2/documents/{documentId}/audit-trail`, one offset page. |

The v2 audit route is intentionally distinct from v1 document metadata routes.
The current [document list](https://developers.pandadoc.com/reference/list-documents), [status](https://developers.pandadoc.com/reference/document-status), [details](https://developers.pandadoc.com/reference/document-details) and [audit reference](https://developers.pandadoc.com/reference/list-document-audit-trail) define these reads.
Metadata output keeps identity/name/status and available creation/modification/sent/completion/expiry/version fields.
Details adds content modification time, reference/folder identities and tags.
It omits recipients, actor profiles, field/token values, pricing tables, arbitrary metadata, linked objects, lock-holder identity and raw content.
The detail endpoint returns those broader fields upstream, so local projection occurs only after bounded JSON decoding; use the status operation when compact status alone is sufficient.
No PDF, signature image or document download request is made.

Audit output keeps only event ID, numeric action code and creation timestamp.
It excludes user email, IP address and free-form reason text.
Unknown future numeric actions remain evidence rather than being converted into a known success action.
This compact timeline is not the full legal audit record or proof that a named person signed.

## Status and bounded paging recipe

Attach the named operations to the registered OAuth definition, here `pandadoc`.
Use the existing SDK:

```ts
const page = await service.capability<{
  results: { id: string; name: string; status: string }[];
  page: number; limitReached: boolean;
}>("pandadoc", "pandadoc.documents.list", {
  createdFrom: "2026-11-01T00:00:00Z",
  createdTo: "2026-11-24T00:00:00Z",
  page: 1, count: 50,
});
if (page.results[0]) {
  const state = await service.capability("pandadoc", "pandadoc.documents.status", {
    documentId: page.results[0].id,
  });
  renderWorkflowState(state);
}
```

The list uses an explicit positive creation window of at most 31 days, count 1-100 and page starting at one, ordered by creation time.
The start boundary is inclusive and the end boundary exclusive according to the provider's documented filters.
`limitReached` means the requested page count was reached; it does not prove another result exists.
Advance the page with the same dates/count until a short or empty page; concurrent edits can affect a scan, which is not a snapshot transaction.
No returned link is followed and no unsupported cursor is fabricated.
Audit input uses `limit` 1-100, default 50, and `offset`, default zero.
Its returned `count` is the total available events; advance by the requested limit while preserving document identity, stopping on a short/empty page or the total.

Provider status strings are preserved.
In particular, `document.uploaded` is processing, `document.error` is a terminal creation failure, and sent/viewed states are not the same as completed by all recipients.
Other statuses can describe approval, payment, rejection, scheduling or manual workflow changes; do not infer authorization to act from the status label.
The package never invokes an action to move the document to another state.
Applications own any bounded polling cadence, cancellation and stale-data indication; the vendor recommends webhooks for event-driven workflows, but registering a receiver is outside these reads.

HTTP errors, 429, malformed/oversized JSON and mismatched detail IDs fail with normalized errors and no retry or raw download fallback.
The shared 8 MiB decoded response bound applies before projection, so a complex document's details can fail even when the displayed metadata would be small.
Use native `service.fetch` for separately reviewed PandaDoc reads only when their actual scope and data exposure fit the application.
The read-scoped preset does not authorize sending or downloading merely because those routes share a hostname.

## Verification

Four synthetic tests capture all four routes, current v1/v2 distinction, confidential form code/refresh exchange with read scope and compact output projection.
They cover date windows, identity mismatches, provider error status and one-request HTTP429 handling.
No user credentials, document, recipient, signature, remote form or live account call was accessed.
These checks establish local wire contracts, not a private workspace's plan access, successful OAuth consent or legal document completion.
