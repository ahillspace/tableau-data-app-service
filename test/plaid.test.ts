import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { plaidProvider as provider } from "../src/extensions/plaid/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = { environment: "sandbox", itemId: "item_fixture", accountId: "account_fixture" };
const currency = { iso_currency_code: "USD", unofficial_currency_code: null };
const account = {
  account_id: "account_fixture",
  type: "depository",
  subtype: "checking",
  balances: { available: null, current: 123.45, limit: null, ...currency },
  name: "omit-this",
  mask: "omit-this",
  official_name: "omit-this",
};
const item = {
  item_id: "item_fixture",
  billed_products: ["transactions", "investments"],
  error: null,
  webhook: "omit-this",
  institution_id: "omit-this",
};
const accounts = { accounts: [account], item, request_id: "request_accounts" };
const transaction = {
  transaction_id: "transaction_fixture",
  account_id: "account_fixture",
  amount: -12.34,
  ...currency,
  date: "2025-01-01",
  pending: false,
  pending_transaction_id: null,
  name: "omit-this",
  merchant_name: "omit-this",
  location: { address: "omit-this" },
  personal_finance_category: { primary: "INCOME", detailed: "INCOME_OTHER" },
};
const sync = {
  accounts: [account],
  added: [transaction],
  modified: [],
  removed: [{ transaction_id: "removed_fixture", account_id: "account_fixture" }],
  next_cursor: "next_cursor",
  has_more: true,
  transactions_update_status: "HISTORICAL_UPDATE_COMPLETE",
  request_id: "request_sync",
};
async function call(
  n: number,
  bodies: unknown[],
  input: unknown = provider.operations[n]!.example,
  statuses: number[] = [],
  override: unknown = options,
) {
  const op = provider.operations[n]!;
  const requests: ProviderRequest[] = [];
  const out = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(override),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        const j = requests.length - 1;
        return {
          status: statuses[j] ?? 200,
          headers: [],
          body: Readable.from([JSON.stringify(bodies[j])]),
        };
      },
    },
  });
  return { requests, output: op.output.parse(out) as Record<string, unknown> };
}
test("Plaid sandbox/production sealed-item templates and cached account snapshot contain no raw secrets or labels", async () => {
  new Extensions({ providerPackages: [provider] });
  for (const id of ["plaid", "plaid-production"]) {
    const t = JSON.parse(
      readFileSync(new URL(`../src/catalog/templates/${id}.json`, import.meta.url), "utf8"),
    );
    assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
    assert.deepEqual(t.definition.credentialPlacement, {
      kind: "plaid-item",
      clientId: "YOUR_CLIENT_ID",
    });
  }
  const p = await call(0, [accounts]);
  assert.equal(p.requests[0]!.host, "https://sandbox.plaid.com");
  assert.equal(p.requests[0]!.path, "/accounts/get");
  assert.deepEqual(JSON.parse(p.requests[0]!.body as string), {
    options: { account_ids: ["account_fixture"] },
  });
  assert.ok(p.requests[0]!.headers?.some(([k, v]) => k === "plaid-version" && v === "2020-09-14"));
  assert.ok(!JSON.stringify(p.output).includes("omit-this"));
  assert.equal((p.output.account as typeof account).balances.available, null);
  assert.equal(p.output.hasItemError, false);
  assert.ok(!JSON.stringify(p.requests).includes("access_token"));
});
test("Plaid account-scoped sync preserves negative amounts/currency and page mutation restart cursor without replay", async () => {
  const p = await call(1, [accounts, sync], {
    cursor: "prior",
    batchStartCursor: "original",
    count: 100,
  });
  assert.equal(p.requests.length, 2);
  assert.deepEqual(JSON.parse(p.requests[1]!.body as string), {
    cursor: "prior",
    count: 100,
    options: { account_id: "account_fixture", include_original_description: false },
  });
  assert.equal(p.output.commitAllowed, false);
  assert.equal(p.output.nextCursor, "next_cursor");
  assert.equal((p.output.added as (typeof transaction)[])[0]!.amount, -12.34);
  assert.ok(!JSON.stringify(p.output).includes("omit-this"));
  assert.ok(!JSON.stringify(p.output).includes("INCOME"));
  const mutated = await call(
    1,
    [
      accounts,
      {
        error_code: "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION",
        request_id: "request_mutation",
        error_message: "omit-this",
      },
    ],
    { cursor: "prior", batchStartCursor: null, count: 100 },
    [200, 400],
  );
  assert.equal(mutated.requests.length, 2);
  assert.equal(mutated.output.status, "restart-required");
  assert.equal(mutated.output.batchStartCursor, null);
  assert.equal(mutated.output.commitAllowed, false);
  assert.equal(mutated.output.nextCursor, null);
  await assert.rejects(
    call(
      1,
      [accounts, { error_code: "TRANSACTIONS_SYNC_ITEM_LIMIT_EXCEEDED" }],
      undefined,
      [200, 400],
    ),
    { code: "plaid-sync-item-limit-exceeded" },
  );

  assert.deepEqual(mutated.output.added, []);
  const done = await call(1, [accounts, { ...sync, has_more: false }]);
  assert.equal(done.output.commitAllowed, true);
  const unready = await call(1, [
    accounts,
    {
      ...sync,
      added: [],
      removed: [],
      has_more: false,
      next_cursor: "",
      transactions_update_status: "NOT_READY",
    },
  ]);
  assert.equal(unready.output.commitAllowed, false);
});
test("Plaid holdings only existing investment accounts, dated positions and referenced security projection", async () => {
  const investment = { ...account, type: "investment", subtype: "brokerage" };
  const holding = {
    account_id: "account_fixture",
    security_id: "security_fixture",
    institution_price: 10.25,
    institution_price_as_of: "2025-01-01",
    institution_price_datetime: null,
    institution_value: 20.5,
    cost_basis: null,
    quantity: 2,
    ...currency,
    tax_lots: [{ private: "omit-this" }],
  };
  const response = {
    accounts: [investment],
    item,
    holdings: [holding, { ...holding, quantity: null }],
    securities: [
      {
        security_id: "security_fixture",
        type: "equity",
        ticker_symbol: "FIX",
        name: "omit-this",
        cusip: "omit-this",
      },
      { security_id: "unreferenced", name: "omit-this" },
    ],
    request_id: "request_holdings",
  };
  const p = await call(2, [{ ...accounts, accounts: [investment] }, response]);
  assert.equal(p.requests[1]!.path, "/investments/holdings/get");
  assert.deepEqual(JSON.parse(p.requests[1]!.body as string), {
    options: { account_ids: ["account_fixture"] },
  });
  assert.equal((p.output.securities as unknown[]).length, 1);
  assert.ok(!JSON.stringify(p.output).includes("omit-this"));
  assert.equal((p.output.holdings as (typeof holding)[])[0]!.cost_basis, null);
  assert.deepEqual(
    (p.output.holdings as { quantity: number | null }[]).map((h) => h.quantity),
    [2, null],
  );
  for (const quantity of [undefined, "2"]) {
    await assert.rejects(
      call(2, [
        { ...accounts, accounts: [investment] },
        { ...response, holdings: [holding, { ...holding, quantity }] },
      ]),
      { code: "plaid-invalid-response" },
    );
  }
  for (const securities of [
    response.securities.slice(1),
    [...response.securities, response.securities[0]!],
    [...response.securities, response.securities[1]!],
  ]) {
    await assert.rejects(
      call(2, [
        { ...accounts, accounts: [investment] },
        { ...response, securities },
      ]),
      { code: "plaid-invalid-response" },
    );
  }
});
test("Plaid maximum holdings snapshot preserves position order and shared security projection", async () => {
  const investment = { ...account, type: "investment", subtype: "brokerage" };
  const holdings = Array.from({ length: 10000 }, (_, index) => ({
    account_id: "account_fixture",
    security_id: `security_${index === 9999 ? 0 : index}`,
    institution_price: 10.25,
    institution_price_as_of: "2025-01-01",
    institution_price_datetime: null,
    institution_value: 20.5,
    cost_basis: null,
    quantity: 2,
    ...currency,
  }));
  const securities = Array.from({ length: 10000 }, (_, index) => ({
    security_id: `security_${index}`,
    ticker_symbol: `FIX${index}`,
    name: "omit-this",
  })).reverse();
  const p = await call(
    2,
    [
      { ...accounts, accounts: [investment] },
      { accounts: [investment], item, holdings, securities, request_id: "request_holdings" },
    ],
    {},
    [],
    { ...options, maxHoldings: 10000 },
  );
  assert.equal(p.requests.length, 2);
  assert.deepEqual(p.output.holdings, holdings);
  assert.deepEqual(
    p.output.securities,
    securities.slice(1).map(({ security_id, ticker_symbol }) => ({ security_id, ticker_symbol })),
  );
});
test("Plaid scope/product/pagination/malformed/auth/throttle failures do not initialize products or retry", async () => {
  await assert.rejects(call(0, [{ ...accounts, item: { ...item, item_id: "other" } }]), {
    code: "plaid-scope-mismatch",
  });
  await assert.rejects(
    call(0, [{ ...accounts, accounts: [{ ...account, account_id: "other" }] }]),
    { code: "plaid-scope-mismatch" },
  );
  await assert.rejects(call(1, [{ ...accounts, item: { ...item, billed_products: [] } }]), {
    code: "plaid-product-not-initialized",
  });
  await assert.rejects(
    call(1, [accounts, { ...sync, added: [{ ...transaction, account_id: "other" }] }]),
    { code: "plaid-scope-mismatch" },
  );
  await assert.rejects(
    call(1, [accounts, { ...sync, next_cursor: "same" }], { cursor: "same", count: 100 }),
    { code: "plaid-invalid-response" },
  );
  await assert.rejects(
    call(0, [{ error_code: "INVALID_ACCESS_TOKEN", error_message: "omit-this" }], undefined, [400]),
    { code: "plaid-http-error" },
  );
  await assert.rejects(call(0, [{}], undefined, [429]), { code: "plaid-rate-limited" });
  assert.throws(() => provider.operations[1]!.input.parse({ cursor: "now" }));
  assert.throws(() => provider.operations[0]!.options.parse({ ...options, secret: "not-allowed" }));
});
