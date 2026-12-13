# Plaid fixed-item reporting

`plaidProvider` reads cached account snapshots, account-specific transaction deltas and existing investment holdings for one operator-approved Item/account.
The default `plaid` template pins `https://sandbox.plaid.com`; `plaid-production` separately pins `https://production.plaid.com`.
Use the matching environment's application credentials and Item token; production access/product entitlement can have commercial charges even though this package performs no explicit refresh or transaction initiation.
No live Sandbox or Production calls were made for validation.

The `plaid-item` placement combines the definition's public application `clientId` with two sealed values: the application's Plaid secret and the Item owner's access token.
Replace `YOUR_CLIENT_ID` with the actual matching application client ID before saving.
Use the service's structured credential interface for the secret and access token; neither belongs in Data App code, operation inputs/options or URLs.
The service injects the credential fields only into the permitted JSON POST routes, rather than asking the app to assemble them.
Use personal ownership by default so an Item owner's financial data follows their connection.
Deliberate shared ownership requires explicit organizational data authority and appropriate app audience controls; an Item ID is not a public-data authorization.
The exact saved Sandbox/Production origin and placement remain authoritative, and a binding cannot change credential destinations.
There is no Link flow, public-token exchange, Item acquisition/repair/removal, identity endpoint, paid balance refresh, money movement or investment trading operation in this package.

