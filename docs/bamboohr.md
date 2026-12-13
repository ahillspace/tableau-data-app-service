# BambooHR directory and dataset reporting

The `bamboohr` package and preset provide five read-only directory/reporting workflows against an exact company origin.
Replace the preset host with `https://YOUR_COMPANY.bamboohr.com/api` and bind the same literal `companyDomain` on each operation.
Use a dedicated least-privilege BambooHR account's API key as the sealed HTTP Basic username and `x` as its password.
BambooHR documents API-key Basic authentication and applies the associated user's permissions; a key is not an administrator permission bypass.
This preset does not acquire OAuth tokens or manage API keys.
Never put the key in operation options or a Data App.

| Operation | Endpoint and binding |
| --- | --- |
| `bamboohr.directory.get` | Whole published `GET /v1/employees/directory`; operator `fields`, `maxRows`. |
| `bamboohr.directory.summary` | Same directory read, returning only organizational group counts and published count. |
| `bamboohr.datasets.list` | `GET /v1_2/datasets`; identifiers and labels for setup. |
| `bamboohr.dataset-fields.list` | `GET /v1_2/datasets/{boundDatasetName}/fields`; one metadata page. |
| `bamboohr.dataset-data.list` | Read-only `POST /v2/datasets/{boundDatasetName}/data`; operator-fixed fields/filter/orderBy. |

Directory defaults select only `id`, `jobTitle`, `department`, `division` and `location`.
Names and supervisor require explicit operator selection, while email addresses, phone numbers, gender, photos, social links and arbitrary personnel fields cannot be selected by these directory operations.
Each configured directory field must be unique.
The directory fieldset is authoritative: unavailable configured fields are reported in `unavailableFields`.
Directory summaries group only the selected department/division/location/job-title fields and return no employee rows or identities.
Groups with absent or null values use null, not a fabricated department label.

The directory is not an authoritative roster or global headcount.
Company sharing rules can omit people, inactive/former workers and organizational fields without proving those records do not exist.
Directory defaults follow the upstream current-person behavior; future hires are not explicitly requested.
A disabled/unshared directory can return 403, and an empty directory can return 404; these remain failures rather than zero headcount.
The endpoint is unpaged: a response exceeding the operator's `maxRows` (default 1000, maximum 10000) fails without returning a misleading truncated inventory.

Dataset rows require an explicit operator-selected `datasetName` and 1-50 unique field names obtained from the field catalog.
No dataset personnel values are selected by default.
The operator may bind a fixed OData `filter` and `orderBy` array; callers cannot replace the dataset, fields, sort or filter.
All sort fields must also be selected.
Example binding: `{"companyDomain":"example","datasetName":"employee","fields":["eeid","jobInformationDepartment"],"filter":"status eq 'Active'","orderBy":[{"field":"eeid","direction":"asc"}]}`.
Use `eeid` for the internal employee identity; `employeeNumber` is an editable display identifier.
Dataset field names differ from directory/employee endpoint aliases, so use catalog names rather than guessing.

Dataset input takes only `page` (default 1, maximum 10000) and `pageSize` (default 100, maximum 500).
The adapter sends these in the JSON request body and preserves native `meta` totals with normalized `nextPage`; it does not follow or return navigation URLs.
Rows return only the bound scalar fields, per-row native canonical `restrictedFields`, and explicit `missingFields`; restricted selected values become null.
`partial:true` means some fields were withheld or missing on the returned page.
A blank value without a restriction marker remains a native blank, and a field-permission failure does not become zero or a complete analytic result.
Dataset-level denial remains HTTP 403; invisible/unknown dataset denial may be 404.
Current Dataset v2 data values are limited here to scalar JSON; unsupported nested field values fail rather than leak unprojected structures.
No automatic page traversal or aggregate-completeness claim is made for dataset pages.

Field metadata accepts `page` and `pageSize` 1-1000, returning projected field names/labels/types/entity names with `coverage:"one-page"` and `requestedPage`.
The native endpoint can clamp out-of-range page numbers.
This adapter deliberately does not synthesize unverified metadata pagination totals or an automatic next token; operators must avoid mistaking repeated catalog pages for new fields.
Metadata operations expose field definitions, not employee values.

The shared reader bounds every response to 8 MiB, redacts upstream error bodies and honors safe HTTP 429 `Retry-After` seconds without automatic replay.
HTTP 503 is unavailability, not assumed to prove throttling.
BambooHR may temporarily disable API access after repeated invalid keys; stop and correct credentials rather than retrying authentication failures.
The deprecated `/v1/reports/custom` and `/v1/reports/{id}` endpoints are not used.
No production records or live company endpoints were accessed; tests use synthetic directory/dataset fixtures and cover projections, restrictions, exact routes, pagination and errors.

Sources: [API-key authentication](https://documentation.bamboohr.com/docs/getting-started), [published-directory coverage](https://documentation.bamboohr.com/reference/get-employees-directory), [Dataset v2 schema and restrictions](https://documentation.bamboohr.com/reference/get-data-from-dataset-v2), [dataset discovery](https://documentation.bamboohr.com/reference/list-datasets-v1_2), [field catalog](https://documentation.bamboohr.com/reference/get-fields-from-dataset-v1_2), [migration notes](https://documentation.bamboohr.com/docs/past-changes-to-the-api), and [HTTP errors/rates](https://documentation.bamboohr.com/docs/api-details).

Numeric pagination returns `limitReached: true` and a null continuation when more pages may remain beyond the operation’s accepted page or offset range.
Treat that response as locally truncated and narrow the report rather than declaring a complete traversal.
