import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { bigcommerceProvider as provider } from "../src/extensions/bigcommerce/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = { apiBase: "https://api.bigcommerce.com/stores/fixture", catalogCurrency: "USD" };
async function call(
  n: number,
  body: unknown,
  input: unknown = provider.operations[n]!.example,
  status = 200,
) {
  const op = provider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return { request, output: op.output.parse(output) as Record<string, unknown> };
}
const order = {
  id: 1,
  status_id: 2,
  status: "Shipped",
  date_created: "Wed, 01 Jan 2025 00:00:00 +0000",
  date_modified: "Wed, 01 Jan 2025 00:00:00 +0000",
  currency_code: "EUR",
  default_currency_code: "USD",
  total_inc_tax: "12.3400",
  total_ex_tax: "10.0000",
  total_tax: "2.3400",
  refunded_amount: "1.0000",
  billing_address: { email: "omit-this" },
  shipping_addresses: { url: "https://elsewhere.invalid" },
};
const pagination = { total: 1, count: 1, per_page: 25, current_page: 1, total_pages: 1 };
test("BigCommerce template/discovery and fixed-store order reporting preserve monetary/currency semantics", async () => {
  new Extensions({ providerPackages: [provider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/bigcommerce.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.deepEqual(t.definition.credentialPlacement, { kind: "header", name: "X-Auth-Token" });
  const { request, output } = await call(0, [order]);
  assert.equal(request?.host, options.apiBase);
  assert.equal(request?.method, "GET");
  const q = new URL(request!.path, options.apiBase).searchParams;
  assert.equal(q.get("sort"), "id:asc");
  assert.equal(q.get("min_date_created"), "2025-01-01T00:00:00Z");
  assert.ok(!JSON.stringify(output).includes("omit-this"));
  assert.ok(!JSON.stringify(output).includes("elsewhere"));
  assert.equal((output.orders as (typeof order)[])[0]!.total_inc_tax, "12.3400");
  assert.equal(output.hasMorePossible, false);
});
test("BigCommerce catalog projection/inventory exact metadata and refunds empty-meta contract", async () => {
  const product = {
    id: 1,
    name: "Fixture",
    sku: "F",
    type: "physical",
    price: 12.3,
    inventory_level: 2,
    inventory_tracking: "product",
    is_visible: true,
    date_modified: "2025-01-01T00:00:00Z",
    description: "omit-this",
  };
  const p = await call(1, { data: [product], meta: { pagination } });
  assert.equal(p.output.catalogCurrency, "USD");
  assert.ok(p.request?.path.includes("include_fields="));
  assert.ok(!JSON.stringify(p.output).includes("omit-this"));
  const r = await call(2, {
    data: [
      {
        id: 5,
        order_id: 100,
        created: "2025-01-01T00:00:00Z",
        reason: "omit-this",
        payments: [
          {
            id: 6,
            provider_id: "storecredit",
            offline: true,
            is_declined: false,
            declined_message: "omit-this",
          },
        ],
      },
    ],
    meta: {},
  });
  assert.equal(r.output.nextPage, null);
  assert.ok(r.request?.path.includes("order_id%3Ain=100"));
  assert.ok(!JSON.stringify(r.output).includes("omit-this"));
  await assert.rejects(
    call(2, { data: [{ id: 1, order_id: 999, created: "2025-01-01T00:00:00Z" }], meta: {} }),
    { code: "provider-invalid-response" },
  );
});
test("BigCommerce malformed/status/page/date bounds fail and full-page continuation is only possible", async () => {
  const input = { ...(provider.operations[0]!.example as Record<string, unknown>), limit: 1 };
  assert.equal((await call(0, [order], input)).output.nextPage, 2);
  await assert.rejects(call(0, {}, undefined, 429), { code: "provider-rate-limited" });
  await assert.rejects(call(0, {}, undefined, 401), { code: "provider-http-error" });
  await assert.rejects(
    call(1, { data: [], meta: { pagination: { ...pagination, current_page: 2 } } }),
    { code: "provider-invalid-response" },
  );
  assert.throws(() =>
    provider.operations[0]!.input.parse({ ...input, createdBefore: "2027-01-01T00:00:00Z" }),
  );
  assert.throws(() =>
    provider.operations[0]!.options.parse({
      ...options,
      apiBase: "https://other.invalid/stores/fixture",
    }),
  );
});
