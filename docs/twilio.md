# Twilio Messaging reporting

The `twilio` package reads projected Message and Media metadata for operational reporting.
It does not send, schedule, edit, redact or delete messages, download media, or configure senders/webhooks.

## Connection

Use `twilio-messaging-basic` with the API key SID as the Basic username and its secret as password.
Choose a least-authority restricted API key where your account and endpoint permissions support it.
Account SID is a separate operation binding, not the API key SID.
The [Messaging API overview](https://www.twilio.com/docs/messaging/api) and [authentication guide](https://www.twilio.com/docs/iam/credentials/api) describe Basic API-key authentication.
Account SID/Auth Token authentication is documented for endpoints/local testing, but the supplied template recommends dedicated API keys and does not acquire or refresh credentials.
No IAM key administration or access-token minting is implemented.

The shipped US1 base is `https://api.twilio.com/2010-04-01`.
Configure options `{ "accountSid": "AC00000000000000000000000000000000", "region": "us1" }`, replacing the example account SID with your intended account or subaccount.
For IE1 SMS data residency, explicitly save only `https://api.dublin.ie1.twilio.com/2010-04-01`, select `ie1`, and use region-specific credentials.
The [regional Messaging guide](https://www.twilio.com/docs/global-infrastructure/messaging-api-with-twilio-regions) establishes the IE1 host, credentials and SMS feature boundary.
The package accepts only those two exact bases; changing an option cannot expand the saved connection's authority.
It does not use deprecated region-only domains, infer other product regions, or add Messaging Services, pricing, Verify or media-download origins to the definition.
IE1 message reads are supported; the named Media helper is deliberately limited to US1 and makes no claim of IE1 media capability.
Account binding constrains named paths and validates returned SIDs; native requests retain the full saved-base and credential authority.

## Named reads

| Operation | Route relative to `/2010-04-01` | Output |
| --- | --- | --- |
| `twilio.messaging.messages.list` | `/Accounts/{accountSid}/Messages.json` | One bounded sent-date page of message metadata. |
| `twilio.messaging.messages.get` | `/Accounts/{accountSid}/Messages/{messageSid}.json` | One message's projected metadata. |
| `twilio.messaging.media.list` | `/Accounts/{accountSid}/Messages/{messageSid}/Media.json` | One page of media type/creation metadata, US1 only. |

The [Message resource reference](https://www.twilio.com/docs/messaging/api/message-resource), [Media resource reference](https://www.twilio.com/docs/messaging/api/media-resource) and [official OpenAPI](https://github.com/twilio/twilio-oai/blob/main/spec/json/twilio_api_v2010.json) establish request/response contracts.
Message output includes SID, account SID, status, direction, nullable creation/sent/update timestamps, optional string segment/media counts, nullable string price/currency, error code and Messaging Service SID.
Timestamps remain Twilio's RFC 2822 strings and nullable fields are not replaced with fabricated values.
Prices retain their signed decimal string representation and currency; they are not converted to floating point or interpreted as an invoice total.
Body text, To/From addresses, free-form error messages, resource URLs and nested payloads are omitted.
Error codes are reporting observations; Twilio warns against relying on their specific mapping as program logic.
Status is retained as a native string so documented channel/status extensions are not silently recoded.

For a sent-date report, call `{ "sentAfter": "2026-01-01", "sentBefore": "2026-01-08", "pageSize": 50 }`.
These date bounds map to native `DateSent>` and `DateSent<` filters in GMT, not creation time or a guaranteed inclusive calendar range.
The helper requires ordered bounds spanning at most 90 days.
Messages without a sent timestamp, including pending/unsent states, may not appear in a sent-date query.
Use an explicit SID read or a carefully specified native query for those investigations.
No native status filter is invented, and no unbounded account history read is provided as a named operation.
To derive delivery reports, page through the intended report window, group retained statuses/segments explicitly, and label incomplete collection if any page fails.
A single page is not an account-wide delivery rate, billing report or Messaging Insights aggregate.

Page size defaults 50 and is bounded 1-1000, matching the documented maximum.
Each list call returns one page with native page/page-size metadata plus nullable `nextPageToken` and `nextPage`.
Continuation extracts only the opaque token and page number after validating the next reference against the exact region, account and resource route.
The helper never requests the returned URI or changes authority from its contents.
Supply `pageToken` with unchanged filters/page size for the next call; Twilio's Page value is client pagination state, not a reliable offset or total count.
No total is inferred and no next page is fetched automatically.
Concurrent state changes can alter results between requests; these pages are not a snapshot.

The Media list returns SID, parent Message SID, account SID, content type and creation/update timestamps.
It exposes neither a binary URL nor media content and validates the parent/account against the request.
Native media retrieval has its own authentication, response content-type and destination requirements; no URL-following or credential forwarding helper is supplied.

## Failures and native coverage

HTTP 429 becomes `twilio-rate-limited` with a valid Retry-After hint; other HTTP failures preserve upstream status through safe errors.
Malformed successful envelopes, wrong account/message identity and out-of-route pagination references fail as `twilio-invalid-response`.
No raw error body, phone number, provider URL or free-form error message is copied into public errors.
The shared reader limits JSON responses to 8 MiB and does not retry.
Twilio's [20429 guide](https://www.twilio.com/docs/api/errors/20429) describes account concurrency limits and backoff; callers should coordinate their requests rather than multiplying workers against one account.
A successful HTTP read establishes neither delivery to a human nor full history availability.
Native requests can access broader documented 2010-04-01 reads within the saved authority, with their own privacy and schema obligations.
Messaging Services (`messaging.twilio.com/v1`) and pricing require separate explicitly defined hosts; they are not silently added here.

## Verification

`test/twilio.test.ts` resolves all three operations through the real package registry and validated template with synthetic responses.
It checks date-filter wire keys, account paths, Basic placement, PII projection, preserved decimal/null values, opaque continuation extraction, untrusted-link/wrong-account rejection, metadata-only media, IE1 destination/gating, invalid inputs and safe single-attempt 403/429/malformed failures.
Run `node --test test/twilio.test.ts` and `npm run typecheck`.
No live tenant, credentials, paid API calls, message sends, media downloads or runtime region entitlements were used.
