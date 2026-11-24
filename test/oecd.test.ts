import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { oecdProvider } from "../src/extensions/oecd/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = { agency: "OECD.SDD.NAD", dataflow: "DSD_NAAG@DF_NAAG_I" };
const dictionary = (id: string, ids: string[]) => ({
  id,
  values: ids.map((id) => ({ id, name: id })),
});
const fixture = {
  data: {
    dataSets: [{ observations: { "0:0:0:0:0:0": [12.5, 0, null] } }],
    structure: {
      dimensions: {
        observation: [
          dictionary("FREQ", ["A"]),
          dictionary("REF_AREA", ["BRA"]),
          dictionary("MEASURE", ["B1GQ_R_GR"]),
          dictionary("UNIT_MEASURE", ["PC"]),
          dictionary("CHAPTER", ["NAAG_I"]),
          dictionary("TIME_PERIOD", ["2023"]),
        ],
      },
      attributes: {
        observation: [dictionary("UNIT_MULT", ["9"]), dictionary("OBS_STATUS", ["P"])],
      },
    },
  },
};
async function call(n: number, body: unknown, status = 200) {
  const op = oecdProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(op.example),
    options: op.options.parse(options),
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
test("OECD registered anonymous exact-base template and fixed flow metadata projection", async () => {
  new Extensions({ providerPackages: [oecdProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/oecd.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const { output, request } = await call(0, {
    data: {
      dataflows: [
        {
          id: options.dataflow,
          agencyID: options.agency,
          version: "1.0",
          annotations: [{ type: "NonProductionDataflow", text: "true" }],
          links: [{ uri: "https://untrusted.test" }],
        },
      ],
    },
  });
  assert.ok(request?.path.includes("format=json-structure-2.0.0"));
  assert.ok(!JSON.stringify(output).includes("untrusted.test"));
  assert.ok(JSON.stringify(output).includes("NonProductionDataflow"));
});
test("OECD typed dimension keys and decoded observation/attribute indexes preserve units and null", async () => {
  const { output, request } = await call(1, fixture);
  assert.equal(request?.host, "https://sdmx.oecd.org/public/rest");
  assert.ok(
    request?.path.startsWith("/data/OECD.SDD.NAD,DSD_NAAG@DF_NAAG_I/A.BRA.B1GQ_R_GR.PC.NAAG_I?"),
  );
  assert.ok(request?.path.includes("dimensionAtObservation=AllDimensions"));
  assert.deepEqual((output as { observations: unknown[] }).observations, [
    {
      dimensions: {
        FREQ: "A",
        REF_AREA: "BRA",
        MEASURE: "B1GQ_R_GR",
        UNIT_MEASURE: "PC",
        CHAPTER: "NAAG_I",
        TIME_PERIOD: "2023",
      },
      value: 12.5,
      attributes: { UNIT_MULT: "9", OBS_STATUS: null },
    },
  ]);
});
test("OECD refuses invalid dictionary references, unbounded keys/time, unsupported response and HTTP errors", async () => {
  const broken = structuredClone(fixture);
  broken.data.dataSets[0]!.observations["0:0:0:0:0:0"] = [1, 99, null];
  await assert.rejects(call(1, broken), { code: "provider-invalid-response" });
  assert.throws(() =>
    oecdProvider.operations[1]!.input.parse({
      dimensions: [[]],
      startPeriod: "2023",
      endPeriod: "2023",
    }),
  );
  assert.throws(() =>
    oecdProvider.operations[1]!.input.parse({
      dimensions: [["A"]],
      startPeriod: "2010",
      endPeriod: "2020",
    }),
  );
  await assert.rejects(call(1, {}, 429), { code: "provider-rate-limited" });
  await assert.rejects(call(1, {}), { code: "provider-invalid-response" });
});
