import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { treasuryProvider } from "../src/extensions/treasury/operations.ts";

const meta = {
  count: 1,
  labels: {},
  dataTypes: {},
  dataFormats: {},
  "total-count": 2,
  "total-pages": 2,
};
async function call(n: number, body: unknown, status = 200) {
  const op = treasuryProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(op.example),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return { output, request };
}
test("Treasury registers anonymous template and fixed debt/rate paths with numeric paging not links", async () => {
  new Extensions({ providerPackages: [treasuryProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/treasury.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const fixtures = [
    {
      record_date: "2025-01-02",
      tot_pub_debt_out_amt: "36169957618760.21",
      debt_held_public_amt: "1.01",
      intragov_hold_amt: "2.02",
    },
    {
      record_date: "2025-03-31",
      country_currency_desc: "Canada-Dollar",
      exchange_rate: "1.438",
      effective_date: "2025-03-31",
    },
  ];
  for (let n = 0; n < 2; n++) {
    const { output, request } = await call(n, {
      data: [fixtures[n]],
      meta,
      links: { next: "https://untrusted.test" },
    });
    assert.equal(request?.method, "GET");
    assert.equal(request?.host, "https://api.fiscaldata.treasury.gov/services/api/fiscal_service");
    const q = new URL(request!.path, request!.host).searchParams;
    assert.equal(q.get("page[number]"), "1");
    assert.ok(q.get("filter")?.includes("record_date:gte:2025-01-01"));
    if (n) assert.ok(q.get("filter")?.includes("country_currency_desc:eq:Canada-Dollar"));
    assert.equal((output as { nextPage: number }).nextPage, 2);
    assert.ok(!JSON.stringify(output).includes("untrusted.test"));
  }
});
test("Treasury bounded date windows, filter delimiters, count consistency and rate limits", async () => {
  assert.throws(() =>
    treasuryProvider.operations[0]!.input.parse({ startDate: "2020-01-01", endDate: "2025-01-01" }),
  );
  assert.throws(() =>
    treasuryProvider.operations[1]!.input.parse({
      startDate: "2025-01-01",
      endDate: "2025-01-01",
      countryCurrency: "Canada-Dollar,other:eq:x",
    }),
  );
  await assert.rejects(call(0, { data: [], meta }), { code: "provider-invalid-response" });
  await assert.rejects(call(0, {}, 429), { code: "provider-rate-limited" });
});
