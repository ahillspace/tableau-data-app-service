import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { squareProvider, squareVersion } from "../src/extensions/square/operations.ts";

async function call(n: number, body: unknown, status = 200) {
  const op = squareProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(op.example),
    options: op.options.parse({ environment: "sandbox", locationId: "LOC1" }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  op.output.parse(output);
  return { output, request };
}
test("Square separate environment templates and five current read-only wire contracts", async () => {
  new Extensions({ providerPackages: [squareProvider] });
  for (const n of ["square", "square-sandbox"]) {
    const t = JSON.parse(
      readFileSync(new URL(`../src/catalog/templates/${n}.json`, import.meta.url), "utf8"),
    );
    assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
    assert.equal(t.definition.apiHosts.length, 1);
  }
  const fixtures = [
    { locations: [{ id: "LOC1", name: "Store", address: { address_line_1: "omit" } }] },
    {
      objects: [
        {
          id: "ITEM",
          type: "ITEM",
          present_at_all_locations: false,
          present_at_location_ids: ["LOC1"],
          item_data: { name: "Product" },
        },
      ],
      cursor: "next",
    },
    {
      orders: [
        {
          id: "ORDER",
          location_id: "LOC1",
          total_money: { amount: 1000, currency: "USD" },
          customer_id: "omit",
          fulfillments: [{ shipment_details: { recipient: { email_address: "omit" } } }],
        },
      ],
    },
    {
      payments: [
        {
          id: "PAY",
          location_id: "LOC1",
          amount_money: { amount: 1000, currency: "USD" },
          card_details: { card: { last_4: "omit" } },
        },
      ],
    },
    {
      refunds: [
        {
          id: "REF",
          payment_id: "PAY",
          location_id: "LOC1",
          amount_money: { amount: 100, currency: "USD" },
          reason: "omit",
        },
        {
          id: "UNLINKED",
          location_id: "LOC1",
          amount_money: { amount: 150, currency: "USD" },
        },
      ],
    },
  ];
  for (let n = 0; n < 5; n++) {
    const { output, request } = await call(n, fixtures[n]);
    assert.equal(request?.host, "https://connect.squareupsandbox.com");
    assert.ok(request?.headers?.some(([k, v]) => k === "Square-Version" && v === squareVersion));
    assert.ok(!JSON.stringify(output).includes("omit"));
    if (n === 4) {
      const { results } = output as { results: { id: string; payment_id?: string }[] };
      assert.deepEqual(
        results.map((refund) => refund.id),
        ["REF", "UNLINKED"],
      );
      assert.equal(results[0]!.payment_id, "PAY");
      assert.equal(Object.hasOwn(results[1]!, "payment_id"), false);
    }
    if (n === 2) {
      assert.equal(request?.method, "POST");
      const b = JSON.parse(request!.body as string);
      assert.deepEqual(b.location_ids, ["LOC1"]);
      assert.equal(b.query.sort.sort_field, "CREATED_AT");
    } else assert.equal(request?.method, "GET");
  }
});
test("Square preserves partial error codes, rejects location/unsafe-money mismatch and HTTP429", async () => {
  const { output } = await call(3, {
    payments: [{ id: "PAY", location_id: "LOC1" }],
    errors: [{ category: "API_ERROR", code: "INTERNAL_SERVER_ERROR", detail: "omit" }],
  });
  assert.deepEqual((output as { errors: unknown[] }).errors, [
    { category: "API_ERROR", code: "INTERNAL_SERVER_ERROR" },
  ]);
  await assert.rejects(call(3, { payments: [{ id: "PAY", location_id: "OTHER" }] }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(
    call(3, {
      payments: [
        {
          id: "PAY",
          location_id: "LOC1",
          amount_money: { amount: 9007199254740992, currency: "USD" },
        },
      ],
    }),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(call(3, {}, 429), { code: "provider-rate-limited" });
});
