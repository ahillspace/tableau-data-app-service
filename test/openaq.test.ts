import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { openaqProvider as provider } from "../src/extensions/openaq/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = { locationId: 1, sensorIds: [3917] };
async function call(
  n: number,
  bodies: unknown[],
  input: unknown = provider.operations[n]!.example,
  status = 200,
) {
  const op = provider.operations[n]!;
  const requests: ProviderRequest[] = [];
  const out = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return {
          status,
          headers: [],
          body: Readable.from([JSON.stringify(bodies[requests.length - 1])]),
        };
      },
    },
  });
  return { requests, output: op.output.parse(out) as Record<string, unknown> };
}
const parameter = { id: 2, name: "pm25", units: "µg/m³", displayName: "PM2.5" };
const sensor = { id: 3917, name: "Fixture", parameter };
const dt = { utc: "2025-01-01T01:00:00Z", local: "2024-12-31T20:00:00-05:00" };
const row = {
  value: -0.2,
  flagInfo: { hasFlags: true },
  parameter,
  period: { label: "raw", interval: "01:00:00", datetimeFrom: dt, datetimeTo: dt },
  coordinates: { latitude: 1, longitude: 2 },
};
const measurements = { meta: { page: 1, limit: 100, found: 1 }, results: [row] };
test("OpenAQ sealed X-API-Key template/discovery and fixed location/sensor metadata", async () => {
  new Extensions({ providerPackages: [provider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/openaq.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.deepEqual(t.definition.credentialPlacement, { kind: "header", name: "X-API-Key" });
  const location = {
    id: 1,
    name: "Fixture",
    timezone: "America/New_York",
    country: { code: "US", name: "United States" },
    owner: { id: 1, name: "Public" },
    provider: { id: 1, name: "Provider" },
    isMobile: false,
    isMonitor: true,
    sensors: [sensor],
    coordinates: { latitude: 1, longitude: 2 },
  };
  const p = await call(0, [{ results: [location] }]);
  assert.equal(p.requests[0]!.path, "/locations/1");
  assert.ok(!JSON.stringify(p.output).includes("coordinates"));
  const s = await call(1, [{ results: [sensor] }]);
  assert.deepEqual(s.output.missingSensorIds, []);
  await assert.rejects(call(0, [{ results: [{ ...location, id: 2 }] }]), {
    code: "provider-invalid-response",
  });
});
test("OpenAQ sensor membership preflight, explicit dates and units/flags/periods survive measurement projection", async () => {
  const p = await call(2, [{ results: [sensor] }, measurements]);
  assert.equal(p.requests.length, 2);
  assert.equal(p.requests[0]!.path, "/locations/1/sensors");
  const q = new URL(p.requests[1]!.path, "https://api.openaq.org").searchParams;
  assert.equal(q.get("datetime_from"), "2025-01-01T00:00:00Z");
  assert.equal(p.output.paginationCertainty, "reported-total");
  assert.equal(p.output.nextPage, null);
  assert.equal(p.output.lastObservationUtc, dt.utc);
  assert.equal((p.output.results as (typeof row)[])[0]!.value, -0.2);
  assert.ok(JSON.stringify(p.output).includes("µg/m³"));
  assert.ok(!JSON.stringify(p.output).includes("coordinates"));
  const unknown = await call(
    2,
    [{ results: [sensor] }, { ...measurements, meta: { page: 1, limit: 1, found: ">10000" } }],
    { ...(provider.operations[2]!.example as Record<string, unknown>), limit: 1 },
  );
  assert.equal(unknown.output.paginationCertainty, "page-size");
  assert.equal(unknown.output.nextPage, 2);
});
test("OpenAQ mismatched membership/unit/page, interval bounds, auth and throttling fail without retry", async () => {
  await assert.rejects(call(2, [{ results: [] }]), { code: "provider-invalid-response" });
  await assert.rejects(
    call(2, [], { ...(provider.operations[2]!.example as Record<string, unknown>), sensorId: 999 }),
    { code: "invalid-input" },
  );
  await assert.rejects(
    call(2, [
      { results: [sensor] },
      { ...measurements, results: [{ ...row, parameter: { ...parameter, units: "ppm" } }] },
    ]),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(
    call(2, [{ results: [sensor] }, { ...measurements, meta: { page: 2, limit: 100 } }]),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(call(0, [{}], undefined, 401), { code: "provider-http-error" });
  await assert.rejects(call(0, [{}], undefined, 429), { code: "provider-rate-limited" });
  assert.throws(() =>
    provider.operations[2]!.input.parse({
      ...(provider.operations[2]!.example as Record<string, unknown>),
      datetimeTo: "2026-01-01T00:00:00Z",
    }),
  );
});
