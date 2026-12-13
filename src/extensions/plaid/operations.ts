import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";

const id = z.string().min(1).max(255);
const options = z.strictObject({
  environment: z.enum(["sandbox", "production"]).default("sandbox"),
  itemId: id,
  accountId: id,
  includeCategories: z.boolean().default(false),
  includeSecurityNames: z.boolean().default(false),
  maxHoldings: z.int().min(1).max(10000).default(1000),
});
const currency = {
  iso_currency_code: z.string().nullable(),
  unofficial_currency_code: z.string().nullable(),
};
const balances = z.object({
  available: z.number().nullable(),
  current: z.number().nullable(),
  limit: z.number().nullable(),
  ...currency,
  last_updated_datetime: z.string().nullable().optional(),
});
const account = z.object({
  account_id: id,
  type: z.string(),
  subtype: z.string().nullable(),
  balances,
});
const item = z.object({
  item_id: id,
  billed_products: z.array(z.string()),
  error: z.unknown().optional(),
});
const category = z.object({
  primary: z.string(),
  detailed: z.string(),
  confidence_level: z.string().nullable().optional(),
  version: z.string().optional(),
});
const transaction = z.object({
  transaction_id: id,
  account_id: id,
  amount: z.number(),
  ...currency,
  date: z.iso.date(),
  authorized_date: z.iso.date().nullable().optional(),
  datetime: z.string().nullable().optional(),
  authorized_datetime: z.string().nullable().optional(),
  pending: z.boolean(),
  pending_transaction_id: z.string().nullable(),
  personal_finance_category: category.nullable().optional(),
});
const holding = z.object({
  account_id: id,
  security_id: id,
  institution_price: z.number().nullable(),
  institution_price_as_of: z.string().nullable(),
  institution_price_datetime: z.string().nullable().optional(),
  institution_value: z.number().nullable(),
  cost_basis: z.number().nullable(),
  quantity: z.number().nullable(),
  ...currency,
});
const security = z.object({
  security_id: id,
  type: z.string().nullable().optional(),
  ticker_symbol: z.string().nullable().optional(),
  is_cash_equivalent: z.boolean().nullable().optional(),
  name: z.string().nullable().optional(),
});
const requirements = {
  authentication: ["static"] as const,
  credentialPlacements: ["plaid-item"] as const,
  connection: true,
};
const errors = [
  "plaid-http-error",
  "plaid-rate-limited",
  "plaid-invalid-response",
  "plaid-response-too-large",
  "plaid-scope-mismatch",
  "plaid-product-not-initialized",
  "plaid-sync-item-limit-exceeded",
  "plaid-product-not-ready",
];
const host = (o: z.output<typeof options>) =>
  o.environment === "sandbox" ? "https://sandbox.plaid.com" : "https://production.plaid.com";
