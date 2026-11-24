# DocuSign eSignature workflow reporting

The `docusign` package provides four reads for OAuth account discovery, envelope status pages, status/timestamps and a compact audit timeline.
It does not create/send envelopes, open signing sessions, collect signatures, download documents/certificates or register Connect receivers.
Each invocation makes one upstream GET with no automatic retry, polling loop or hidden account discovery.

## OAuth environments and scope

Choose `docusign-demo` for the developer environment or `docusign-production` for live production.
Authorization and token endpoints use `account-d.docusign.com` for demo and `account.docusign.com` for production.
Set the integration key as client ID, register the service's exact callback and seal the client secret through normal definition-secret setup.
The preset implements documented confidential authorization-code grant with HTTP Basic client authentication, form token exchange and state protection through the existing service protocol.
It does not claim PKCE for this confidential preset; DocuSign's optional PKCE workflow requires separate app configuration.
The least eSignature API scope is `signature`; no impersonation/JWT grant is requested.
See [confidential grant](https://developers.docusign.com/platform/auth/confidential-authcode-get-token) and [SDK scope/base URI guidance](https://developers.docusign.com/docs/esign-rest-api/sdks/node/auth).

Expiry and replacement refresh-token fields use the normal service mapping.
The preset does not request optional `extended` scope, so DocuSign's documented original refresh-grant lifetime/security policy can require reconnecting even when an individual refresh succeeded earlier.
Revoked/expired grants require reconnecting; there is no automatic 401 replay or change of identity.
Production integrations need their actual DocuSign production authorization/go-live configuration; a demo login is not production authority.
The preset defaults to personal ownership.
A deliberately shared definition uses one connected DocuSign user for the app audience, not each viewer's identity.
`signature` is a product API scope, not a read-only credential permission; the installed named operations are read-only and upstream account/user permissions still apply.

## Account-owned API base

During setup, attach `docusign.accounts.list` with `options.environment` matching the OAuth template and call it once.
It reads `/oauth/userinfo`, returning only account IDs/names/default flags and `base_uri`, not the user's email/profile.
The [userinfo guide](https://developers.docusign.com/platform/auth/reference/user-info) says to cache this discovery rather than call it before every operation.
Select the intended account and have the operator verify its returned base URI against Apps and Keys.
Replace the reserved data API base with:

```text
https://VERIFIED_SERVER.docusign.net/restapi/v2.1/accounts/VERIFIED_ACCOUNT_UUID
```

Set matching `options.apiOrigin` and `options.accountId` on every envelope binding.
For demo, the API origin is normally `https://demo.docusign.net`; production server selection comes from account discovery, not a guessed region.
The [request-format guide](https://developers.docusign.com/docs/esign-rest-api/esign101/rules-and-limits/requests) documents this account-owned base construction.
The provider never follows a returned base URI, automatically changes definitions or sends credentials to arbitrary discovery URLs.
Its origin syntax is restricted to HTTPS DocuSign `.net` servers, and the native router enforces the exact configured account API base.
A binding cannot authorize another host or account path simply by changing its options.
A newly connected user's actual token must still be authorized for that fixed account; the package does not infer an account-membership grant from old setup data.

## Four reads and paging

| Operation | Request |
| --- | --- |
| `docusign.accounts.list` | GET authentication service `/oauth/userinfo`. |
| `docusign.envelopes.list` | GET fixed account `/envelopes`, explicit status-change window. |
| `docusign.envelopes.get` | GET `/envelopes/{envelopeId}`. |
| `docusign.envelopes.audit` | GET `/envelopes/{envelopeId}/audit_events`. |

Envelope output keeps the confirmed GUID, upstream status and available lifecycle timestamps.
It excludes subject/body, sender/recipient identities, tabs, custom fields and raw document/attachment URLs.
The list requires an explicit positive time window at most 31 days and count 1-100, default 50.
Optional status filters use documented current status values; returned future statuses remain visible rather than being coerced into completed.
The [status-change how-to](https://developers.docusign.com/docs/esign-rest-api/how-to/list-envelope-status-changes) explains the required query boundary.

```ts
const page = await service.capability<{
  envelopes: { envelopeId: string; status: string }[];
  nextStartPosition: number | null;
}>("docusign", "docusign.envelopes.list", {
  from: "2026-11-01T00:00:00Z", to: "2026-11-24T00:00:00Z", count: 50,
});
if (page.envelopes[0]) {
  const detail = await service.capability("docusign", "docusign.envelopes.get", {
    envelopeId: page.envelopes[0].envelopeId,
  });
  renderEnvelopeStatus(detail);
}
```

The list retains provider string start/end/total-set positions and derives `nextStartPosition` from the returned end position only when the provider indicates another page.
Repeat the same query/window/count with that numeric `startPosition`; it never follows the provider's `nextUri` URL.
The search can change as envelopes change, so pages are not a transactional snapshot.
A `sent`/`delivered` state is not completion or legal proof of signature.
Audit output keeps only `Action` and `logTime` name/value pairs, omitting actor, email, IP and arbitrary event text.
Some records can project to empty field lists when the provider uses other names; this compact projection is not the complete legal audit trail or certificate of completion.
Native `service.fetch` can support separately reviewed eSignature reads on the same exact base, with appropriate treatment of document/signer data.
HTTP failures, 429, malformed/oversized JSON and mismatched envelope IDs fail with normalized errors and no retry or send action.

## Verification

Four synthetic tests capture all four request contracts, separate auth/data bases, confidential Basic token exchange, account/ID boundaries and compact timeline projection.
They cover time bounds, mismatched envelopes and one-request HTTP429 handling.
No user credentials, private envelope, signature, document bytes or live DocuSign operation was accessed.
The tests establish local wire behavior, not production go-live approval, account membership, token consent or legal completion evidence.
