# SAP S/4HANA OData reporting

The `saps4hanaProvider` package implements a deliberately narrow SAP S/4HANA OData V2 reporting subset: business-partner classification/status and sales-order header totals/status.
Use the shared `sap-s4hana` template and replace both reserved tenant.invalid URLs with the exact HTTPS service URLs from the operator's communication arrangements.
Bind each operation with the matching tenantOrigin, without a path.
Do not use the API Hub sandbox host as a production tenant, an arbitrary wildcard, or a returned metadata URL as authority to send credentials.
The native router's exact origin/service-prefix allowlist controls every destination.
If only one service is authorized, remove the other API host and bind only its applicable operation.

The template uses a sealed Basic username/password pair for a communication user authorized by the tenant administrator.
This is distinct from a SAP login token or an API Hub trial key.
The [SAP Basic authentication setup guide](https://help.sap.com/doc/6ce62b6bdda340ffbeae3f138c3cb71b/SHIP/en-US/Set_Up_Authentication_for_SAP_S4HANA_Cloud_Extensions.pdf) documents communication-user setup.
The [Business Partner integration guide](https://help.sap.com/docs/SAP_S4HANA_CLOUD/f86dc2eb1f8b48c880a7607213104b27/377bfe5702c80f70e10000000a44147b.html) identifies SAP_COM_0008; [Sales Order A2X](https://help.sap.com/docs/SAP_S4HANA_CLOUD/03c04db2a7434731b7fe21dca77440da/00d244581efca007e10000000a441470.html?q=sales+workflow) identifies SAP_COM_0109.
An operator must enable the relevant inbound services and permitted authentication before connecting.
The package does not create communication arrangements or grant SAP roles.
Communication arrangements may permit mutations through native routing even though these named operations are GET-only.
No read-only credential scope is invented; restrict the upstream account and definition audience appropriately.
A separate personal definition can hold a viewer-supplied Basic pair where the tenant authorizes that model; shared communication-user ownership is the provided preset.

| Operation | OData service/entity | Fixed projection |
| --- | --- | --- |
| `sap-s4hana.business-partners.list` | API_BUSINESS_PARTNER / A_BusinessPartner | Partner ID/category/grouping and blocked/archive flags |
| `sap-s4hana.sales-orders.list` | API_SALES_ORDER_SRV / A_SalesOrder | Order/type/org dimensions, net amount/currency, creation/change time and process status |

The [Business Partner field reference](https://help.sap.com/docs/SAP_S4HANA_ON-PREMISE/44e06f22436c43e582db6ccd5250e29b/617d3658e4870846e10000000a441470.html?locale=en-US&state=PRODUCTION&version=2025.001) and [sales header reference](https://help.sap.com/docs/SAP_S4HANA_CLOUD/03c04db2a7434731b7fe21dca77440da/28d644581efca007e10000000a441470.html?q=change+document+type) define selected property meanings.
The shared field subset is documented across the referenced releases; tenant release/customization and its actual `$metadata` remain authoritative.
The package targets OData V2 A2X services, not similarly named SOAP, A2A or OData V4 APIs.
Business-partner names, birth details, emails/addresses, sales customer contacts, navigation expansions and arbitrary custom fields are excluded.
The request uses fixed `$select`, no `$expand`, JSON format and ascending unique entity key order.
Unknown/missing required properties fail validation rather than silently substituting another API version or tenant.

```ts
const page = await service.capability<{
  results:{SalesOrder:string;TotalNetAmount:string;TransactionCurrency:string}[];
  nextSkip:number|null;
}>("sap-s4hana", "sap-s4hana.sales-orders.list", {top:20,skip:0});
render(page.results);
if (page.nextSkip !== null) {
  const next = await service.capability("sap-s4hana", "sap-s4hana.sales-orders.list", {
    top:20,skip:page.nextSkip,
  });
  render(next);
}
```

The named subset uses [SAP Gateway client-driven paging](https://learning.sap.com/courses/building-odata-services-with-sap-gateway/performing-odata-queries): top 1-100 and skip 0-1,000,000.
nextSkip advances by the actual number of returned records whenever the page is nonempty, including a short page, so an additional empty page establishes the scan's current end.
Do not treat a short page as proof of completion or top as a request for every matching entity.
Keep top, tenant/service and ordering unchanged, and reconcile entity keys if records change during extraction.
There is no immutable snapshot or operational delta-queue guarantee.
Provider `__next` links and navigation URLs are omitted and never followed; server-specific skiptoken-only paging remains a native API workflow rather than a fabricated generic cursor contract.
The package deliberately avoids automatic `$inlinecount=allpages`, because [SAP documents sales-order count-query performance failures](https://userapps.support.sap.com/sap/support/knowledge/en/3616518).
If the provider independently supplies `__count`, its string value is retained without claiming it is a scan snapshot.

Net amounts remain Edm.Decimal strings with TransactionCurrency, preserving decimal precision without JavaScript floating-point conversion.
Do not assume a two-decimal currency scale or count every sales-order state as realized revenue.
OData V2 date strings, including `/Date(...) /` encodings without the illustrative space, remain source values; apply a deliberate date/time conversion in the app.
States and category/grouping codes remain SAP codes rather than guessed human labels.
Each invocation makes one GET without retries and decodes at most 8 MiB JSON.
HTTP, permission, missing metadata/property and malformed responses remain errors.

For authorized schema discovery use native GET `/$metadata` on the exact selected service base, for example:

```ts
const response = await service.fetch("sap-s4hana", "/$metadata", {
  headers:{"Tableau-Service-Host":configuredSalesOrderServiceBase},
});
if (!response.ok) throw new Error(`SAP metadata HTTP ${response.status}`);
// The response is service metadata XML; inspect the tenant's actual property types.
```

The host selector value is the operator-configured allowlisted base, not a URL copied from an entity response.
Native routing supports other authorized service fields and documented filters; keep its projections and extraction bounds explicit.
Fixtures verify both exact service/entity requests, Basic pair placement, client paging, decimal strings/statuses, fixed privacy projection, ignored URLs and failure handling.
No SAP credential, authenticated API Hub session, tenant metadata read or business-data request was made.
Tenant-specific schema, role restrictions and live paging behavior remain unverified.

Numeric pagination returns `limitReached: true` and a null continuation when more pages may remain beyond the operation’s accepted page or offset range.
Treat that response as locally truncated and narrow the report rather than declaring a complete traversal.
