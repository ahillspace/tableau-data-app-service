import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { censusProvider } from "../src/extensions/census/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const registered = new Extensions({ providerPackages: [censusProvider] });
const op = (name: string) => censusProvider.operations.find((x) => x.name === "census." + name)!;
const dataset = "2023/acs/acs5",
  variables = ["NAME", "B01003_001E"];
const example = {
  dataset,
  variables,
  geography: {
    kind: "hierarchy",
    for: { level: "tract", codes: "*" },
    in: [
      { level: "state", codes: ["01"] },
      { level: "county", codes: ["003"] },
    ],
  },
};
let request: ProviderRequest;
async function run(name: string, input: unknown, value: unknown, status = 200) {
  const o = op(name);
  return o.run({
    input: o.input.parse(input),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(value)]) };
      },
    },
  });
}
test("Census data requests preserve table headers, geographic leading zeros, nulls, estimate annotations and parent predicates", async () => {
  assert.equal(registered.packageContract("census")?.operations.length, 6);
  assert.deepEqual(op("observations.query").requirements?.authentication, ["static"]);
  const header = [...variables, "state", "county", "tract"];
  const rows = [
    ["Census Tract 1", "-666666666", "01", "003", "000100"],
    ["Census Tract 2", null, "01", "003", "000200"],
  ];
  assert.deepEqual(
    await run(
      "observations.query",
      { ...example, predicates: [{ name: "time", value: "from 2020 to 2023" }] },
      [header, ...rows],
    ),
    { status: "ok", columns: header, rows },
  );
  const url = new URL(request.path, request.host);
  assert.equal(url.href.split("?")[0], "https://api.census.gov/data/2023/acs/acs5");
  assert.equal(url.searchParams.get("get"), "NAME,B01003_001E");
  assert.equal(url.searchParams.get("for"), "tract:*");
  assert.equal(url.searchParams.get("in"), "state:01 county:003");
  assert.equal(url.searchParams.get("time"), "from 2020 to 2023");
  assert.equal(url.searchParams.has("key"), false);
  const geo = { kind: "ucgid", ids: ["0400000US01", "0400000US02"] };
  await run("observations.query", { ...example, geography: geo }, [header]);
  const ids = new URL(request.path, request.host).searchParams;
  assert.equal(ids.get("ucgid"), geo.ids.join(","));
  assert.equal(ids.has("for"), false);
});
test("Census distinguishes an empty data response and rejects missing columns, wrong-width rows, alternate formats and path escapes", async () => {
  assert.deepEqual(await run("observations.query", example, null, 204), {
    status: "no-data",
    columns: [],
    rows: [],
  });
  for (const value of [[["NAME"], ["Only a name"]], [variables, ["Only a name"]], "Missing Key"])
    await assert.rejects(run("observations.query", example, value), {
      code: "provider-invalid-response",
    });
  for (const change of [
    { dataset: "2023/../variables.json" },
    { dataset: "https://external.invalid" },
    { variables: ["NAME", "NAME"] },
    { variables: Array.from({ length: 51 }, (_, i) => "V" + i) },
    { predicates: [{ name: "KEY", value: "caller key" }] },
    { predicates: [{ name: "callback", value: "fn" }] },
  ])
    assert.ok(!op("observations.query").input.safeParse({ ...example, ...change }).success);
});
test("Census metadata is independently accessible and keeps geographic prerequisites and variable semantics", async () => {
  const datasetInfo = { c_vintage: 2023, c_dataset: ["acs", "acs5"], title: "ACS 5-Year" };
  assert.deepEqual(
    await run(
      "datasets.list",
      { vintage: 2023 },
      { dataset: [{ ...datasetInfo, contactPoint: { fn: "example" } }] },
    ),
    { dataset: [datasetInfo] },
  );
  assert.equal(request.path, "/data/2023.json");
  const level = {
    name: "tract",
    geoLevelDisplay: "140",
    requires: ["state", "county"],
    wildcard: ["county"],
  };
  assert.deepEqual(await run("geographies.list", { dataset }, { fips: [level] }), {
    fips: [level],
  });
  const variable = {
    name: "B01003_001E",
    label: "Estimate!!Total",
    group: "B01003",
    predicateType: "int",
    attributes: "B01003_001M",
  };
  assert.deepEqual(
    await run("variables.get", { dataset, variable: variable.name }, variable),
    variable,
  );
  assert.equal(request.path, "/data/2023/acs/acs5/variables/B01003_001E.json");
  await assert.rejects(run("variables.get", { dataset, variable: "UNKNOWN" }, null, 404), {
    upstreamStatus: 404,
  });
});
