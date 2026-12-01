import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { secedgarProvider as provider } from "../src/extensions/sec-edgar/operations.ts";

const options = { applicationName: "SyntheticFixture", contactEmail: "fixture@example.invalid" };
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
    options: op.options.parse(options),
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
const recent = {
  accessionNumber: ["0000320193-25-000001"],
  filingDate: ["2025-01-01"],
  reportDate: ["2024-12-31"],
  form: ["10-Q"],
  primaryDocument: ["report.htm"],
};
test("SEC public definition, discovery, declared contact and aligned filing columns", async () => {
  const registry = new Extensions({ providerPackages: [provider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/sec-edgar.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const definition = {
    ...definitionTemplateSchema.parse(t.definition),
    id: "sec-public",
    version: 1,
    generation: 1,
  } as ConnectionDefinition;
  for (const operation of provider.operations) {
    const binding = { contractMajor: 1, enabled: true, options };
    assert.ok(registry.resolve(operation.name, binding, definition).ready);
    assert.deepEqual(
      registry.validateBindings({ ...definition, operations: { [operation.name]: binding } })
        .errors,
      [],
    );
    assert.equal(operation.requirements?.connection, false);
  }
  const { output, request } = await call(0, {
    cik: "0000320193",
    name: "Fixture",
    tickers: ["FIX"],
    exchanges: ["Test"],
    filings: { recent, files: [] },
  });
  assert.equal(request?.path, "/submissions/CIK0000320193.json");
  assert.deepEqual(request?.headers?.[0], [
    "user-agent",
    "SyntheticFixture fixture@example.invalid",
  ]);
  assert.equal((output as { total: number }).total, 1);
  await assert.rejects(
    call(0, {
      cik: 320193,
      name: "Fixture",
      tickers: [],
      exchanges: [],
      filings: { recent: { ...recent, form: [] }, files: [] },
    }),
    { code: "provider-invalid-response" },
  );
  assert.throws(() =>
    provider.operations[0]!.options.parse({ ...options, applicationName: "Bad\r\nHeader" }),
  );
  assert.throws(() =>
    provider.operations[1]!.input.parse({
      cik: "320193",
      fileName: "CIK0000000001-submissions-001.json",
    }),
  );
});
test("SEC supplemental page and exact XBRL units preserve filing context", async () => {
  assert.equal(
    (await call(1, recent)).request?.path,
    "/submissions/CIK0000320193-submissions-001.json",
  );
  const fact = {
    start: "2024-10-01",
    end: "2024-12-31",
    val: 2.1,
    accn: "0000320193-25-000001",
    form: "10-Q",
    filed: "2025-01-01",
    fy: 2025,
    fp: "Q1",
    frame: "CY2024Q4",
  };
  const body = {
    cik: 320193,
    taxonomy: "us-gaap",
    tag: "EarningsPerShareBasic",
    label: "EPS",
    units: { "USD/shares": [fact], USD: [{ ...fact, val: 100 }] },
  };
  const { output, request } = await call(2, body);
  assert.equal(
    request?.path,
    "/api/xbrl/companyconcept/CIK0000320193/us-gaap/EarningsPerShareBasic.json",
  );
  assert.deepEqual((output as { results: unknown[] }).results, [fact]);
  assert.equal(
    (
      await call(2, body, {
        ...(provider.operations[2]!.example as Record<string, unknown>),
        unit: "EUR",
      })
    ).output.unitNotFound,
    true,
  );
  await assert.rejects(call(2, { ...body, cik: 1 }), { code: "provider-invalid-response" });
});
test("SEC frames preserve calendar/entity/accession context and fail on mismatches/HTTP", async () => {
  const body = {
    taxonomy: "us-gaap",
    tag: "Assets",
    ccp: "CY2025Q1I",
    uom: "USD",
    pts: 1,
    data: [
      {
        accn: "0000320193-25-000001",
        cik: 320193,
        entityName: "Fixture",
        loc: "US-CA",
        end: "2025-03-31",
        val: 100,
      },
    ],
  };
  assert.equal((await call(3, body)).output.total, 1);
  await assert.rejects(call(3, { ...body, uom: "EUR" }), { code: "provider-invalid-response" });
  await assert.rejects(call(3, {}, undefined, 429), { code: "provider-rate-limited" });
});
