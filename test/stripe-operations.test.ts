import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/stripe.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import type { ProviderResponse } from "../src/extensions/provider.ts";
import { stripeApiVersion, stripeProvider } from "../src/extensions/stripe/operations.ts";

const response = (
  data: unknown,
  status = 200,
  headers: [string, string][] = [],
): ProviderResponse => ({ status, headers, body: Readable.from([JSON.stringify(data)]) });
function operation(name: string) {
  const value = stripeProvider.operations.find((entry) => entry.name === `stripe.${name}`);
  assert.ok(value, name);
  return value;
}
const samples = [
  [
    "customers",
    "customers",
    {
      id: "cus_one",
      object: "customer",
      currency: "usd",
      balance: -100,
      email: "viewer@example.invalid",
    },
  ],
  [
    "invoices",
    "invoices",
    {
      id: "in_one",
      object: "invoice",
      currency: "usd",
      total: 1099,
      status: "paid",
      customer: "cus_one",
      parent: {
        type: "subscription_details",
        subscription_details: { subscription: "sub_one", metadata: { secret: "hidden" } },
      },
    },
  ],
  [
    "subscriptions",
    "subscriptions",
    {
      id: "sub_one",
      object: "subscription",
      customer: "cus_one",
      currency: "usd",
      status: "active",
    },
  ],
  [
    "charges",
    "charges",
    {
      id: "ch_one",
      object: "charge",
      amount: 1099,
      currency: "usd",
      paid: true,
    },
  ],
  [
    "charges",
    "charges",
    {
      id: "py_one",
      object: "charge",
      amount: 1099,
      currency: "usd",
      paid: true,
    },
  ],
  [
    "payment-intents",
    "payment_intents",
    {
      id: "pi_one",
      object: "payment_intent",
      amount: 1099,
      currency: "usd",
      status: "succeeded",
      latest_charge: { id: "ch_one", receipt_url: "hidden" },
    },
  ],
  [
    "balance-transactions",
    "balance_transactions",
    {
      id: "txn_one",
      object: "balance_transaction",
      amount: -400,
      fee: 25,
      net: -425,
      currency: "usd",
      reporting_category: "transfer",
      fee_details: [{ amount: 25, currency: "usd", type: "stripe_fee", description: "hidden" }],
    },
  ],
  [
    "payouts",
    "payouts",
    { id: "po_one", object: "payout", amount: 2000, currency: "usd", status: "paid" },
  ],
  ["products", "products", { id: "prod_one", object: "product", name: "Plan", active: true }],
  [
    "prices",
    "prices",
    {
      id: "price_one",
      object: "price",
      currency: "usd",
      unit_amount: 1099,
      unit_amount_decimal: "1099.125",
      product: { id: "prod_one", secret: "hidden" },
    },
  ],
] as const;

test("Stripe reporting descriptors install with scoped static template and exact read-only input contracts", () => {
  assert.doesNotThrow(() => loadCatalog([template]));
  assert.doesNotThrow(() => new Extensions({ providerPackages: [stripeProvider] }));
  assert.equal(stripeProvider.operations.length, 18);
  assert.equal(template.definition.authentication.method, "static");
  assert.deepEqual(template.definition.apiHosts, ["https://api.stripe.com"]);
  assert.equal(stripeApiVersion, "2026-11-18.endive");
  for (const method of stripeProvider.operations) {
    assert.equal(method.input.safeParse(method.example).success, true);
    for (const key of [
      "token",
      "api_key",
      "headers",
      "url",
      "host",
      "expand",
      "stripeAccount",
      "context",
    ])
      assert.equal(
        method.input.safeParse({ ...(method.example as object), [key]: "override" }).success,
        false,
        `${method.name}.${key}`,
      );
    assert.equal(method.options.safeParse({ stripeAccount: "acct_allowed" }).success, true);
    for (const value of [
      { stripeAccount: "acct_x\r\nStripe-Context: other" },
      { stripeContext: "acct_other" },
      { stripeVersion: "other" },
      { token: "secret" },
    ])
      assert.equal(method.options.safeParse(value).success, false);
  }
  assert.equal(
    operation("charges.list").input.safeParse({ starting_after: "ch_one", ending_before: "ch_two" })
      .success,
    false,
  );
  assert.equal(
    operation("charges.list").input.safeParse({ starting_after: "https://evil.invalid/cursor" })
      .success,
    false,
  );
  assert.equal(
    operation("charges.list").input.safeParse({
      starting_after: "pi_wrongresource",
    }).success,
    false,
  );
  for (const cursor of ["starting_after", "ending_before"])
    assert.ok(operation("charges.list").input.safeParse({ [cursor]: "py_one" }).success);
  assert.equal(operation("payment-intents.get").input.safeParse({ id: "py_one" }).success, false);
  assert.equal(operation("charges.list").input.safeParse({ limit: 101 }).success, false);
  assert.equal(operation("charges.get").input.safeParse({ id: "ch_one/../other" }).success, false);
});

