import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { nwsProvider } from "../src/extensions/nws/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const q = { value: null, unitCode: "wmoUnit:degC" };
const fixtures = [
  {
    properties: {
      gridId: "LWX",
      gridX: 97,
      gridY: 71,
      timeZone: "America/New_York",
      forecast: "https://untrusted.test",
    },
  },
  {
    properties: {
      updated: "time",
      units: "us",
      forecastGenerator: "Baseline",
      generatedAt: "time",
      updateTime: "time",
      validTimes: "interval",
      elevation: q,
      periods: [],
    },
  },
  { features: [{ properties: { stationIdentifier: "KDCA", name: "Airport", elevation: q } }] },
  {
    properties: {
      timestamp: "time",
      textDescription: "Clear",
      ...Object.fromEntries(
        [
          "temperature",
          "dewpoint",
          "windDirection",
          "windSpeed",
          "windGust",
          "barometricPressure",
          "seaLevelPressure",
          "visibility",
          "relativeHumidity",
          "windChill",
          "heatIndex",
        ].map((k) => [k, q]),
      ),
    },
  },
  { features: [] },
];
async function call(n: number, body: unknown, status = 200) {
  const op = nwsProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(op.example),
    options: op.options.parse({ userAgent: "WeatherApp (contact@example.invalid)" }),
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
test("NWS registers no-auth exact public host and five reporting contracts", async () => {
  new Extensions({ providerPackages: [nwsProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/nws.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  for (let n = 0; n < 5; n++) {
    const { output, request } = await call(n, fixtures[n]);
    assert.equal(request?.host, "https://api.weather.gov");
    assert.equal(request?.method, "GET");
    assert.ok(request?.headers?.some(([k, v]) => k === "user-agent" && v.includes("contact@")));
    assert.ok(!JSON.stringify(output).includes("untrusted.test"));
  }
  const { output } = await call(3, fixtures[3]);
  assert.equal(
    (output as { properties: { temperature: typeof q } }).properties.temperature.value,
    null,
  );
});
test("NWS validates point/office/station inputs and does not turn failures into empty weather", async () => {
  assert.throws(() => nwsProvider.operations[0]!.input.parse({ latitude: 91, longitude: 0 }));
  assert.throws(() => nwsProvider.operations[3]!.input.parse({ stationId: "../../other" }));
  await assert.rejects(call(0, { properties: {} }), { code: "provider-invalid-response" });
  await assert.rejects(call(4, {}, 429), { code: "provider-rate-limited" });
  await assert.rejects(call(4, {}, 301), { code: "provider-http-error" });
  assert.throws(() => nwsProvider.operations[0]!.options.parse({ userAgent: "x\r\ny" }));
});
