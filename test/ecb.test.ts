import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { ecbProvider } from "../src/extensions/ecb/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const op = ecbProvider.operations[0]!;
const dict = (id: string, value: string) => ({ id, values: [{ id: value, name: value }] });
const fixture = {
  header: { prepared: "2026-11-24T00:00:00Z" },
  structure: {
    dimensions: {
      series: [
        dict("FREQ", "D"),
        dict("CURRENCY", "USD"),
        dict("CURRENCY_DENOM", "EUR"),
        dict("EXR_TYPE", "SP00"),
        dict("EXR_SUFFIX", "A"),
      ],
      observation: [dict("TIME_PERIOD", "2025-01-02")],
    },
    attributes: { series: [dict("UNIT_MULT", "0")], observation: [dict("OBS_STATUS", "P")] },
  },
  dataSets: [{ series: { "0:0:0:0:0": { attributes: [0], observations: { "0": [1.0321, 0] } } } }],
};
async function call(body: unknown, status = 200) {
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
  op.output.parse(output);
  return { output, request };
}
test("ECB anonymous exact-base template and bounded EXR decoding preserves statuses/units", async () => {
  new Extensions({ providerPackages: [ecbProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/ecb.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const { output, request } = await call(fixture);
  assert.ok(request?.path.startsWith("/data/EXR/D.USD.EUR.SP00.A?"));
  assert.equal(request?.host, "https://data-api.ecb.europa.eu/service");
  assert.ok(JSON.stringify(output).includes('"OBS_STATUS":"P"'));
  assert.ok(JSON.stringify(output).includes('"value":1.0321'));
});
test("ECB rejects invalid indexes/currency/range and HTTP429", async () => {
  const bad = structuredClone(fixture);
  bad.dataSets[0]!.series["0:0:0:0:0"]!.observations["0"] = [1.03, 99];
  await assert.rejects(call(bad), { code: "provider-invalid-response" });
  assert.throws(() =>
    op.input.parse({ currencies: ["../USD"], startDate: "2025-01-01", endDate: "2025-01-02" }),
  );
  await assert.rejects(call({}, 429), { code: "provider-rate-limited" });
});
