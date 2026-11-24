import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { noaacdoProvider } from "../src/extensions/noaa-cdo/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

async function call(n: number, body: unknown, status = 200) {
  const op = noaacdoProvider.operations[n]!;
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
test("NOAA CDO sealed token header and four catalog/data contracts retain quality flags", async () => {
  new Extensions({ providerPackages: [noaacdoProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/noaa-cdo.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const request = { target: "/data", headers: [] as [string, string][] };
  placeCredential(request, t.definition.credentialPlacement, {
    input: { kind: "token", value: "fixture-key" },
  });
  assert.deepEqual(request.headers, [["token", "fixture-key"]]);
  for (let n = 0; n < 4; n++) {
    const input = noaacdoProvider.operations[n]!.input.parse(
      noaacdoProvider.operations[n]!.example,
    ) as { limit: number };
    const row =
      n === 3
        ? {
            date: "2025-01-01",
            datatype: "TMAX",
            station: "GHCND:USW00094728",
            value: 5.1,
            attributes: ",,W,2400",
          }
        : { id: "GHCND", name: "Daily", latitude: 40, longitude: -74, datacoverage: 0.8 };
    const { output, request } = await call(n, {
      results: [row],
      metadata: { resultset: { offset: 1, count: 2, limit: input.limit } },
    });
    assert.equal(request?.host, "https://www.ncei.noaa.gov/cdo-web/api/v2");
    assert.equal((output as { nextOffset: number }).nextOffset, 2);
    if (n === 3) {
      const q = new URL(request!.path, request!.host).searchParams;
      assert.deepEqual(q.getAll("datatypeid"), ["TMAX", "PRCP"]);
      assert.equal(q.get("units"), "metric");
      assert.ok(JSON.stringify(output).includes(",,W,2400"));
    }
  }
});
test("NOAA CDO missing metadata, offset mismatch, long window and rate limits fail", async () => {
  await assert.rejects(call(0, {}), { code: "provider-invalid-response" });
  await assert.rejects(
    call(0, { results: [], metadata: { resultset: { offset: 0, count: 0, limit: 20 } } }),
    { code: "provider-invalid-response" },
  );
  assert.throws(() =>
    noaacdoProvider.operations[3]!.input.parse({
      ...(noaacdoProvider.operations[3]!.example as object),
      endDate: "2027-01-01",
    }),
  );
  await assert.rejects(call(0, {}, 429), { code: "provider-rate-limited" });
});