test("Stripe fixed GET paths and version headers return only allowlisted reports, dropping financial URLs and credentials", async () => {
  for (const [name, path, sample] of samples) {
    for (const list of [true, false]) {
      const method = operation(`${name}.${list ? "list" : "get"}`);
      const sensitive = {
        ...sample,
        client_secret: "hidden",
        hosted_invoice_url: "hidden",
        invoice_pdf: "hidden",
        receipt_url: "hidden",
        receipt_email: "hidden",
        metadata: { token: "hidden" },
        confirmation_secret: { client_secret: "hidden" },
        next_action: { redirect_to_url: { url: "hidden" } },
        billing_details: { address: "hidden" },
        payment_method_details: { card: { number: "hidden" } },
      };
      let count = 0;
      const result = await method.run({
        input: method.input.parse(list ? { limit: 10 } : { id: sample.id }),
        options: { stripeAccount: "acct_allowed" },
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request(request) {
            count++;
            assert.equal(request.host, "https://api.stripe.com");
            assert.equal(request.path, `/v1/${path}${list ? "?limit=10" : `/${sample.id}`}`);
            assert.equal(request.method, "GET");
            assert.equal(request.body, undefined);
            assert.deepEqual(Object.fromEntries(request.headers ?? []), {
              accept: "application/json",
              "stripe-version": stripeApiVersion,
              "stripe-account": "acct_allowed",
            });
            return response(
              list
                ? { object: "list", has_more: true, url: "hidden", data: [sensitive] }
                : sensitive,
            );
          },
        },
      });
      assert.equal(JSON.stringify(result).includes("hidden"), false, method.name);
      assert.equal(method.output.safeParse(result).success, true);
      const row = (list ? (result as { data: unknown[] }).data[0] : result) as {
        id: string;
        amount?: number;
        currency?: string;
      };
      assert.equal(row.id, sample.id);
      if ("amount" in sample) assert.equal(row.amount, sample.amount);
      if ("currency" in sample) assert.equal(row.currency, sample.currency);
      assert.equal(count, 1);
    }
  }
});

test("Stripe query encoding preserves typed ranges, arrays, false values and explicit cursor direction", async () => {
  const method = operation("prices.list");
  const input = method.input.parse({
    limit: 50,
    active: false,
    currency: "jpy",
    created: { gte: 100, lt: 200 },
    ending_before: "price_cursor",
    product: "prod_one",
    lookup_keys: ["plan_a", "plan_b"],
    recurring: { interval: "month", usage_type: "licensed" },
  });
  await method.run({
    input,
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        const url = new URL(request.path, "https://api.stripe.com");
        assert.deepEqual(Object.fromEntries(url.searchParams), {
          limit: "50",
          ending_before: "price_cursor",
          "created[gte]": "100",
          "created[lt]": "200",
          active: "false",
          currency: "jpy",
          product: "prod_one",
          "lookup_keys[]": "plan_b",
          "recurring[interval]": "month",
          "recurring[usage_type]": "licensed",
        });
        assert.deepEqual(url.searchParams.getAll("lookup_keys[]"), ["plan_a", "plan_b"]);
        assert.equal(
          request.headers?.some(([key]) => key === "stripe-account" || key === "stripe-context"),
          false,
        );
        return response({ object: "list", data: [], has_more: false });
      },
    },
  });
});

