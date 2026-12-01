# Oracle Fusion Cloud Financials reporting

The `oraclefusionProvider` package reads a fixed Oracle Financials ADF REST subset: Payables invoices and Receivables invoices.
Use the `oracle-fusion` template and replace the reserved `https://tenant.invalid/fscmRestApi/resources/11.13.18.05` with the operator's exact tenant API base.
Use that identical base as binding apiBase.
No provider-returned URL, arbitrary host wildcard, regional identity URL or tenant name supplied by a Data App is used to select a credential destination.
The native router's exact origin/base-path allowlist is authoritative.
The sample Oracle hostname in public documentation is illustrative and must not receive real credentials.

The provided preset seals a Basic username/password pair and sends it over HTTPS, as supported by Oracle's [26D Quick Start/security guidance](https://docs.oracle.com/en/cloud/saas/financials/26d/farfa/Quick_Start.html).
The account needs the appropriate API functional privileges and business-unit/data-role access assigned by its administrator; being able to sign into the UI does not itself prove REST data visibility.
No role, password, OAuth grant or financial account is created by this package.
Shared ownership uses the operator's integration account for its authorized audience; a separate personal definition can use a viewer-supplied supported account.
SSO-only user credentials or tenants that require a different auth policy may need a separately verified native integration rather than this Basic preset.
The account's actual permissions remain broader than these optional named reads where configured; the package does not turn native access into a read-only financial boundary.

| Operation | GET resource | Fixed selected reporting fields |
| --- | --- | --- |
| `oracle-fusion.payables-invoices.list` | `/invoices` | Invoice ID/number/date/currency/amount/paid amount, paid/validation state, business unit and update time |
| `oracle-fusion.receivables-invoices.list` | `/receivablesInvoices` | Transaction ID/number/date/currency, entered amount/balance, state, business unit and update time |

The official [Payables](https://docs.oracle.com/en/cloud/saas/financials/26d/farfa/op-invoices-get.html) and [Receivables](https://docs.oracle.com/en/cloud/saas/financials/26d/farfa/op-receivablesinvoices-get.html) definitions establish the exact resource/property types.
The [26D API index](https://docs.oracle.com/en/cloud/saas/financials/26d/api.html) distinguishes ADF resources from other API families.
`11.13.18.05` is the documented resource path version, not a quarterly release number; the package does not replace it with 26D, latest or an invented version prefix.
Describe/schema discovery and deployment release verification are separate from that fixed path.
No supplier/bank account, customer contact, invoice line expansion, attachment or rendered invoice link is selected or returned.
Both operations use fixed fields, `onlyData=true`, no expansion and ascending resource ID ordering.
Returned links and extensions are omitted and never followed.

```ts
const page = await service.capability<{
  items:{InvoiceId:number;InvoiceNumber:string|null;InvoiceCurrency:string|null;InvoiceAmount:number|null}[];
  nextOffset:number|null;hasMore:boolean;
}>("oracle-fusion", "oracle-fusion.payables-invoices.list", {
  fromDate:"2025-01-01",untilDate:"2025-01-31",limit:20,offset:0,
});
render(page.items);
if (page.nextOffset !== null) {
  const next = await service.capability("oracle-fusion", "oracle-fusion.payables-invoices.list", {
    fromDate:"2025-01-01",untilDate:"2025-01-31",limit:20,offset:page.nextOffset,
  });
  render(next);
}
```

The query uses Oracle's documented q-expression grammar with typed inclusive invoice/transaction date bounds of at most 31 days and no raw caller expression.
Do not confuse InvoiceDate/TransactionDate with LastUpdateDate or a service-period/revenue-recognition date.
Limit is 1-100 and offset 0-1,000,000.
The response must report count equal to returned rows, the requested offset and a limit no larger than requested; hasMore with zero rows is rejected rather than causing an infinite page loop.
nextOffset advances by actual rows only while hasMore is true, preserving all original fields/date filters/order and tenant authority.
A scan can shift under concurrent changes and is not an immutable ledger snapshot; record extraction context and reconcile IDs deliberately.
No page is fetched automatically and no business request is retried.
Each decoded JSON response is bounded at 8 MiB.

Oracle's documented amount properties are decimal JSON numbers, not integer minor units or a promise of arbitrary precision strings.
The package keeps the source numeric values/currency/nulls and does not invent an IEEE754Compatible header or coerce amounts into cents.
Use a reviewed decimal/export pipeline for exact accounting arithmetic beyond JSON/JavaScript numeric precision.
Invoice IDs must be safe integers; oversized identifiers fail instead of being silently rounded.
Invoice amount, amount paid and remaining balance are different accounting quantities, and source status/validation fields do not establish a certified financial report.
Field-level tenant customizations/permissions that omit a required selected property produce an explicit validation error, not an empty success.

The [official schema-discovery example](https://docs.oracle.com/en/cloud/saas/financials/26d/farfa/Quick_Start.html) uses resource `/describe`:

```ts
const schema = await service.fetch("oracle-fusion", "/invoices/describe");
if (!schema.ok) throw new Error(`Oracle describe HTTP ${schema.status}`);
// Inspect the authorized tenant's response for actual fields/types before using custom projections.
```

Native routing supports those authorized discovery calls and additional documented filters/resources, without trusting returned hosts or links automatically.
This guide covers the verified published ADF subset, not every Oracle financial resource, protected role or authenticated tenant configuration.
Fixtures verify both resource paths, fixed fields/q filters/order, Basic placement, numeric decimal amounts, safe IDs, metadata/page consistency, URL omission and errors.
No Oracle credential, tenant discovery, private invoice read or remote change was performed.

Numeric pagination returns `limitReached: true` and a null continuation when more pages may remain beyond the operation’s accepted page or offset range.
Treat that response as locally truncated and narrow the report rather than declaring a complete traversal.
