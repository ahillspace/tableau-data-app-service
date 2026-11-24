# Synchronous Slack interactive reports

Create a definition from `slack-interactive-reports`, supply its webhook signing secret through the existing secret endpoint, and set its audience.
Replace `form.blockKit.appId` and `teamIds` with the exact Slack app ID and allowed workspace IDs before enabling the Slack Request URL.
Configure that definition's ingest endpoint as both the Interactivity Request URL and the external-menu Options Load URL in the Slack app settings.
Signing-secret custody and the timestamp-checked HMAC verification remain separate from this nonsecret response configuration.

The signed callback handler evaluates the finite `form.blockKit` configuration before event projection.
An app or workspace mismatch returns HTTP 403 without an event.
The match uses the signed payload's exact `api_app_id` and `team.id`, not `user.team_id`, which can represent an Enterprise ID.

## Menu suggestions

The template configures `report_kind` with two fixed choices: `Weekly pipeline` / `weekly_pipeline` and `Customer support` / `customer_support`.
Use that `action_id` on an `external_select` or `multi_external_select` element.
A `block_suggestion` filters configured labels and values with case-insensitive substring matching.
An empty search returns all configured choices, and an unknown action returns `{"options":[]}`.
Every response contains at most 100 plain-text options and is returned synchronously without an event.
Search text, source messages, callback URLs and temporary workflow tokens are never copied into the response.
No network request or business operation occurs while resolving suggestions.

## Modal validation

The example view callback ID is `report_request`.
Its `report_title` block contains a `plain_text_input` action named `title`, with length 1-100.
Its `report_category` block contains a single-choice action named `category`, accepting only `weekly_pipeline` or `customer_support`.
Set the modal's block/action/callback IDs to those exact configured identifiers.

An invalid `view_submission` returns `{"response_action":"errors","errors":{"report_title":"Enter a report title between 1 and 100 characters."}}` for the affected blocks and emits no event.
The submitted value is never interpolated into an error.
Missing fields, null values, unsupported element types, and values outside the configured choice list fail validation.
Text lengths count Unicode code points without trimming or normalization.
Single-choice validation supports `static_select`, `external_select`, `radio_buttons` and `overflow` state with `selected_option.value`; multi-choice validation is outside this contract.
A valid configured submission receives the existing empty acknowledgement and emits only the template's projected identifiers.
An unconfigured modal callback returns HTTP 400 so that it is not silently acknowledged as valid.
Other authorized interaction types continue through the existing projection and acknowledgement path.

Configuration is strict and finite: up to 100 unique workspace IDs, 100 menus, 100 options per menu, 100 views and 100 fields per view.
Menu action IDs and view callback IDs must be unique, and a view has one configured field per unique block ID.
Option/choice values must be unique within their list.
Identifiers are bounded to 255 characters, option labels to 75, option values and fixed errors to 150, and text bounds to 0-3000 with a positive maximum.
There are no regular expressions, executable validators, dynamic labels, remote data sources, arbitrary response bodies or automatic Web API calls.

Slack requires interactive acknowledgements within three seconds.
The bounded in-process rules avoid network dependencies in that response path; service deployment latency must still satisfy Slack's deadline.
The template projects interaction/user/workspace/app/channel/action/view/message identifiers and excludes `view.state`, action values, search text, private metadata, `trigger_id`, `response_url` and workflow tokens.
Do not add sensitive fields to the event projection: every authorized viewer of a shared definition may receive its events.
This flow validates a report request but does not execute a report, open a modal, push/update a view or grant workspace permissions.

Sources: [external-menu payload and 100-option limit](https://docs.slack.dev/reference/interaction-payloads/block_suggestion-payload/), [modal validation and response actions](https://docs.slack.dev/surfaces/modals/), and [Slack interaction handling](https://docs.slack.dev/interactivity/handling-user-interaction/).
