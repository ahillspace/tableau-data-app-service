import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { oecdProvider } from "../src/extensions/oecd/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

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

test("OECD HTTP accepts real matching calendar periods and rejects invalid windows before dispatch", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [oecdProvider]);
  t.after(() => f.close());
  const created = await f.call("/v1/admin/definitions", {
    body: {
      id: "oecd",
      displayName: "OECD",
      ownership: "shared",
      authentication: { method: "none" },
      credentialPlacement: { kind: "bearer" },
      apiHosts: ["https://sdmx.oecd.org/public/rest"],
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: { "oecd.data.query": { enabled: true, contractMajor: 1, options } },
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const sent: URL[] = [];
  let observationPeriod = "2025-01";
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "sdmx.oecd.org") return original(url, init);
    sent.push(url);
    return {
      status: 200,
      headers: [],
      body: Readable.from([
        JSON.stringify({
          data: {
            dataSets: [{ observations: { "0:0": [12.5] } }],
            structure: {
              dimensions: {
                observation: [
                  dictionary("FREQ", ["M"]),
                  dictionary("TIME_PERIOD", [observationPeriod]),
                ],
              },
              attributes: { observation: [] },
            },
          },
        }),
      ]),
    };
  });
  const query = (startPeriod: string, endPeriod: string) =>
    f.call("/v1/capabilities/oecd/oecd.data.query", {
      bearer: f.app.bearer,
      body: { input: { dimensions: [["M"]], startPeriod, endPeriod } },
    });
  for (const [start, end] of [
    ["2025-00", "2025-01"],
    ["2025-12", "2025-13"],
    ["2025-01", "2025-Q1"],
    ["2024-Q1", "2025-01"],
    ["2025", "2025-01"],
    ["2024-01", "2025"],
    ["2025", "2025-Q1"],
    ["2024-Q1", "2025"],
    ["2025-Q5", "2025-Q5"],
    ["2025", "2024"],
    ["2025-02", "2025-01"],
    ["2025-Q2", "2025-Q1"],
    ["2020", "2025"],
    ["2020-01", "2025-01"],
    ["2020-Q1", "2025-Q1"],
  ] as const) {
    const response = await query(start, end);
    assert.equal(response.status, 400, await response.clone().text());
    assert.equal((await response.json()).error.code, "invalid-request");
    assert.equal(sent.length, 0);
  }
  const periods = [
    ...Array.from({ length: 12 }, (_, n) => `2025-${String(n + 1).padStart(2, "0")}`),
    ...Array.from({ length: 4 }, (_, n) => `2025-Q${n + 1}`),
    "2025",
  ];
  const valid = periods.map((period) => [period, period]);
  valid.push(["2021", "2025"], ["2021-01", "2025-12"], ["2021-Q1", "2025-Q4"]);
  for (const [start, end] of valid) {
    observationPeriod = start!;
    const response = await query(start!, end!);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).result.observations[0].dimensions.TIME_PERIOD, start);
    assert.equal(sent.at(-1)!.searchParams.get("startPeriod"), start);
    assert.equal(sent.at(-1)!.searchParams.get("endPeriod"), end);
  }
  assert.equal(sent.length, valid.length);
  observationPeriod = "2025-12";
  const outside = await query("2025-01", "2025-03");
  assert.equal(outside.status, 502, await outside.clone().text());
  assert.equal((await outside.json()).error.code, "provider-invalid-response");
});
