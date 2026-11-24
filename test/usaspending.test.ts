import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { usaspendingProvider as provider } from "../src/extensions/usaspending/operations.ts";

async function call(
  index: number,
  body: unknown,
  input: unknown = provider.operations[index]!.example,
  status = 200,
) {
  const op = provider.operations[index]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(input),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return { output: op.output.parse(output) as Record<string, unknown>, request };
}
test("USAspending discovery and one bounded prime award page, no recipient details", async () => {
  new Extensions({ providerPackages: [provider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/usaspending.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const body = {
    spending_level: "awards",
    limit: 25,
    results: [{ internal_id: 1, "Award ID": "FIX", "Award Amount": 123.45 }],
    page_metadata: { page: 1, hasNext: true },
    messages: ["Provisional fixture"],
  };
  const { output, request } = await call(0, body);
  assert.equal(output.nextPage, 2);
  const sent = JSON.parse(request!.body as string);
  assert.equal(request?.method, "POST");
  assert.equal(sent.spending_level, "awards");
  assert.equal(sent.subawards, undefined);
  assert.ok(!sent.fields.includes("Recipient Name"));
  assert.deepEqual(sent.filters.time_period, [
    { start_date: "2025-01-01", end_date: "2025-01-31" },
  ]);
  await assert.rejects(call(0, { ...body, page_metadata: { page: 2, hasNext: false } }), {
    code: "provider-invalid-response",
  });
  assert.throws(() =>
    provider.operations[0]!.input.parse({
      ...(provider.operations[0]!.example as Record<string, unknown>),
      endDate: "2026-12-31",
    }),
  );
});
test("USAspending transaction aggregation retains null outlays/warnings and rejects grain mismatch", async () => {
  const body = {
    group: "month",
    spending_level: "transactions",
    results: [
      {
        time_period: { fiscal_year: "2025", month: "1" },
        aggregated_amount: 12,
        total_outlays: null,
      },
    ],
    messages: ["Delayed"],
  };
  const { request, output } = await call(1, body);
  assert.equal(JSON.parse(request!.body as string).spending_level, "transactions");
  assert.equal((output.results as { total_outlays: number | null }[])[0]!.total_outlays, null);
  await assert.rejects(call(1, { ...body, group: "quarter" }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call(1, {}, undefined, 429), { code: "provider-rate-limited" });
});
test("USAspending agency explicit fiscal year and exact identity", async () => {
  const body = {
    fiscal_year: 2025,
    toptier_code: "020",
    name: "Treasury",
    abbreviation: "TREAS",
    agency_id: 456,
    subtier_agency_count: 15,
    messages: [],
  };
  assert.equal((await call(2, body)).request?.path, "/api/v2/agency/020/?fiscal_year=2025");
  await assert.rejects(call(2, { ...body, toptier_code: "080" }), {
    code: "provider-invalid-response",
  });
});
