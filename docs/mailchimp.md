# Mailchimp Marketing reporting

The `mailchimp` package provides six reads for audience metadata, campaign status and aggregate campaign reports.
It does not send, schedule, pause or cancel campaigns, import subscribers, edit audiences or expose member-level activity.
Each invocation makes one upstream GET with no automatic retry or hidden fanout.

## Own-account API key and data center

Use this preset for an operator's own Mailchimp account API key.
Seal a Basic credential with a harmless nonempty username such as `reporting` and the API key as password.
The key never belongs in a template, binding option, URL or application source.
The current [authentication guide](https://mailchimp.com/developer/marketing/api-concepts/authentication) accepts either Basic token-as-password or Bearer and distinguishes own-account keys from third-party OAuth integrations.
This preset implements Basic API-key authentication; it does not ask viewers for passwords or simulate Mailchimp OAuth consent.
For a distributed integration installed into other people's accounts, follow Mailchimp's registered OAuth flow rather than collecting their API keys.

Replace `https://mailchimp.invalid/3.0` with the exact verified data-center API base, for example `https://us19.api.mailchimp.com/3.0` for that actual data center.
Set matching `options.dataCenter: "us19"` on every binding.
This regional URL pattern is also used by the [official Marketing Node client](https://github.com/mailchimp/mailchimp-marketing-node/blob/master/src/ApiClient.js).
Current documentation examples additionally show the global `https://api.mailchimp.com/3.0` base; this package deliberately uses the explicitly configured regional route requested by the operator.
It never follows a redirect, derives routing from an exposed key, trusts a returned API URL or silently falls back to another data center.
The native router enforces the definition's exact API host/base even if a binding contains another syntactically valid data-center label.
The template's reserved placeholder prevents sending a real credential before endpoint setup is complete.

The preset defaults to personal ownership.
Shared ownership deliberately uses one authorized user's account authority for its configured audience, not each viewer's Mailchimp identity.
API-key permissions follow the owning user's role and can change or be revoked when that user is removed.
An empty OAuth scopes array does not make the upstream key read-only; only the named operations are read-only.
Use the least appropriate upstream role for the reporting requirements and protect the app audience.
Static keys do not refresh; rotate/revoke and replace them through normal credential setup.

## Six operations

| Operation | Request |
| --- | --- |
| `mailchimp.audiences.list` | GET `/lists`, one count/offset page. |
| `mailchimp.audiences.get` | GET `/lists/{audienceId}`. |
| `mailchimp.campaigns.list` | GET `/campaigns`, optional audience/status filters. |
| `mailchimp.campaigns.get` | GET `/campaigns/{campaignId}`. |
| `mailchimp.reports.list` | GET `/reports`, one aggregate report page. |
| `mailchimp.reports.get` | GET `/reports/{campaignId}`. |

The package uses the established v3 Marketing lists resources, not beta Audiences resources or the separate Transactional API.
Audience output contains identity/name, creation time and selected aggregate member/campaign/open/click statistics.
Campaign output retains the actual provider status, type, times, sent count, compact audience identity/count and title/subject.
Report output retains delivery, bounce, abuse/unsubscribe, open and click aggregates.
It omits subscriber email/contact data, sender/reply addresses, share/archive URLs, message HTML and arbitrary linked resources.
See [audience detail](https://mailchimp.com/developer/marketing/api/lists/get), [campaign list](https://mailchimp.com/developer/marketing/api/campaigns/list) and [report detail](https://mailchimp.com/developer/marketing/api/reports/get).
Upstream `fields` projections reduce the requested data and local schemas discard unexpected properties after bounded decoding.

## Report recipe and pagination

Attach the operations to a definition such as `mailchimp` with the intended fixed data center.
Call the existing Service SDK:

```ts
const campaigns = await service.capability<{
  campaigns: { id: string; status: string }[]; total_items: number;
}>("mailchimp", "mailchimp.campaigns.list", {
  status: "sent", count: 50, offset: 0,
});
if (campaigns.campaigns[0]) {
  const report = await service.capability("mailchimp", "mailchimp.reports.get", {
    campaignId: campaigns.campaigns[0].id,
  });
  renderCampaignReport(report);
}
```

List `count` is locally bounded to 1-100, default 50; `offset` starts at zero.
Advance by the requested count while keeping filters fixed, stopping on a short/empty page or when the offset reaches `total_items`.
No returned URL is followed and no opaque cursor is fabricated for this offset API.
Concurrent campaign/audience edits can affect an inventory; pages are not one transaction.
Campaign `save`, `paused`, `schedule`, `sending` and `sent` states remain provider states, not proof that every recipient received a message.
Reporting availability can lag, and an unsent campaign may not have a report.
Opens/clicks are the provider's measured aggregates and can reflect privacy protections or automated traffic; they are not proof of individual engagement.
Named reads never infer permission to send or change delivery state.

Use native `service.fetch` for other explicitly reviewed Marketing reads on the same configured base.
Raw native responses may include fields intentionally excluded here and require their own privacy/permission handling.
HTTP errors, 429, malformed/oversized JSON and mismatched detail IDs fail with normalized errors, with no hidden retry, send action or data-center fallback.

## Verification

Four synthetic tests capture all six regional wire routes, sealed Basic placement, field projections, count/offset filters, status retention and detail identity checks.
They cover malformed responses and one-request HTTP429 behavior.
No API key, tenant audience, campaign report or message send was accessed.
The tests establish local request/response contracts, not a deployed account's role permissions, reporting delay or OAuth installation.