Bind with `{environment, itemId, accountId, includeCategories?, includeSecurityNames?, maxHoldings?}`.
`environment` defaults to sandbox and must match the selected template.
The Item/account IDs are fixed public identifiers from an independently authorized setup flow, not raw access tokens.
There are no OAuth scope strings for this preissued static Item credential; effective products and institutional consent remain upstream.
All requests pin `Plaid-Version: 2020-09-14` according to the [versioning documentation](https://plaid.com/docs/api/versioning/).

| Operation | Behavior |
| --- | --- |
| `plaid.accounts.get` | One cached snapshot of the fixed account's type/subtype/balances and Item-error indicator |
| `plaid.transactions.sync` | Accounts preflight, then one account-specific added/modified/removed transaction page |
| `plaid.holdings.get` | Accounts preflight, then one bounded fixed-investment-account position/security snapshot |

```ts
const account = await service.capability("plaid", "plaid.accounts.get", {});
const delta = await service.capability("plaid", "plaid.transactions.sync", {
  cursor: savedAccountCursor, batchStartCursor: originalBatchCursor, count: 100,
});
const holdings = await service.capability("plaid", "plaid.holdings.get", {});
```

Here savedAccountCursor is the last persisted cursor or null, and originalBatchCursor is the cursor used to begin the current update cycle, including a real null for the first history load.
Keep both values in trusted application state bound to the selected connection, Item, account and stream configuration.
No operation persists or retries those values for you.
The default payloads contain no caller-managed `client_id`, `secret` or `access_token` fields.

The [Accounts reference](https://plaid.com/docs/api/accounts/) identifies `/accounts/get` as a free cached read, not a real-time balance refresh.
The request fixes `options.account_ids` to the configured account and checks both returned Item and account identity.
Names, masks, institution labels, owner/routing information, auth details and other unselected fields are omitted.
`available`, `current`, `limit` and both ISO/unofficial currency fields remain exactly represented, including null.
For credit/loan accounts a positive current balance commonly represents money owed; for depository accounts it represents funds, and investment account current balance can represent total assets.
Do not sum incompatible account types or currencies into an invented net balance.
`retrievedAt` is the service read time, not an assertion that the institution refreshed then.
The optional balance `last_updated_datetime` is institution-dependent, and its absence does not establish current freshness.
A null/unknown Item-error indicator is not a healthy-connection proof.

Before Transactions or Investments calls, the provider repeats that cached account check and requires the relevant product in the Item's `billed_products`.
This is a conservative existing-product guard: consent/availability alone is not treated as initialized access.
An uninitialized product fails with `plaid-product-not-initialized` instead of triggering its first request or changing historical collection settings.
A billed-product check does not replace product/consent policy or guarantee that production reads have no contract-specific charge.
There is no `days_requested` initialization, product expansion, `/transactions/refresh` or `/investments/refresh` call.

The [Transactions Sync reference](https://plaid.com/docs/api/products/transactions/#transactionssync) supports `options.account_id`, which creates a separate cursor stream for that account.
The named operation always supplies that fixed account filter, and rejects any returned account/transaction/tombstone outside it.
Never reuse an Item-wide cursor, another account's cursor, or a cursor from another connection/environment.
Switching an existing Item-wide integration to this account-specific mode requires a deliberately initialized separate stream, not reuse of its old cursor.
The special migration cursor `"now"` is intentionally rejected.
Count is 1-500; each returned delta array is bounded to at most 500 records and the decoded response to 8 MiB.
No arbitrary date filter is applied to Sync deltas: filtering them by posting date would lose modifications/removals and invalidate reconciliation.
Build date-window reporting from the reconciled local transaction table instead.

Stage each page's added/modified/removed changes privately and preserve the original batch cursor while `hasMore:true`.
Use `nextCursor` only to fetch the next page of that same cycle, keeping account and connection fixed and passing the same batchStartCursor.
`commitAllowed:true` means this page has no more pages and a nonempty next cursor; atomically apply the complete staged cycle and persist that cursor together.
Use transaction IDs for idempotent upsert/delete reconciliation, and retain the pending_transaction_id relationship when a posted transaction replaces a pending one.
Preserve the source arrays/order rather than assuming posting-date order is update order.
An empty final cursor indicates not-yet-available data, leaves commitAllowed false and is not a completed history extraction.
`transactionsUpdateStatus` independently describes initialization/historical progress; a completed page cycle is not automatically the entire historical load.
Stop at an application-defined page/time budget without advancing the durable cursor if the cycle is incomplete.

For [TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION](https://plaid.com/docs/errors/transactions/#transactions_sync_mutation_during_pagination), the operation returns `status:"restart-required"`, the original nullable batchStartCursor, request ID, no deltas and commitAllowed false.
Discard every uncommitted page from that cycle and deliberately restart from its original cursor; retrying only the failed page is incorrect.
The provider performs no automatic replay, restart or durable-state reset.
The distinct `plaid-sync-item-limit-exceeded` error requires preserving a saved cursor and forbids an automatic empty-cursor restart; lowering count does not fix that condition.
Product-not-ready, authentication, HTTP and rate-limit errors also do not trigger a new call or advance application state.

Transaction outputs retain IDs, pending status/link, amount, posting/authorized dates/times and currency pair, while excluding merchant/transaction descriptions, addresses, counterparties, names and URLs.
Plaid's usual transaction convention is positive outflow and negative inflow/refund; preserve that sign and do not label every positive number revenue.
Calendar dates may represent bank-local posting/authorization dates, while optional timestamps retain the source's full representation; do not invent a timezone for a date-only field.
Categories can reveal sensitive financial behavior and are excluded by default; includeCategories is an explicit operator opt-in and does not enable raw descriptions.

The [Holdings reference](https://plaid.com/docs/api/products/investments/#investmentsholdingsget) supports account_ids filtering and returns institution values/prices with their observation dates.
The operation requires an existing billed Investments product and investment-type account, then checks Item/account IDs and that every holding references a returned security.
Only referenced securities are returned; unreferenced records, tax lots, CUSIPs/ISINs and additional institution/security metadata are excluded.
Names are omitted unless includeSecurityNames is enabled, while type/ticker metadata remain selected security context.
`maxHoldings` defaults to 1,000 and cannot exceed 10,000; this endpoint is a snapshot, not an invented cursor-paged dataset, and oversized output fails rather than truncating positions.
Institution value, cost basis, quantity, price and currency fields remain distinct and preserve null.
Do not assume every quantity is a share count, derive valuations by multiplying fields blindly, equate retrievedAt with price time or combine currencies without a defined policy.
Non-null monetary and quantity values use the API's JSON numbers with ordinary JavaScript floating-point precision.

Accounts uses one upstream POST; ordinary Sync/Holdings uses two because of the identity/product preflight.
All calls are bounded, use no automatic retry and return no raw upstream error text that might contain private data.
The only native routes supported by this placement are JSON POST `/accounts/get`, `/transactions/sync` and `/investments/holdings/get`; other bodies/actions are outside this reporting custody contract.
Native allowed reads still require independent account filtering/projection/cursor handling; the named fixed account is not a replacement for sealed Item authority.
Provider fixture tests verify templates, credential-free request bodies and version headers, snapshot projection, signs, nulls, currencies, mutation and item-limit handling, holdings identity, product guards and failure handling.
Holdings fixtures also verify null quantity preservation, rejection of missing or string quantities, snapshots at the maximum supported size, shared security references, output order and rejection of missing or duplicate securities.
Actual sealed-credential placement requires the separate service custody/integration checks; these provider fixtures do not impersonate a real Plaid session.
No real key, Item access token, financial account connection, live/billed request or external write was used.
