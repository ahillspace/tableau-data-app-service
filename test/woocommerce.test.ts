import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { selectApiHost } from "../src/connections/hosts.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { woocommerceProvider as provider } from "../src/extensions/woocommerce/operations.ts";
import { intakeFixture } from "./support/intake.ts";

const options = { apiBase: "https://shop.example.invalid/wp-json/wc/v3", catalogCurrency: "USD" };
async function call(
  n: number,
  body: unknown,
  input: unknown = provider.operations[n]!.example,
  status = 200,
  headers: [string, string][] = [
    ["X-WP-Total", "1"],
    ["X-WP-TotalPages", "1"],
  ],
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
        return { status, headers, body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return { request, output: op.output.parse(output) as Record<string, unknown> };
}
const order = {
  id: 1,
  number: "1",
  status: "refunded",
  currency: "USD",
  date_created_gmt: "2025-01-01T00:00:00",
  date_modified_gmt: "2025-01-01T00:00:00",
  discount_total: "0.00",
  discount_tax: "0.00",
  shipping_total: "1.00",
  shipping_tax: "0.00",
  total: "12.34",
  total_tax: "1.34",
  prices_include_tax: false,
  refunds: [{ id: 2, total: "-12.34", reason: "omit-this" }],
  billing: { email: "omit-this" },
  customer_note: "omit-this",
};
const product = {
  id: 1,
  name: "Fixture",
  sku: "F",
  type: "simple",
  status: "publish",
  price: "12.34",
  regular_price: "12.34",
  sale_price: "",
  on_sale: false,
  manage_stock: true,
  stock_quantity: 2,
  stock_status: "instock",
  tax_status: "taxable",
  tax_class: "",
  date_modified_gmt: "2025-01-01T00:00:00",
};
test("WooCommerce read-only Basic template/discovery and header paging preserve currency/refund signs", async () => {
  new Extensions({ providerPackages: [provider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/woocommerce.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.credentialPlacement.kind, "basic");
  const { request, output } = await call(0, [order]);
  assert.equal(request?.host, options.apiBase);
  assert.equal(request?.method, "GET");
  const q = new URL(request!.path, options.apiBase).searchParams;
  assert.equal(q.get("dates_are_gmt"), "true");
  assert.equal(q.get("orderby"), "id");
  assert.ok(q.get("_fields")?.includes("refunds"));
  assert.ok(!JSON.stringify(output).includes("omit-this"));
  assert.equal((output.orders as (typeof order)[])[0]!.refunds[0]!.total, "-12.34");
  assert.equal((output.pagination as { nextPage: null }).nextPage, null);
});
test("WooCommerce products/variations preserve string prices, unset stock and parent-managed variation semantics", async () => {
  const p = await call(1, [{ ...product, stock_quantity: null, description: "omit-this" }]);
  assert.equal(p.output.catalogCurrency, "USD");
  assert.ok(!JSON.stringify(p.output).includes("omit-this"));
  const { name, type, ...v } = product;
  assert.ok(name && type);
  const r = await call(2, [{ ...v, manage_stock: "parent" }]);
  assert.ok(r.request?.path.startsWith("/products/100/variations?"));
  assert.equal((r.output.variations as { manage_stock: string }[])[0]!.manage_stock, "parent");
  const paged = await call(1, [product], undefined, 200, [
    ["X-WP-Total", "2"],
    ["X-WP-TotalPages", "2"],
  ]);
  assert.equal((paged.output.pagination as { nextPage: number }).nextPage, 2);
});
test("WooCommerce rejects missing/duplicate paging, provider errors, unbounded date ranges and unsafe base", async () => {
  await assert.rejects(call(0, [order], undefined, 200, []), { code: "provider-invalid-response" });
  await assert.rejects(
    call(0, [order], undefined, 200, [
      ["X-WP-Total", "1"],
      ["X-WP-Total", "1"],
      ["X-WP-TotalPages", "1"],
    ]),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(call(0, { code: "rest_forbidden", message: "private" }, undefined, 401), {
    code: "provider-http-error",
  });
  await assert.rejects(call(0, {}, undefined, 429), { code: "provider-rate-limited" });
  assert.throws(() =>
    provider.operations[0]!.input.parse({
      ...(provider.operations[0]!.example as Record<string, unknown>),
      before: "2027-01-01T00:00:00Z",
    }),
  );
  for (const apiBase of [
    "http://shop.invalid/wp-json/wc/v3",
    "https://user:secret@shop.invalid/wp-json/wc/v3",
    "https://shop.invalid/wp-json/wc/v3?token=x",
  ])
    assert.throws(() => provider.operations[0]!.options.parse({ ...options, apiBase }));
});

test("WooCommerce binding destinations use the router's host and base-path matching", () => {
  const registry = new Extensions({ providerPackages: [provider] });
  const template = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/woocommerce.json", import.meta.url), "utf8"),
  );
  for (const [host, apiBase, allowed] of [
    ["https://shop.example.invalid/wp-json/wc/v3", options.apiBase, true],
    ["https://new.example.invalid/wp-json/wc/v3", options.apiBase, false],
    ["https://shop.example.invalid", "https://shop.example.invalid/store/wp-json/wc/v3", true],
    [
      "https://shop.example.invalid/store",
      "https://shop.example.invalid/store/wp-json/wc/v3",
      true,
    ],
    [
      "https://shop.example.invalid/store",
      "https://shop.example.invalid/storefront/wp-json/wc/v3",
      false,
    ],
    ["https://shop.example.invalid/wp-json/wc/v3/orders", options.apiBase, false],
    ["https://*.example.invalid", options.apiBase, true],
    ["https://shop.example.invalid:444", options.apiBase, false],
  ] as const) {
    const definition = {
      ...definitionTemplateSchema.parse(template.definition),
      apiHosts: [host],
      id: "shop",
      version: 1,
      generation: 1,
    } as ConnectionDefinition;
    for (const operation of provider.operations) {
      const binding = { contractMajor: 1, enabled: true, options: { ...options, apiBase } };
      const candidate = { ...definition, operations: { [operation.name]: binding } };
      assert.deepEqual(
        registry.validateBindings(candidate).errors,
        allowed
          ? []
          : [{ path: `operations.${operation.name}`, rule: "operation-definition-requirements" }],
        `${operation.name}: ${host} -> ${apiBase}`,
      );
      assert.equal(registry.resolve(operation.name, binding, definition).ready, allowed);
      if (allowed) assert.equal(selectApiHost([host], apiBase).url.href, apiBase);
      else assert.throws(() => selectApiHost([host], apiBase));
    }
  }
});

test("WooCommerce redefinition retains disabled options and requires the new store before reattachment", async (t) => {
  const f = await intakeFixture(false, [provider]);
  t.after(() => f.close());
  const template = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/woocommerce.json", import.meta.url), "utf8"),
  );
  const operations = Object.fromEntries(
    provider.operations.map((operation) => [
      operation.name,
      { contractMajor: 1, enabled: true, options },
    ]),
  );
  const definition = {
    ...template.definition,
    id: "shop",
    apiHosts: [options.apiBase],
    audience: [f.siteId],
    operations,
  };
  let view = await f.c.definitions.create("test", definition);
  const newBase = "https://new.example.invalid/store/wp-json/wc/v3";
  const replacement = { ...definition, apiHosts: [newBase] };
  const { operations: _old, ...newDefinition } = replacement;
  assert.ok(_old);
  const redefined = await f.c.definitions.redefine("test", "shop", {
    ...newDefinition,
    expectedVersion: view.version,
  });
  view = redefined.view;
  assert.ok(view.operations);
  for (const binding of Object.values(view.operations)) {
    assert.equal(binding.enabled, false);
    assert.deepEqual(binding.options, options);
  }
  await assert.rejects(
    f.c.definitions.patch("test", "shop", { expectedVersion: view.version, operations }),
    { code: "invalid-request" },
  );
  view = await f.c.definitions.patch("test", "shop", {
    expectedVersion: view.version,
    displayName: "New store",
  });
  const repaired = Object.fromEntries(
    provider.operations.map((operation) => [
      operation.name,
      { contractMajor: 1, enabled: true, options: { ...options, apiBase: newBase } },
    ]),
  );
  view = await f.c.definitions.patch("test", "shop", {
    expectedVersion: view.version,
    operations: repaired,
  });
  const configured = await f.c.definitions.get("shop");
  assert.ok(configured);
  assert.ok(view.operations);
  for (const operation of provider.operations)
    assert.equal(
      f.c.definitions.extensions.resolve(
        operation.name,
        view.operations[operation.name]!,
        configured,
      ).ready,
      true,
    );
  // Model a legacy enabled binding after an operator reattached its retained options.
  const row = await f.db
    .selectFrom("definitions")
    .select("configuration")
    .where("id", "=", "shop")
    .executeTakeFirstOrThrow();
  await f.db
    .updateTable("definitions")
    .set({ configuration: JSON.stringify({ ...row.configuration, operations }) })
    .where("id", "=", "shop")
    .execute();
  await f.c.definitions.current({ force: true });
  const discovery = await (await f.call("/v1/discovery", { bearer: f.app.bearer })).json();
  for (const operation of discovery.providers[0].operations) {
    assert.equal(operation.state, "unavailable");
    assert.equal(operation.reason, "definition-requirements");
    const response = await f.call(`/v1/capabilities/shop/${operation.name}`, {
      bearer: f.app.bearer,
      body: { input: provider.operations.find((item) => item.name === operation.name)!.example },
    });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.upstream, "not-sent");
  }
  view = await f.c.definitions.patch("test", "shop", {
    expectedVersion: view.version,
    displayName: "Repairable store",
  });
  await f.c.definitions.patch("test", "shop", { expectedVersion: view.version, operations: {} });
});
