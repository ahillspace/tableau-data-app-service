import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { openmeteoProvider } from "../src/extensions/open-meteo/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const weather = {
  latitude: 40.7,
  longitude: -74,
  elevation: 10,
  timezone: "GMT",
  timezone_abbreviation: "GMT",
  utc_offset_seconds: 0,
  hourly_units: { time: "iso8601", temperature_2m: "°C" },
  hourly: { time: ["2026-11-24T00:00"], temperature_2m: [null] },
};
async function call(
  n: number,
  input: unknown,
  body: unknown,
  access = "free-noncommercial",
  status = 200,
) {
  const op = openmeteoProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(input),
    options: op.options.parse({ access }),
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
test("Open-Meteo registration and separate free/customer exact-origin templates", () => {
  new Extensions({ providerPackages: [openmeteoProvider] });
  for (const name of ["open-meteo", "open-meteo-customer"]) {
    const t = JSON.parse(
      readFileSync(new URL(`../src/catalog/templates/${name}.json`, import.meta.url), "utf8"),
    );
    assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
    assert.equal(t.definition.authentication.method, name.endsWith("customer") ? "static" : "none");
    if (name.endsWith("customer"))
      assert.deepEqual(t.definition.credentialPlacement, { kind: "query", name: "apikey" });
  }
});
test("Open-Meteo forecast/archive units, nulls, explicit UTC and customer host", async () => {
  for (const n of [0, 1]) {
    const op = openmeteoProvider.operations[n]!;
    const { output, request } = await call(n, op.example, weather, "customer");
    assert.equal((output as typeof weather).hourly.temperature_2m?.[0], null);
    assert.equal(request?.method, "GET");
    assert.equal(request?.host, `https://customer-${n ? "archive-api" : "api"}.open-meteo.com`);
    const q = new URL(request!.path, request!.host).searchParams;
    assert.equal(q.get("timezone"), "GMT");
    assert.equal(q.get("temperature_unit"), "celsius");
    assert.equal(q.has("apikey"), false);
  }
});
test("Open-Meteo geocoding empty results, count bounds and mismatched time axis", async () => {
  const { output } = await call(2, { name: "nowhere" }, {});
  assert.deepEqual(output, { results: [] });
  await assert.rejects(
    call(0, openmeteoProvider.operations[0]!.example, {
      ...weather,
      hourly: { time: ["x"], temperature_2m: [] },
    }),
    { code: "provider-invalid-response" },
  );
  assert.throws(() =>
    openmeteoProvider.operations[1]!.input.parse({
      ...(openmeteoProvider.operations[1]!.example as object),
      startDate: "2026-01-01",
      endDate: "2026-02-01",
    }),
  );
  await assert.rejects(
    call(0, openmeteoProvider.operations[0]!.example, {}, "free-noncommercial", 429),
    { code: "provider-rate-limited" },
  );
});
