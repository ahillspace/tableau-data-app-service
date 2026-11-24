import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { worldbankProvider } from "../src/extensions/worldbank/operations.ts";
import { ServiceError } from "../src/platform/errors.ts";

const extensions = new Extensions({ providerPackages: [worldbankProvider] });
const observation = {
  indicator: { id: "SP.POP.TOTL", value: "Population, total" },
  country: { id: "CA", value: "Canada" },
  countryiso3code: "CAN",
  date: "2021",
  value: null,
};
const op = worldbankProvider.operations.find((o) => o.name === "worldbank.observations.list")!;
const input = {
  countries: ["CAN", "USA"],
  indicators: ["SP.POP.TOTL", "NY.GDP.MKTP.CD"],
  source: 2,
  date: "2020:2021",
  page: 2,
  perPage: 1,
};
async function call(value: unknown, check?: (path: string) => void) {
  return op.run({
    input: op.input.parse(input),
    options: {},
    signal: AbortSignal.timeout(2000),
    upstream: {
      async request(r) {
        assert.equal(r.method, "GET");
        assert.equal(r.host, "https://api.worldbank.org/v2");
        check?.(r.path);
        return { status: 200, headers: [], body: Readable.from([JSON.stringify(value)]) };
      },
    },
  });
}
test("World Bank joins country and indicator selectors, retains null values and normalizes both pagination formats", async () => {
  assert.ok(extensions.packageContract("worldbank"));
  assert.deepEqual(op.requirements?.authentication, ["none"]);
  const result = await call(
    [
      { page: "2", pages: "8", per_page: 1, total: 8, lastupdated: "2026-11-11", sourceid: "2" },
      [observation],
    ],
    (path) => {
      const url = new URL(path, "https://example.invalid");
      assert.equal(url.pathname, "/country/CAN;USA/indicator/SP.POP.TOTL;NY.GDP.MKTP.CD");
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        format: "json",
        page: "2",
        per_page: "1",
        source: "2",
        date: "2020:2021",
      });
    },
  );
  assert.deepEqual(result, {
    pagination: {
      page: 2,
      pages: 8,
      perPage: 1,
      total: 8,
      sourceId: "2",
      lastUpdated: "2026-11-11",
    },
    rows: [observation],
  });
  assert.deepEqual(await call([{ page: 1, pages: 0, per_page: "1", total: 0 }, null]), {
    pagination: { page: 1, pages: 0, perPage: 1, total: 0 },
    rows: [],
  });
});
test("World Bank rejects ambiguous inputs, HTTP 200 error envelopes and truncated nonempty results", async () => {
  for (const change of [
    { source: undefined },
    { countries: ["../bad"] },
    { mostRecent: 2 },
    { date: "2020:abc" },
    { indicators: ["A/B"] },
    { perPage: 1001 },
  ]) {
    assert.equal(op.input.safeParse({ ...input, ...change }).success, false);
  }
  await assert.rejects(
    call([{ message: [{ id: "120", value: "diagnostic" }] }]),
    (e: unknown) =>
      e instanceof ServiceError &&
      e.code === "worldbank-api-error" &&
      !e.message.includes("diagnostic"),
  );
  for (const malformed of [
    [{ page: 1, pages: 2, per_page: 1, total: 2 }, null],
    [{ page: null, pages: 1, per_page: 1, total: 1 }, [observation]],
  ]) {
    await assert.rejects(
      call(malformed),
      (e: unknown) => e instanceof ServiceError && e.code === "provider-invalid-response",
    );
  }
});
