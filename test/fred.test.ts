import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/fred.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { fredProvider } from "../src/extensions/fred/operations.ts";
import { ServiceError } from "../src/platform/errors.ts";

const extensions = new Extensions({ providerPackages: [fredProvider] });
test("FRED operations retain observation strings and real-time dates with personal sealed query-key placement", async () => {
  const [preset] = loadCatalog([template]);
  assert.equal(preset?.definition.ownership, "personal");
  assert.equal(extensions.packageContract("fred")?.operations.length, 8);
  const op = fredProvider.operations.find((o) => o.name === "fred.series.observations")!;
  const q = {
    series_id: "GNPCA",
    observation_start: "2020-01-01",
    realtime_start: "2021-05-01",
    realtime_end: "2021-05-01",
    limit: 2,
    offset: 10,
  };
  const row = {
    realtime_start: "2021-05-01",
    realtime_end: "2021-05-01",
    date: "2020-01-01",
    value: ".",
  };
  const data = {
    count: 12,
    limit: 2,
    offset: 10,
    observations: [row, { ...row, value: "123.3000" }],
  };
  const result = await op.run({
    input: op.input.parse(q),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        assert.equal(r.host, "https://api.stlouisfed.org/fred");
        assert.equal(r.method, "GET");
        const u = new URL(r.path, "https://example.invalid");
        assert.equal(u.pathname, "/series/observations");
        assert.equal(u.searchParams.get("file_type"), "json");
        assert.equal(u.searchParams.get("api_key"), null);
        for (const [k, v] of Object.entries(q)) assert.equal(u.searchParams.get(k), String(v));
        const outgoing = { target: r.path, headers: r.headers ?? [] };
        placeCredential(outgoing, preset!.definition.credentialPlacement!, {
          input: { kind: "token", value: "synthetic-owner-key" },
        });
        assert.equal(
          new URL(outgoing.target, u).searchParams.get("api_key"),
          "synthetic-owner-key",
        );
        return { status: 200, headers: [], body: Readable.from([JSON.stringify(data)]) };
      },
    },
  });
  assert.deepEqual(result, data);
  assert.equal(JSON.stringify(result).includes("synthetic-owner-key"), false);
  assert.equal(op.input.safeParse({ ...q, api_key: "override" }).success, false);
  assert.equal(op.input.safeParse({ ...q, realtime_end: "2020-01-01" }).success, false);
  assert.equal(op.input.safeParse({ ...q, observation_start: "2020-02-31" }).success, false);
});
test("FRED preserves its series envelope and stops after a refused or malformed response", async () => {
  const op = fredProvider.operations.find((o) => o.name === "fred.series.search")!;
  const series = {
    id: "GNPCA",
    title: "Real Gross National Product",
    units: "Billions of Chained Dollars",
    frequency: "Annual",
  };
  const good = { count: 1, limit: 5, offset: 0, seriess: [series] };
  let calls = 0;
  const call = (status: number, data: unknown) =>
    op.run({
      input: op.input.parse({ search_text: "national product", limit: 5 }),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return { status, headers: [], body: Readable.from([JSON.stringify(data)]) };
        },
      },
    });
  assert.deepEqual(await call(200, good), good);
  await assert.rejects(
    call(200, { series: [series] }),
    (e: unknown) => e instanceof ServiceError && e.code === "provider-invalid-response",
  );
  await assert.rejects(
    call(400, { error_message: "synthetic private key" }),
    (e: unknown) =>
      e instanceof ServiceError &&
      e.code === "provider-http-error" &&
      !e.message.includes("private"),
  );
  assert.equal(calls, 3);
});
