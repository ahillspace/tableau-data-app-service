# Microsoft Planner reporting

The independent `microsoft-planner` package reads one operator-selected basic Planner plan using Microsoft Graph v1.0.
The `microsoft-planner` preset permits only `https://graph.microsoft.com/v1.0/planner` and tenant-specific Microsoft identity authorization/token endpoints.
Replace `YOUR_TENANT_ID` and the client ID, seal the client secret, and bind every operation to an exact case-sensitive `planId`.
The delegated preset requests only `Tasks.Read` plus `offline_access` and uses authorization code with PKCE S256 and shared refresh-token custody.
The signed-in work/school identity must be authorized for that plan's container; a binding does not grant group membership or a Planner license.
Personal Microsoft accounts are unsupported.

| Operation | Route and result |
| --- | --- |
| `microsoft-planner.plan.get` | `GET /plans/{boundPlanId}`; title, container identity/type, creation date and etag. |
| `microsoft-planner.tasks.list` | `GET /plans/{boundPlanId}/tasks`; projected task identity/title/progress/dates/counts/version. |
| `microsoft-planner.buckets.list` | `GET /plans/{boundPlanId}/buckets`; bucket identity/name/native order hint/version. |
| `microsoft-planner.progress.get` | Same task list, summarized into not-started/in-progress/completed counts with explicit coverage. |

Reads also accept an explicitly configured application identity with `Tasks.Read.All` and appropriate administrator consent.
There is no automatic application-permission setup, grant, group change or scope escalation, and no app-only preset is installed by default.
The current Graph API exposes basic plans only: Premium plans/tasks are outside this package.
National-cloud routes are not substituted into this commercial Graph preset.
Plans are authorized through their containers; deprecated plan `owner` is omitted rather than assumed to be a reliable group ID for every container type.

Task output includes `percentComplete` as the native integer 0-100, optional priority, bucket, dates, description/checklist/reference counts and etag.
Zero percent is not started, 100 is completed, and intermediate values are in progress.
Counts are observations of the returned task collection, not estimated hours, capacity or a guarantee that business work is finished.
Task descriptions/details, assignee/completer identities, email addresses, checklist text, attachment/reference URLs and conversation links are omitted.
Task titles remain work content, so align the definition audience with the connected identity and selected plan.
Etag/order hints are preserved as opaque metadata; this package makes no updates or If-Match requests.

Lists preserve native order without claiming that response order equals bucket display order.
There are no invented `$top`, filter, sort or expansion parameters on the initial Planner endpoints.
Each response is bounded to 5000 projected records and 8 MiB JSON; exceeding the bound fails without truncation.
If Graph supplies a next link, it is validated against the same commercial v1.0 plan/resource and returned as `next`; pass it as input `cursor` to continue.
Arbitrary hosts, changed plan/resource paths, extra query controls and repeated cursors are rejected.
The service does not collect all pages automatically.

Progress reports return `observedTasks`, `notStarted`, `inProgress`, `completed`, `next` and `coverage`.
`coverage:"complete-plan"` is returned only for an initial page without any continuation.
A first page with more data or any caller-selected continuation page is explicitly `one-page`, including a final continuation page with no further link.
Do not label page-local counts as a plan total or sum pages across independently changing snapshots without a reconciliation strategy.
An empty complete collection is a valid zero; HTTP 403/404 remains a permission/missing-plan failure rather than a zero-work report.
Safe HTTP 429 Retry-After seconds propagate without automatic retry.

No task creation/assignment, plan/bucket changes, completion writes, personal To Do APIs or Teams delivery is included.
The separate Teams provider can send an explicitly approved plain-text summary through its own delegated send binding.
Tests use synthetic plan/task/bucket data and cover strict bindings, projection, progress coverage, pagination and errors.
No live plan or tenant was accessed.

Sources: [Planner API limitations and containers](https://learn.microsoft.com/en-us/graph/api/resources/planner-overview?view=graph-rest-1.0), [plan permissions](https://learn.microsoft.com/en-us/graph/api/plannerplan-get?view=graph-rest-1.0), [task list permissions](https://learn.microsoft.com/en-us/graph/api/plannerplan-list-tasks?view=graph-rest-1.0), [bucket list](https://learn.microsoft.com/en-us/graph/api/plannerplan-list-buckets?view=graph-rest-1.0), [task progress fields](https://learn.microsoft.com/en-us/graph/api/resources/plannertask?view=graph-rest-1.0), and [plan container identity](https://learn.microsoft.com/en-us/graph/api/resources/plannerplan?view=graph-rest-1.0).