test("Stripe product reporting supports merchant-supplied IDs without allowing URL or path destinations", async () => {
  const method = operation("products.get");
  const input = method.input.parse({ id: "catalog/gold plan" });
  const result = await method.run({
    input,
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        assert.equal(request.path, "/v1/products/catalog%2Fgold%20plan");
        return response({
          id: "catalog/gold plan",
          object: "product",
          name: "Gold plan",
          active: true,
        });
      },
    },
  });
  assert.equal((result as { id: string }).id, "catalog/gold plan");
  assert.equal(
    operation("products.list").input.safeParse({ starting_after: "catalog/gold plan" }).success,
    true,
  );
  for (const value of ["..", ".", "catalog/../other", "https://evil.invalid", "value\r\nother"])
    assert.equal(method.input.safeParse({ id: value }).success, false);
});

test("Stripe subscription nested prices remain reporting projections with native decimal minor units", async () => {
  const method = operation("subscriptions.get");
  const price = {
    id: "price_one",
    object: "price",
    currency: "usd",
    unit_amount: null,
    unit_amount_decimal: "0.125",
    recurring: { interval: "month", interval_count: 1, client_secret: "hidden" },
    metadata: { key: "hidden" },
  };
  const result = await method.run({
    input: { id: "sub_one" },
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response({
          id: "sub_one",
          object: "subscription",
          customer: "cus_one",
          currency: "usd",
          status: "active",
          latest_invoice: { id: "in_one", hosted_invoice_url: "hidden" },
          items: {
            object: "list",
            has_more: true,
            url: "hidden",
            data: [
              {
                id: "si_one",
                object: "subscription_item",
                quantity: 3,
                current_period_start: 100,
                current_period_end: 200,
                price,
                metadata: { key: "hidden" },
              },
            ],
          },
        });
      },
    },
  });
  assert.equal(JSON.stringify(result).includes("hidden"), false);
  const value = result as {
    items: {
      has_more: boolean;
      data: { price: { unit_amount_decimal: string } }[];
    };
  };
  assert.equal(value.items.has_more, true);
  assert.equal(value.items.data[0]?.price.unit_amount_decimal, "0.125");
});

test("Stripe known throttling differs from headerless busy responses and never retries or reveals diagnostics", async () => {
  for (const [headers, code, hint] of [
    [
      [
        ["Stripe-Rate-Limited-Reason", "endpoint-rate"],
        ["Retry-After", "4"],
      ],
      "stripe-rate-limited",
      4,
    ],
    [[["Stripe-Rate-Limited-Reason", "global-concurrency"]], "stripe-rate-limited", undefined],
    [[], "stripe-busy", undefined],
    [
      [
        ["Stripe-Rate-Limited-Reason", "unknown-secret"],
        ["Retry-After", "bad-secret"],
      ],
      "stripe-busy",
      undefined,
    ],
  ] as [Array<[string, string]>, string, number | undefined][]) {
    let calls = 0;
    await assert.rejects(
      operation("charges.list").run({
        input: {},
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return response({ error: { message: "secret account" } }, 429, headers);
          },
        },
      }),
      (error: unknown) => {
        assert.equal((error as { code: string }).code, code);
        assert.equal((error as { retryAfterSeconds?: number }).retryAfterSeconds, hint);
        assert.doesNotMatch((error as Error).message, /secret/);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
  await assert.rejects(
    operation("charges.get").run({
      input: { id: "ch_one" },
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response({ error: { message: "secret" } }, 403);
        },
      },
    }),
    { code: "stripe-http-error" },
  );
  await assert.rejects(
    operation("charges.get").run({
      input: { id: "ch_one" },
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response({ wrong: true });
        },
      },
    }),
    { code: "stripe-invalid-response" },
  );
});
