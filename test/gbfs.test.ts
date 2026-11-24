import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { gbfsProvider as provider } from "../src/extensions/gbfs/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = {
  feedBase: "https://bikes.example.invalid/gbfs/en",
  version: "2.3",
  stationIds: [],
  maxAgeSeconds: 300,
};
async function call(
  n: number,
  body: unknown,
  overrides: unknown = options,
  input: unknown = { offset: 0, limit: 1 },
  status = 200,
) {
  const op = provider.operations[n]!;
  let request: ProviderRequest | undefined;
  const out = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(overrides),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return { request, output: op.output.parse(out) as Record<string, unknown> };
}
const old = { version: "2.3", last_updated: 1609459200, ttl: 60 };
const info = {
  station_id: "1",
  name: "Station",
  lat: 40,
  lon: -70,
  capacity: 20,
  rental_uris: { android: "omit-this" },
};
const status = {
  station_id: "1",
  num_bikes_available: 5,
  num_docks_available: 15,
  is_installed: 1,
  is_renting: 0,
  is_returning: 1,
  last_reported: 1609459200,
  vehicle_types_available: [{ vehicle_type_id: "bike", count: 5 }],
};
test("GBFS2.3 public template/discovery and station-only projection retain TTL/stale/local paging signals", async () => {
  new Extensions({ providerPackages: [provider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/gbfs.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const p = await call(0, { ...old, data: { stations: [info, { ...info, station_id: "2" }] } });
  assert.equal(p.request?.path, "/station_information.json");
  assert.equal(p.output.nextOffset, 1);
  assert.equal(p.output.stale, true);
  assert.equal(p.output.lastUpdatedUtc, "2021-01-01T00:00:00.000Z");
  assert.ok(!JSON.stringify(p.output).includes("omit-this"));
  const selected = await call(
    0,
    { ...old, data: { stations: [info] } },
    { ...options, stationIds: ["missing"] },
  );
  assert.deepEqual(selected.output.missingStationIds, ["missing"]);
  assert.equal(selected.output.totalSelected, 0);
});
test("GBFS versions separate integer-vs-ISO timestamps and integer-vs-boolean flags, without guessing", async () => {
  const p = await call(1, { ...old, data: { stations: [status] } });
  const row = (
    p.output.stations as {
      numVehiclesAvailable: number;
      isRenting: boolean;
      stationStale: boolean;
    }[]
  )[0]!;
  assert.equal(row.numVehiclesAvailable, 5);
  assert.equal(row.isRenting, false);
  assert.equal(row.stationStale, true);
  const v3 = {
    version: "3.0",
    last_updated: "2025-01-01T00:00:00Z",
    ttl: 0,
    data: {
      stations: [
        {
          station_id: "1",
          num_vehicles_available: 6,
          is_installed: true,
          is_renting: true,
          is_returning: false,
          last_reported: "2025-01-01T00:00:00Z",
        },
      ],
    },
  };
  assert.equal((await call(1, v3, { ...options, version: "3.0" })).output.refreshDue, true);
  const translated = await call(
    0,
    {
      ...v3,
      data: {
        stations: [
          {
            ...info,
            name: [
              { text: "Station", language: "en" },
              { text: "Gare", language: "fr" },
            ],
          },
        ],
      },
    },
    { ...options, version: "3.0" },
  );
  assert.ok(JSON.stringify(translated.output).includes("Gare"));
  await assert.rejects(call(1, v3), { code: "provider-invalid-response" });
  await assert.rejects(
    call(1, { ...old, data: { stations: [{ ...status, is_installed: true }] } }),
    { code: "provider-invalid-response" },
  );
});
test("GBFS malformed, duplicate stations, wrong version and HTTP errors fail explicitly", async () => {
  await assert.rejects(call(0, { ...old, data: { stations: [info, info] } }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call(0, { ...old, version: "1.1", data: { stations: [info] } }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(
    call(1, { ...old, data: { stations: [{ ...status, num_bikes_available: -1 }] } }),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(call(0, {}, undefined, undefined, 429), { code: "provider-rate-limited" });
  assert.throws(() =>
    provider.operations[0]!.options.parse({
      ...options,
      feedBase: "https://user:secret@bikes.invalid/gbfs",
    }),
  );
});
