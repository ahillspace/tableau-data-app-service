# Qualtrics fixed-survey reporting

`qualtricsProvider` reads one operator-approved survey and selected known response IDs, using a sealed preissued `X-API-TOKEN` credential.
Replace the `qualtrics` template's reserved `.invalid` endpoint with the exact Qualtrics data-center API base supplied by your organization, such as the structural form `https://DATACENTER.qualtrics.com/API/v3`.
Set binding `apiBase` to that same exact saved value, plus `{surveyId, questionIds, responseIds}`.
Each list fixes 1-50 unique question or response IDs approved for this app audience; response IDs are not discovered automatically or accepted outside that allowlist.
The native exact-host/base allowlist prevents moving the credential to another tenant/data center through a binding option.
Do not put the API token in URLs, options, response IDs or Data App source.
The preset does not invent an OAuth installation or token renewal flow.
Shared ownership deliberately shares the token owner's survey access with authorized viewers; use personal ownership when separate connections are required.
Qualtrics licensing, API entitlement and survey permissions remain authoritative.

| Operation | Result |
| --- | --- |
| `qualtrics.survey.get` | Survey identity/activity, selected question/choice definitions, and the source's distinct response counts |
| `qualtrics.response.get` | One known response, after MC-question preflight, projected to numeric coded answers inside an explicit response-end window |

```ts
const survey = await service.capability("qualtrics", "qualtrics.survey.get", {});
const response = await service.capability("qualtrics", "qualtrics.response.get", {
  responseId: operatorReviewedResponseId,
  endDateFrom: "2025-01-01T00:00:00Z", endDateTo: "2025-01-31T23:59:59Z",
});
```

The [Get Survey documentation](https://developer-docs.qualtrics.com/docs/public-api/surveys/get-survey/) states that listing a shared survey does not necessarily grant definition access: Get Survey requires the user's `copySurveys` or `editSurveys` permission.
Those are upstream permission prerequisites for this read endpoint, not authorization for this package to modify a survey.
The [survey management guide](https://developer-docs.qualtrics.com/docs/public-api/guides/common-tasks/managing-surveys/) defines the returned question type/choice/recode metadata and responseCounts shape.
Only configured question definitions are returned, including their source text/HTML and choice labels; treat that design content as untrusted display text and review it for confidential wording.
Do not render question HTML unsanitized.
Owner identifiers, embedded-data definitions, flow logic and unrelated question definitions are excluded from the named projection.
Missing selected question IDs are explicit rather than silently replaced.

The [response-count definitions](https://developer-docs.qualtrics.com/docs/public-api/guides/common-tasks/survey-response-counts/) distinguish `auditable`, `generated` and `deleted`.
Auditable is a cumulative license-counted history that does not fall when responses are deleted.
Generated counts currently accessible non-auditable responses and can fall after deletion.
Deleted is a rolling count of deletions within 30 days, not all-time deletions.
Preserve these categories instead of summing them into an invented active-response count or completion denominator.
These survey-level counts are not filtered by the single-response operation's local date interval.
No response counts are synthesized when the source omits them.

The [single-response API](https://developer-docs.qualtrics.com/docs/public-api/singleResponses/get-response/) supports a 202 not-yet-available response.
The operation first fetches the survey design, verifies that each selected question is MC, then makes one GET for the allowlisted response.
A 202 returns `availability:"pending"` and no answer data, without automatic polling or replay.
A 200 must match the requested response ID and successful Qualtrics envelope before any projection is returned.
The [response schema](https://developer-docs.qualtrics.com/docs/public-api/singleResponses/schemas/retrieve-response-response/) places question values alongside respondent metadata, so the named operation explicitly selects exact QID keys only.
It returns numeric/numeric-string codes or bounded arrays of those codes; it does not return labels, `_TEXT` values, free text, uploads, recipient names/email, IP, coordinates or arbitrary embedded data.
Unsupported question types or a nonnumeric coded-answer value fail rather than widening the projection.
Codes are source values, not automatically equated with choice IDs or labels: inspect the selected design's recodes when constructing a report.
Loop-and-merge, matrix, text-entry and suffix-expanded response formats are outside this subset.
A missing/null selected value is listed as unanswered rather than manufactured as zero.

Response endDateFrom/endDateTo are explicit timezone-bearing bounds at most 366 days apart.
They are applied locally, inclusively, to the retrieved response's documented `values.endDate`; the request is not a date-filtered bulk search.
`included:false` means that known response lies outside the selected interval, and no coded answers are returned.
`finished` and endDate retain the source completion context.
The response ID is a pseudonymous operational identifier, not proof of anonymity; even closed-choice answers can be sensitive, so restrict audience and avoid publishing individual survey results broadly.
No automatic population-level percentages or statistical summaries are inferred from this selected-ID operation.

This package deliberately does not start, poll or download export jobs.
There is no assumed ZIP decoder, no status-as-data shortcut and no automatic export replay.
Use a separately reviewed export workflow for bulk files; it must preserve job/file identity, handle content format explicitly and apply independent respondent-data controls.
Each metadata invocation makes one GET, each response invocation at most two GETs, with no retry and an 8 MiB decoded-response bound.
HTTP errors, wrong identities, malformed data and throttling fail explicitly; a missing response is not returned as a successful zero response.
Native `service.fetch("qualtrics", "/surveys/" + operatorSurveyId)` uses the same saved authority but does not apply the named projection/ID allowlists.

Official documentation and six combined survey-provider fixture tests were used; the Qualtrics tests cover the template, counts, identity/MC checks, numeric projection, local dates, pending and HTTP/error boundaries.
No real tenant token, respondent record, export job, survey write or external action was used.
