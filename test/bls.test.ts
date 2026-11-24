import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { blsProvider } from "../src/extensions/bls/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const op = blsProvider.operations[0]!;
async function call(body: unknown, status = 200, input: unknown = op.example) {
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
  return { output, request };
}
const series = {
  seriesID: "LNS14000000",
  data: [
    {
      year: "2025",
      period: "M01",
      periodName: "January",
      value: "4.0",
      footnotes: [{ code: "P", text: "Preliminary." }],
    },
  ],
};
test("BLS anonymous template and POST year bounds preserve values/periods/footnotes", async () => {
  new Extensions({ providerPackages: [blsProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/bls.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.authentication.method, "none");
  const { output, request } = await call({
    status: "REQUEST_SUCCEEDED",
    message: [],
    Results: { series: [series] },
  });
  assert.equal(request?.method, "POST");
  assert.equal(request?.path, "/publicAPI/v1/timeseries/data/");
  assert.deepEqual(JSON.parse(request!.body as string), {
    seriesid: ["LNS14000000"],
    startyear: "2025",
    endyear: "2025",
  });
  assert.equal((output as { incomplete: boolean }).incomplete, false);
  assert.ok(JSON.stringify(output).includes("Preliminary."));
});
test("BLS successful envelope with missing/empty series/messages exposes incompleteness", async () => {
  const { output } = await call({
    status: "REQUEST_SUCCEEDED",
    message: ["Invalid Series"],
    Results: { series: [{ seriesID: series.seriesID, data: [] }] },
  });
  assert.deepEqual((output as { unresolvedSeriesIds: string[] }).unresolvedSeriesIds, [
    series.seriesID,
  ]);
  assert.equal((output as { incomplete: boolean }).incomplete, true);
});
test("BLS rejects invalid limits, rejected envelopes, unexpected series and HTTP429", async () => {
  assert.throws(() =>
    op.input.parse({ seriesIds: [series.seriesID], startYear: 2010, endYear: 2020 }),
  );
  assert.throws(() => op.input.parse({ seriesIds: ["lowercase"], startYear: 2025, endYear: 2025 }));
  for (const body of [
    { status: "REQUEST_FAILED", message: [], Results: { series: [] } },
    {
      status: "REQUEST_SUCCEEDED",
      message: [],
      Results: { series: [{ ...series, seriesID: "OTHER" }] },
    },
  ])
    await assert.rejects(call(body), { code: "provider-invalid-response" });
  await assert.rejects(call({}, 429), { code: "provider-rate-limited" });
});
