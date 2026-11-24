# AWS Cost Explorer account reporting

`costExplorerProvider` from `src/extensions/aws-cost-explorer/operations.ts` exposes `aws-cost-explorer.cost-and-usage`, `aws-cost-explorer.dimensions.list` and `aws-cost-explorer.forecast.get`.
The `aws-cost-explorer` template uses shared static AWS credentials and SigV4 placement with service `ce` and signing region `us-east-1`.
It performs reporting reads only and never enables Cost Explorer, modifies budgets, purchases capacity or changes billing configuration.

## Credentials and fixed account boundary

The official [Cost Explorer endpoint](https://docs.aws.amazon.com/cost-management/latest/userguide/ce-api.html) is `https://ce.us-east-1.amazonaws.com`.
Use that exact allowlisted host and `us-east-1` signing region even when reporting costs for resources in other regions.
There is no viewer-selected region, AWS endpoint, signing service or account-routing header.
The initial package targets the commercial AWS partition only.

Seal an appropriate IAM identity's AWS credentials through the shared SigV4 custody flow, including session token and actual expiry for temporary credentials.
The provider does not load environment credentials, call STS, assume a role, renew a session or handle raw credentials itself.
IAM and the signed identity define which payer/account/view data can be queried.
A management-account identity can see member-account billing data, so its credentials alone are too broad to define a single customer's Data App boundary.
Every installed operation therefore requires operator options `{ "linkedAccountId": "123456789012" }` and applies `LINKED_ACCOUNT EQUALS` for that fixed account on every request.
Caller service, region and usage-type filters are combined only with AND; no caller expression can replace or OR away the account restriction.
The account selection cannot change through page tokens or forecast inputs.
Use one definition per intended account and do not infer the account from the first returned row.
This boundary restricts named operations; native routing retains the full permissions of the IAM principal.

An optional operator `billingViewArn` further binds all requests to an explicitly chosen billing view.
It does not replace the linked-account filter and cannot be supplied by a viewer.
Use only an authorised view; an unhealthy, unavailable or inaccessible view is a reporting failure rather than an empty report.
The [Cost Explorer IAM reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ce.html) documents `ce:GetCostAndUsage`, `ce:GetDimensionValues` and `ce:GetCostForecast`.
Grant only actions needed by installed operations, with appropriate billing-view resource restrictions where supported.
View-based access can also require [billing view data permission](https://docs.aws.amazon.com/service-authorization/latest/reference/list_billing.html), including `billing:GetBillingViewData`, and relevant cross-account view sharing.
IAM permissions do not automatically enable Cost Explorer or make source billing data immediately available.

## Data contracts

All operations require an explicit valid ordered `timePeriod` with inclusive `Start` and exclusive `End` dates.
The named contract bounds a request to 366 days; this is a local reporting bound, not a claim that every provider retention/forecast range is available.
Provider retention, opt-in data granularity, permissions and forecast availability still apply.

`cost-and-usage` supports DAILY or MONTHLY reporting, a required explicit metric selection, and up to two distinct documented DIMENSION grouping keys.
The typed metric list includes the classic amortized/blended/unblended/net cost and usage metrics and current cost analytics metrics BilledCost, ContractedCost, ListCost, PublicEquivalentBilledCost and PublicOnDemandCost.
Grouping uses only the values explicitly documented for this operation; dimension filtering availability does not imply the same key is accepted for grouping.
The package does not request hourly or resource-level enhanced data or arbitrary expression trees.

Native `ResultsByTime`, `GroupDefinitions`, group-key order, `Estimated`, metric `Amount` strings and `Unit` values are preserved.
Amounts are decimal strings, not minor-unit integers or JavaScript floats.
Do not add amounts in different currencies/units or round them during ingestion.
AWS warns that aggregating UsageQuantity across incompatible usage units can be meaningless; constrain usage types or report compatible groups explicitly.
An empty Total map in a grouped response is retained and is not filled with invented zeros.
Billing data is refreshed asynchronously and can be revised; `Estimated` and a selected period are not a freshness guarantee.

`dimensions.list` uses `GetDimensionValues` in COST_AND_USAGE context, the same fixed account/filter, a typed dimension subset, optional search and the native opaque page token.
Returned value identities, optional unit attributes, ReturnSize and TotalSize survive projection; unrelated free-form attributes are omitted.
The verified API only applies MaxResults when SortBy is present, but SortBy forbids NextPageToken and SearchString.
This package therefore exposes neither MaxResults nor SortBy and does not promise a caller-chosen dimension page size.

`forecast.get` uses the five cost forecast metrics explicitly documented by the operation, DAILY or MONTHLY granularity, and prediction confidence from 51 to 99, defaulting to 80.
It preserves Total amount/unit, each period's mean and any prediction bounds as strings.
Provider forecast date/horizon rules and sufficient historical data still apply; unavailable forecasts fail explicitly instead of becoming zero projected spend.
Forecast data is an estimate and not a committed charge or invoice.

## Protocol, paging, charges and verification

The [GetCostAndUsage](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_GetCostAndUsage.html), [GetDimensionValues](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_GetDimensionValues.html), [GetCostForecast](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_GetCostForecast.html) references and [AWS SDK service model](https://github.com/boto/botocore/blob/develop/botocore/data/ce/2017-10-25/service-2.json) establish API version `2017-10-25`, JSON 1.1 and target prefix `AWSInsightsIndexService`.
Every request is POST `/` with fixed content type/target and serialized JSON body for the shared signer to sign unchanged.
The package never supplies or returns Authorization or session tokens.

`NextPageToken` remains an opaque bounded token; send it back with the same input, account/view and definition.
A repeated identical token is an error.
No automatic paging, query replay, hidden retry or background request is performed.
Each JSON response is bounded to 8 MiB.
HTTP429 and modeled HTTP400 LimitExceededException/ThrottlingException become explicit throttling errors; other errors preserve upstream status without arbitrary AWS message text.

Each request costs $0.01 on the primary billing view or $0.01 per source on a custom billing view. [AWS Cost Explorer pricing](https://aws.amazon.com/aws-cost-management/aws-cost-explorer/pricing/)
A read-only operation can therefore incur charges, and continuing a page is another request.
Choose the exact account, dates, metric and grouping before invoking an operation, and cache appropriate completed reporting periods in the Data App.
This implementation and its tests do not make live AWS requests or generate charges.

`node --test test/aws-cost-explorer.test.ts` checks template discovery, exact protocol/target, nonremovable account AND filters, token and dimension constraints, high-precision strings, forecasts, caller boundaries and no-replay throttle/error paths using synthetic responses.
Shared signing/custody/router tests separately establish actual SigV4 and credential handling.
No real billing account, IAM key, cost report or forecast was accessed.
