# Greenhouse Harvest v3 recruiting reporting

The `greenhouse` provider and preset use the current Harvest v3 API for customer-owned recruiting dashboards.
All six named operations are read-only GETs against the fixed `https://harvest.greenhouse.io/v3` base.
They report hiring-plan metadata, headcount slots and application lifecycle without exposing candidate contact details, resumes or evaluation answers.

## Setup and authorization

For a customer-built integration in one Greenhouse account, create Harvest v3 OAuth credentials in API Credential Management and assign only the list scopes/endpoints needed by the installed operations.
Set the preset's client ID and seal the client secret through TDAS credential custody.
The preset uses standard OAuth client credentials: HTTP Basic `client_id:client_secret` to `POST https://auth.greenhouse.io/token`, with form `grant_type=client_credentials`.
It validates the Bearer token response and uses `expires_in` for normal shared token custody and reacquisition.
No caller can select a subject, token endpoint, account, credential or host.
The default Greenhouse integration service user is associated with the credentials; the package does not impersonate another user using `sub`.
Greenhouse documents Site Admin authorization for list endpoints, and endpoint/scope grants and optional IP restrictions still apply.
An approved read credential is required; the package does not create credentials or elevate user permissions.

The preset's `scopes` array is empty deliberately: operators assign the exact required read grants in Greenhouse, and this package does not infer or request broad/write scopes.
Required list families are Jobs, Openings, Applications, Job Interview Stages, Departments and Offices, only as installed.
Do not grant Candidates, Offers, Attachments, Notes, Scorecards or write permissions for these operations.
Rotating a Greenhouse client secret invalidates the previous secret immediately, so update the sealed TDAS credential as part of the authorized rotation procedure.
Partner multi-customer integrations use Greenhouse's separate authorization-code/consent flow and are not represented by this customer-owned client-credentials preset.

New integrations must use v3.
Current Greenhouse migration guidance says v1/v2 keys are being retired with organization-specific cutoff dates; older pages mention August 31, 2026, so consult the organization's current notice rather than assuming legacy keys remain usable.
This package does not exchange a legacy key, call v1/v2 endpoints or fall back to their authentication.

| Operation | Native list route | Projection |
| --- | --- | --- |
| `greenhouse.jobs.list` | `/jobs` | Job IDs, title, status, requisition/department IDs, lifecycle, confidentiality/template flags. |
| `greenhouse.openings.list` | `/openings` | Headcount-slot and job IDs, open flag, dates, target start, application/close-reason IDs. |
| `greenhouse.applications.list` | `/applications` | Application/job IDs, lifecycle status, stage name, decision/prospect flags and dates. |
| `greenhouse.job-interview-stages.list` | `/job_interview_stages` | Job-specific plan ID/name/order/active state and configured dwell-time threshold. |
| `greenhouse.departments.list` | `/departments` | Department identity and parent/external mappings. |
| `greenhouse.offices.list` | `/offices` | Office identity and parent/external mappings; no physical address or contact user. |

The first four bindings require 1-50 unique operator-selected `jobIds`, for example `{"jobIds":[10,20]}`.
The first request sends these as `ids` for jobs and `job_ids` for child resources, plus fixed selected fields.
Every returned page is checked against the binding, including cursor pages; out-of-scope rows fail the entire page.
Department and office bindings use empty options and report organization metadata visible to the credential.
A shared definition must represent the intended Greenhouse account and audience; a viewer does not choose another customer account.
Applications omit candidate IDs, names, emails, free-text answers, location addresses, referral notes and all custom fields.
Jobs/openings omit HTML notes, compensation/custom fields, attachments and document links.
Even projected application IDs are recruiting data and should only be shared with the authorized dashboard audience.

## Pagination and interpretation

First-page input is `{"perPage":100}`, with a local/upstream maximum of 500.
The result contains projected `data` and `nextCursor`, null when no next link exists.
To continue, send `{"cursor":"RETURNED_OPAQUE_TOKEN"}` alone.
Harvest v3 rejects combining a cursor with `per_page`, fields or filters; the adapter therefore sends only the encoded cursor on subsequent requests.
It validates each next Link URL against the exact resource/origin and accepts only one cursor parameter, never follows arbitrary URLs, and rejects repeated cursors.
The operator job binding still applies to the returned rows.
There is no auto-pagination, total-count/headcount claim, page-number fallback or business replay.
An empty page with a next cursor is not the end.
Harvest orders cursor pages by descending primary ID, not an assumed activity timestamp.

Application `stage_name` is useful for current-stage dashboards, but application-stage IDs and job interview stage definition IDs are different identities.
The current application status is `in_process`; the deprecated `active` query alias is not used.
Application `updated_at` and `last_activity_at` can reflect candidate activity across multiple applications, so they do not independently prove a transition on this application.
An opening is a headcount slot, not a count of applications; open/closed slots, hired applications and job status should not be summed as interchangeable measures.
Missing optional counts/dates are preserved rather than normalized into a false zero or current timestamp.

The shared reader caps JSON at 8 MiB, preserves upstream HTTP status and safe 429 `Retry-After` seconds, and removes raw provider error text.
403 remains permission denial; 422 remains invalid input/cursor, and neither triggers reauthentication or automatic retry.
Rate limits are credential/account dependent; monitor the provider's documented limits when scheduling dashboard refreshes and avoid unbounded polling.
Tests use synthetic metadata with sensitive extra fields, validate every route/projection, malicious/repeated cursor rejection, per-page job scope, rate/permission failures and the actual shared Basic/form token exchange contract.
No live recruiting records, account credentials or mutations were used.

Sources: [Harvest v3 authentication](https://harvestdocs.greenhouse.io/docs/authentication), [pagination](https://harvestdocs.greenhouse.io/docs/pagination), [rate limits](https://harvestdocs.greenhouse.io/docs/api-rate-limiting), [current migration guidance](https://support.greenhouse.io/hc/en-us/articles/360029266032-Harvest-API-overview), [jobs](https://harvestdocs.greenhouse.io/reference/get_v3-jobs), [openings](https://harvestdocs.greenhouse.io/reference/get_v3-openings), [applications](https://harvestdocs.greenhouse.io/reference/get_v3-applications), [interview stages](https://harvestdocs.greenhouse.io/reference/get_v3-job-interview-stages), [departments](https://harvestdocs.greenhouse.io/reference/get_v3-departments), and [offices](https://harvestdocs.greenhouse.io/reference/get_v3-offices).