function invalid(): never {
  throw new ServiceError(
    502,
    "plaid-invalid-response",
    "Plaid returned an invalid item/account report",
    { upstream: "may-have-been-sent" },
  );
}
function mismatch(): never {
  throw new ServiceError(
    403,
    "plaid-scope-mismatch",
    "Plaid response is outside the fixed item/account selection",
    { upstream: "may-have-been-sent" },
  );
}
function parse<T>(s: z.ZodType<T>, v: unknown): T {
  const p = s.safeParse(v);
  if (!p.success) invalid();
  return p.data;
}
async function request(
  c: ProviderContext,
  o: z.output<typeof options>,
  path: string,
  body: unknown,
) {
  const r = await c.upstream.request({
    host: host(o),
    path,
    method: "POST",
    headers: [
      ["content-type", "application/json"],
      ["plaid-version", "2020-09-14"],
    ],
    body: JSON.stringify(body),
  });
  if (r.status >= 200 && r.status < 300)
    return { kind: "ok" as const, value: await readProviderJson(r, "Plaid") };
  if (r.status === 429) {
    await readProviderJson(r, "Plaid");
    invalid();
  }
  const raw = parse(
    z.object({ error_code: z.string(), request_id: z.string().optional() }),
    await readProviderJsonBody(r, "Plaid"),
  );
  if (
    path === "/transactions/sync" &&
    raw.error_code === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION"
  )
    return { kind: "mutation" as const, requestId: raw.request_id };
  if (path === "/transactions/sync" && raw.error_code === "TRANSACTIONS_SYNC_ITEM_LIMIT_EXCEEDED")
    throw new ServiceError(
      409,
      "plaid-sync-item-limit-exceeded",
      "Preserve any saved cursor; do not retry or restart from an empty cursor",
      { upstream: "may-have-been-sent", upstreamStatus: r.status },
    );
  if (raw.error_code === "PRODUCT_NOT_READY")
    throw new ServiceError(
      409,
      "plaid-product-not-ready",
      "Plaid product data is not ready; no retry was made",
      { upstream: "may-have-been-sent", upstreamStatus: r.status },
    );
  throw new ServiceError(
    502,
    "plaid-http-error",
    "Plaid rejected the item report; no retry was made",
    { upstream: "may-have-been-sent", upstreamStatus: r.status },
  );
}
async function accounts(c: ProviderContext, o: z.output<typeof options>) {
  const r = await request(c, o, "/accounts/get", { options: { account_ids: [o.accountId] } });
  if (r.kind !== "ok") invalid();
  const p = parse(
    z.object({ accounts: z.array(account).max(1), item, request_id: z.string() }),
    r.value,
  );
  if (
    p.item.item_id !== o.itemId ||
    p.accounts.length !== 1 ||
    p.accounts[0]!.account_id !== o.accountId
  )
    mismatch();
  return p;
}
function product(p: z.output<typeof item>, name: string) {
  if (!p.billed_products.includes(name))
    throw new ServiceError(
      400,
      "plaid-product-not-initialized",
      "The required product must already be initialized outside this reporting package",
      { upstream: "may-have-been-sent" },
    );
}
const cursor = z
  .string()
  .max(256)
  .regex(/^[A-Za-z0-9+/=_-]*$/)
  .refine((v) => v !== "now");
