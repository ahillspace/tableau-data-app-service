# Dynamics 365 Business Central reporting

Package `dynamics365-business-central`, export `dynamics365BusinessCentralProvider`, supplies six read operations: `companies.list`, `company.get`, `accounts.list`, `general-ledger-entries.list`, `currencies.list`, and `items.list`, each prefixed `dynamics365-business-central.`.
Use the `dynamics365-business-central` catalog preset for a dedicated Entra application.
Replace the tenant placeholder in both token endpoint and API base, select the exact environment, and seal the client secret through normal connection custody.
Bind the same tenant UUID and environment in operation options.
Company inventory supports operator setup; all other operations require one fixed company UUID in operator options, never a viewer-selected company.
Company detail checks compare GUID identity independent of hexadecimal letter case and preserve the returned identifier spelling.

[Microsoft's service-to-service setup](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/administration/automation-apis-using-s2s-authentication) uses the client credentials grant and `https://api.businesscentral.dynamics.com/.default`.
The upstream `API.ReadWrite.All` application permission is broader than this package's reads.
An administrator must register the application inside Business Central and assign only the necessary reporting permission sets; do not assign SUPER or posting permissions.
Automation and Admin Center permissions are unnecessary here.
The service does not automatically grant permissions or treat the `.default` resource selector as evidence of individual granted roles.
Only the public SaaS [API v2.0 tenant/environment route](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/webservices/api-endpoint-structure) is implemented; no on-premises, custom API, automation, or Admin Center routes are synthesized.

List input accepts `pageSize` from 1 to 500 (default 100) and the previous native `next` URL as `cursor`.
General ledger input additionally requires ISO `fromDate` and `toDate` within an ordered interval of at most 366 days.
The implementation generates the date filter and fixed selected fields itself; callers cannot supply OData, expansions, SQL, or arbitrary filters.
Next links must preserve the exact tenant/environment/company/resource path and original query, with only a native skip token or numeric skip added.
Encoded native continuation bytes are retained without re-encoding.
One call returns one page; `next: null` means that response has no continuation.
This is not a snapshot guarantee across pages or connection reauthorization.
Responses exceeding the requested page size or shared 8 MiB body bound fail instead of silently truncating.

Financial decimal values and integer ledger entry numbers are returned as strings, retaining the original JSON numeric lexeme before any JavaScript Number rounding.
Do not parse financial values with binary floating point or assume Stripe-style minor units.
[Ledger amounts](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/api-reference/v2.0/resources/dynamics_generalledgerentry) and additional-currency amounts require the operator's company currency configuration for interpretation; the package does not invent currency labels or perform conversion.
The [currency catalog](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/api-reference/v2.0/resources/dynamics_currency) does not establish the company's base currency.
[Item inventory](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/api-reference/v2.0/resources/dynamics_item) retains its base unit of measure where supplied.
Account balances use native [account fields](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/api-reference/v2.0/resources/dynamics_account), without calculating an accounting total from a partial page.

Optional operator setting `readOnlyReplica: true` sends `Data-Access-Intent: ReadOnly` as documented in [OData client performance guidance](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/webservices/odata-client-performance).
Read replicas may lag; the default omits the preference and there is no automatic fallback or replay.
Permission failures remain errors, and throttling exposes a validated Retry-After when present.
The package excludes contacts, customers, vendors, employees, addresses, ledger descriptions, arbitrary response links, and all posting or mutation operations.
Names and document numbers in approved finance/inventory projections can still be commercially sensitive; grant access to the connected definition accordingly.

Synthetic tests exercise exact request boundaries, large decimal precision, safe field projection, date filters, pagination scope checks, malformed projections, page caps, and 403/429 handling.
No live tenant records or authenticated API calls were used.
