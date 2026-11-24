# SurveyMonkey fixed-survey response summaries

`surveymonkeyProvider` reads one fixed survey on the exact US management API base `https://api.surveymonkey.com/v3`.
Use the `surveymonkey` template with a sealed preissued Bearer access token and binding options `{surveyId, questionIds, minimumCellCount?}`.
The selected 1-50 unique question IDs fix the reporting projection, and minimumCellCount defaults to five.
Do not put the token in Data App source, options, IDs or a query string.
The preset does not initiate OAuth or renew a token; obtain it through the developer app's approved authorization process and replace/revoke it according to that account's policy.
Shared ownership deliberately shares that account's survey authority/quota with authorized viewers; use personal connections when appropriate.
Regional/non-US SurveyMonkey hosts require a separately reviewed matching preset rather than silently forwarding a token.

The [official API documentation](https://api.surveymonkey.com/v3/docs) defines `surveys_read` for survey metadata and `responses_read_detail` for answer-detail access.
Use only those read privileges needed by the selected operations, subject to survey sharing and account/app entitlement.
Basic accounts currently have a 25-response-per-survey detail allowance; paid account entitlement can remove that response cap.
An HTTP 402 plan/access error is returned as a failure, never an instruction to purchase or an empty dataset.
Draft/private app quotas also depend on the developer account; the published baseline documents 120 requests/minute and a starting 500/day allowance.
Check the app's actual current limits, avoid unnecessary polling and remember that each summary invocation makes two calls.

| Operation | Behavior |
| --- | --- |
| `surveymonkey.survey.get` | Survey title/source response count and selected question/choice definitions |
| `surveymonkey.responses.summarize-page` | Design preflight, one date/status-filtered bulk response page, then selected closed-choice counts for that page only |

```ts
const schema = await service.capability("surveymonkey", "surveymonkey.survey.get", {});
const summary = await service.capability("surveymonkey", "surveymonkey.responses.summarize-page", {
  createdAfter: "2025-01-01T00:00:00", createdBefore: "2025-01-31T23:59:59",
  page: 1, perPage: 25, status: "completed",
});
```

SurveyMonkey documents these API date strings as UTC, with no offset on the selected filter representation.
The operation requires valid second-resolution UTC strings and at most 366 days between created bounds, sending `start_created_at` and `end_created_at` unchanged.
Those filters use the vendor's started-after/started-before semantics; do not assume inclusive SQL-style boundaries when partitioning intervals.
Supported statuses are completed, partial, overquota and disqualified; a supplied response status that contradicts the filter fails validation.
The metadata `responseCount` is a source survey-wide count, not necessarily the current date/status-filtered denominator.
The bulk result's `totalMatchingResponses`, when present, is the vendor's filtered total and is not a count of people answering each selected question.

Only selected `single_choice` or `multiple_choice` questions can be summarized.
The operation preflights `/surveys/{id}/details`, then requests one `/surveys/{id}/responses/bulk` page with `simple=false`.
The upstream response can contain sensitive respondent details, but the named output contains no response IDs, email, IP, recipients, custom variables, edit/analyze links, contact data, file URLs or answer text.
It returns only configured question IDs, known choice IDs and aggregate counts.
Choices are counted at most once per response even if duplicated in its answer array.
`responsesWithChoice` counts page responses with at least one selected known choice, and multiple-choice totals can exceed that count.
Text/Other answers without a choice ID are excluded, with `omittedAnswerCount` indicating excluded answer records rather than pretending they were ordinary zero/blank responses.
Unknown choice IDs or duplicate question/response identities fail instead of being silently merged into a misleading category.
Question and choice labels come from survey metadata, not free-text respondent answers; treat their HTML as untrusted display content.
Matrix, ranking, demographic, open-ended, file-upload and other family-specific response shapes need a separate reviewed mapping.

Positive choice/response/omitted counts below minimumCellCount become null; zero remains zero.
The threshold is an operator-controlled 1-100 binding option, with five as the default.
A null count means suppressed, not zero or unavailable API data.
This is a basic small-cell control, not an anonymity proof: totals, overlapping filters/pages, differencing or complementary counts can reveal suppressed information.
Review audience, sampling, filter access and complementary suppression before publishing sensitive results.
Do not reduce the threshold merely to reconstruct another person's answers.

The output always declares `scope:"returned-page-only"`.
These are not the vendor's full-survey rollups, population percentages or a statistically representative sample.
Page is 1-1,000 and perPage is 1-100; the vendor page metadata must match the request.
A next link is used only as an indicator for proposing the next numeric page; its URL is never followed or returned.
Keep binding, dates, status and perPage fixed while changing page, and stop when nextPage is null unless pageLimitReached explicitly reports the local ceiling.
Numbered pages are not snapshots; concurrent edits may shift records, and this aggregate-only output intentionally does not expose respondent IDs for client deduplication.
For durable population-level reporting, use a separately governed extraction/aggregation process that can reconcile IDs privately; do not sum arbitrary overlapping page outputs as if they were independent cohorts.

One metadata GET or two summary GETs are made per invocation, without automatic retries/paging and with an 8 MiB decoded bound per response.
HTTP errors/429, malformed data, wrong survey/page/status and unsupported question families fail explicitly.
Native `service.fetch("surveymonkey", "/surveys/" + operatorSurveyId + "/details")` remains under the saved API authority, but does not apply named question/suppression/privacy controls.
No surveys, collectors, contacts or responses are created, changed or sent by these operations.
Three fixture tests verify template/discovery, date/filter transport, mixed documented numeric/string answer IDs, unique page counts, free-text omission, suppression and identity/error/boundary failures.
No real account token, private response, paid API request, export or survey write was used.