const syncOutput = z.object({
  status: z.enum(["page", "restart-required"]),
  itemId: id,
  accountId: id,
  batchStartCursor: cursor.nullable(),
  requestId: z.string().optional(),
  added: z.array(transaction).max(500),
  modified: z.array(transaction).max(500),
  removed: z.array(z.object({ transaction_id: id, account_id: id })).max(500),
  nextCursor: cursor.nullable(),
  hasMore: z.boolean(),
  transactionsUpdateStatus: z.string().nullable(),
  commitAllowed: z.boolean(),
});
export const plaidProvider: ProviderPackage = {
  id: "plaid",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "plaid.accounts.get",
      contractMajor: 1,
      description:
        "One fixed item/account cached balance snapshot; excludes account names/masks, identity/routing and product details.",
      requirements,
      options,
      input: z.strictObject({}),
      output: z.object({
        itemId: id,
        account: account,
        requestId: z.string(),
        hasItemError: z.boolean().nullable(),
        retrievedAt: z.iso.datetime(),
      }),
      example: {},
      errors,
      async run(c) {
        const p = await accounts(c, c.options);
        return {
          itemId: p.item.item_id,
          account: p.accounts[0]!,
          requestId: p.request_id,
          hasItemError: p.item.error === undefined ? null : p.item.error !== null,
          retrievedAt: new Date().toISOString(),
        };
      },
    }),
    defineOperation({
      name: "plaid.transactions.sync",
      contractMajor: 1,
      description:
        "Verify existing Transactions item/account then one account-scoped delta page; mutation yields explicit restart-required with original batch cursor, no retry.",
      requirements,
      options,
      input: z.strictObject({
        cursor: cursor.nullable().default(null),
        batchStartCursor: cursor.nullable().optional(),
        count: z.int().min(1).max(500).default(100),
      }),
      output: syncOutput,
      example: { cursor: null, count: 100 },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options,
          start = i.batchStartCursor !== undefined ? i.batchStartCursor : i.cursor;
        const a = await accounts(c, o);
        product(a.item, "transactions");
        const r = await request(c, o, "/transactions/sync", {
          ...(i.cursor ? { cursor: i.cursor } : {}),
          count: i.count,
          options: { account_id: o.accountId, include_original_description: false },
        });
        if (r.kind === "mutation")
          return {
            status: "restart-required" as const,
            itemId: o.itemId,
            accountId: o.accountId,
            batchStartCursor: start,
            ...(r.requestId ? { requestId: r.requestId } : {}),
            added: [],
            modified: [],
            removed: [],
            nextCursor: null,
            hasMore: false,
            transactionsUpdateStatus: null,
            commitAllowed: false,
          };
        const p = parse(
          z.object({
            accounts: z.array(account),
            added: z.array(transaction).max(500),
            modified: z.array(transaction).max(500),
            removed: z.array(z.object({ transaction_id: id, account_id: id })).max(500),
            next_cursor: cursor,
            has_more: z.boolean(),
            transactions_update_status: z.string(),
            request_id: z.string(),
          }),
          r.value,
        );
        if (
          [...p.added, ...p.modified, ...p.removed, ...p.accounts].some(
            (t) => t.account_id !== o.accountId,
          )
        )
          mismatch();
        if (p.has_more && (!p.next_cursor || p.next_cursor === i.cursor)) invalid();
        const project = (rows: z.output<typeof transaction>[]) =>
          rows.map((t) => {
            const { personal_finance_category, ...rest } = t;
            return {
              ...rest,
              ...(o.includeCategories && personal_finance_category !== undefined
                ? { personal_finance_category }
                : {}),
            };
          });
        return {
          status: "page" as const,
          itemId: o.itemId,
          accountId: o.accountId,
          batchStartCursor: start,
          requestId: p.request_id,
          added: project(p.added),
          modified: project(p.modified),
          removed: p.removed,
          nextCursor: p.next_cursor,
          hasMore: p.has_more,
          transactionsUpdateStatus: p.transactions_update_status,
          commitAllowed: !p.has_more && p.next_cursor !== "",
        };
      },
    }),
    defineOperation({
      name: "plaid.holdings.get",
      contractMajor: 1,
      description:
        "Verify an existing Investments account then retrieve one bounded holding/security snapshot; no refresh, trading, tax lots or private account labels.",
      requirements,
      options,
      input: z.strictObject({}),
      output: z.object({
        itemId: id,
        accountId: id,
        holdings: z.array(holding).max(10000),
        securities: z.array(security).max(10000),
        requestId: z.string(),
        retrievedAt: z.iso.datetime(),
      }),
      example: {},
      errors,
      async run(c) {
        const o = c.options,
          a = await accounts(c, o);
        product(a.item, "investments");
        if (a.accounts[0]!.type !== "investment") mismatch();
        const r = await request(c, o, "/investments/holdings/get", {
          options: { account_ids: [o.accountId] },
        });
        if (r.kind !== "ok") invalid();
        const p = parse(
          z.object({
            accounts: z.array(account),
            holdings: z.array(holding).max(o.maxHoldings),
            securities: z.array(security).max(10000),
            item: z.object({ item_id: id }),
            request_id: z.string(),
          }),
          r.value,
        );
        if (
          p.item.item_id !== o.itemId ||
          p.accounts.some((a) => a.account_id !== o.accountId) ||
          p.holdings.some((h) => h.account_id !== o.accountId)
        )
          mismatch();
        const ids = new Set(p.holdings.map((h) => h.security_id));
        if (
          [...ids].some((id) => !p.securities.some((s) => s.security_id === id)) ||
          new Set(p.securities.map((s) => s.security_id)).size !== p.securities.length
        )
          invalid();
        return {
          itemId: o.itemId,
          accountId: o.accountId,
          holdings: p.holdings,
          securities: p.securities
            .filter((s) => ids.has(s.security_id))
            .map((s) => {
              const { name, ...rest } = s;
              return { ...rest, ...(o.includeSecurityNames && name !== undefined ? { name } : {}) };
            }),
          requestId: p.request_id,
          retrievedAt: new Date().toISOString(),
        };
      },
    }),
  ],
};
