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
test("USAspending award search rejects mixed groups before dispatch", async () => {
  const groups = [
    ["A", "B", "C", "D"],
    ["IDV_A", "IDV_B", "IDV_B_A", "IDV_B_B", "IDV_B_C", "IDV_C", "IDV_D", "IDV_E"],
    ["02", "03", "04", "05"],
    ["06", "10"],
    ["07", "08"],
    ["09", "11"],
  ];
  const op = provider.operations[0]!;
  for (const group of groups) {
    assert.ok(op.input.safeParse({ ...(op.example as object), awardTypeCodes: group }).success);
    for (const other of groups) {
      if (group === other) continue;
      let dispatched = false;
      await assert.rejects(async () => {
        const input = op.input.parse({
          ...(op.example as object),
          awardTypeCodes: [group[0], other[0]],
        });
        await op.run({
          input,
          options: {},
          signal: AbortSignal.timeout(1000),
          upstream: {
            async request() {
              dispatched = true;
              throw new Error("Unexpected dispatch");
            },
          },
        });
      });
      assert.equal(dispatched, false);
    }
  }
});
test("USAspending loan pages request and preserve loan amounts and issued dates", async () => {
  const row = {
    internal_id: 7,
    "Award ID": "LOAN",
    "Issued Date": "2025-01-07",
    "Loan Value": 500,
    "Subsidy Cost": 0,
    "Award Type": "Direct Loan",
    "Recipient Name": "Excluded fixture",
    "Awarding Agency": "Fixture agency",
    generated_internal_id: "LOAN_7",
  };
  const { request, output } = await call(
    0,
    {
      spending_level: "awards",
      limit: 1,
      results: [row],
      page_metadata: { page: 2, hasNext: true },
      messages: ["Loan fixture"],
    },
    {
      startDate: "2025-01-01",
      endDate: "2025-01-31",
      awardTypeCodes: ["07", "08"],
      page: 2,
      limit: 1,
    },
  );
  const sent = JSON.parse(request!.body as string);
  assert.equal(sent.sort, "Loan Value");
  assert.equal(sent.order, "desc");
  assert.deepEqual(sent.fields, [
    "Award ID",
    "Issued Date",
    "Loan Value",
    "Subsidy Cost",
    "Awarding Agency",
    "Awarding Sub Agency",
    "Award Type",
    "generated_internal_id",
  ]);
  assert.deepEqual(
    output.results,
    [{ ...row, "Recipient Name": undefined }].map(({ "Recipient Name": _, ...rest }) => rest),
  );
  assert.equal(output.nextPage, 3);
  assert.deepEqual(output.messages, ["Loan fixture"]);
  const nullable = await call(
    0,
    {
      spending_level: "awards",
      limit: 25,
      results: [{ internal_id: 8, "Issued Date": null, "Loan Value": null, "Subsidy Cost": null }],
      page_metadata: { page: 1000, hasNext: true },
    },
    { startDate: "2025-01-01", endDate: "2025-01-31", awardTypeCodes: ["08"], page: 1000 },
  );
  assert.deepEqual(nullable.output.results, [
    { internal_id: 8, "Issued Date": null, "Loan Value": null, "Subsidy Cost": null },
  ]);
  assert.equal(nullable.output.nextPage, null);
  assert.equal(nullable.output.pageLimitReached, true);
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
  const { request, output } = await call(1, body, {
    ...(provider.operations[1]!.example as object),
    awardTypeCodes: ["A", "IDV_A", "07", "02", "06", "09"],
  });
  assert.deepEqual(JSON.parse(request!.body as string).filters.award_type_codes, [
    "A",
    "IDV_A",
    "07",
    "02",
    "06",
    "09",
  ]);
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

for (const [category, awardTypeCodes, typeField, label] of [
  ["contracts", ["A", "B", "C", "D"], "Contract Award Type", "Delivery Order"],
  [
    "IDVs",
    ["IDV_A", "IDV_B_A"],
    "Contract Award Type",
    "GWAC Government Wide Acquisition Contract",
  ],
  ["grants", ["02", "03", "04", "05"], "Award Type", "Project Grant"],
  ["direct payments", ["06", "10"], "Award Type", "Direct Payment for Specified Use"],
  ["other assistance", ["09", "11"], "Award Type", "Insurance"],
] as const) {
  test(`USAspending ${category} request and preserve their native award type`, async () => {
    const unrelated = typeField === "Award Type" ? "Contract Award Type" : "Award Type";
    const { output, request } = await call(
      0,
      {
        spending_level: "awards",
        limit: 25,
        results: [
          {
            internal_id: 12,
            "Award ID": "FIXTURE",
            "Award Amount": 42,
            "Start Date": "2025-01-01",
            "End Date": null,
            "Awarding Agency": "Fixture agency",
            "Awarding Sub Agency": null,
            generated_internal_id: "FIXTURE_12",
            [typeField]: label,
            [unrelated]: null,
            "Recipient Name": "Excluded",
            recipient_location_address_line1: "Excluded",
          },
        ],
        page_metadata: { page: 1, hasNext: false },
      },
      { ...(provider.operations[0]!.example as object), awardTypeCodes },
    );
    const row = (output.results as Record<string, unknown>[])[0]!;
    assert.equal(row[typeField], label);
    assert.ok(row[unrelated] == null);
    assert.equal(row["Award Amount"], 42);
    assert.equal(row["Start Date"], "2025-01-01");
    assert.equal(row["Recipient Name"], undefined);
    assert.equal(row.recipient_location_address_line1, undefined);
    const sent = JSON.parse(request!.body as string);
    assert.equal(sent.sort, "Award Amount");
    assert.equal(sent.fields.includes(typeField), true);
    assert.equal(sent.fields.includes(unrelated), false);
    assert.equal(
      sent.fields.some((f: string) => /recipient/i.test(f)),
      false,
    );
    assert.equal(output.nextPage, null);
  });
}
