import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { chargebeeProvider } from "../src/extensions/chargebee/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

async function call(n: number, body: unknown, status = 200) {
  const op = chargebeeProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse({ limit: 2, offset: "opaque+/==" }),
    options: op.options.parse({ apiBase: "https://fixture-test.chargebee.com/api/v2" }),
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
test("Chargebee raw key becomes Basic key-colon with exact replacement host", () => {
  new Extensions({ providerPackages: [chargebeeProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/chargebee.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.apiHosts[0], "https://tenant.invalid/api/v2");
  const r = { target: "/customers", headers: [] as [string, string][] };
  placeCredential(r, t.definition.credentialPlacement, {
    input: { kind: "token", value: "fixture-key" },
  });
  assert.deepEqual(r.headers, [
    ["authorization", `Basic ${Buffer.from("fixture-key:").toString("base64")}`],
  ]);
});
test("Chargebee four billing pages retain minor units/decimal strings and strip customer/card extras", async () => {
  const rows = [
    { customer: { id: "C", email: "omit" } },
    {
      subscription: {
        id: "S",
        customer_id: "C",
        status: "active",
        subscription_items: [
          { item_price_id: "P", unit_price_in_decimal: "1.234567890123456789", amount: 123 },
        ],
        card: { masked_number: "omit" },
      },
      customer: { email: "omit" },
    },
    {
      invoice: {
        id: "I",
        customer_id: "C",
        status: "paid",
        currency_code: "USD",
        total: 123,
        billing_address: { email: "omit" },
      },
    },
    {
      credit_note: {
        id: "CN",
        customer_id: "C",
        status: "refunded",
        type: "refundable",
        currency_code: "USD",
        total: 123,
      },
    },
  ];
  for (let n = 0; n < 4; n++) {
    const { output, request } = await call(n, { list: [rows[n]], next_offset: "next+/==" });
    assert.equal(request?.method, "GET");
    assert.equal(new URL(request!.path, request!.host).searchParams.get("offset"), "opaque+/==");
    assert.equal((output as { nextOffset: string }).nextOffset, "next+/==");
    assert.ok(!JSON.stringify(output).includes("omit"));
    if (n === 1) assert.ok(JSON.stringify(output).includes("1.234567890123456789"));
  }
});
test("Chargebee unsafe money, malformed envelopes, invalid hosts and rate limits", async () => {
  await assert.rejects(
    call(2, {
      list: [
        {
          invoice: {
            id: "I",
            customer_id: "C",
            status: "paid",
            currency_code: "USD",
            total: 9007199254740992,
          },
        },
      ],
    }),
    { code: "provider-invalid-response" },
  );
  assert.throws(() =>
    chargebeeProvider.operations[0]!.options.parse({ apiBase: "https://evil.test/api/v2" }),
  );
  await assert.rejects(call(0, {}), { code: "provider-invalid-response" });
  await assert.rejects(call(0, {}, 429), { code: "provider-rate-limited" });
});
