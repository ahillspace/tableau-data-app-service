import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { cloudflareProvider } from "../src/extensions/cloudflare/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const zoneId = "0123456789abcdef0123456789abcdef";
const op = (name: string) => {
  const o = cloudflareProvider.operations.find((v) => v.name === name);
  assert.ok(o);
  return o;
};
const input = { from: "2026-11-23T00:00:00Z", to: "2026-11-24T00:00:00Z" };
const data = {
  viewer: {
    zones: [
      {
        zoneTag: zoneId,
        series: [
          {
            count: 100,
            dimensions: { datetimeHour: "2026-11-23T00:00:00Z" },
            avg: { sampleInterval: 10 },
            sum: { edgeResponseBytes: 4096, visits: 80 },
          },
        ],
      },
    ],
  },
};
async function invoke(
  name: string,
  input: unknown,
  v: unknown,
  capture?: (r: ProviderRequest) => void,
  status = 200,
) {
  const o = op(name);
  return o.run({
    input: o.input.parse(input),
    options: o.options.parse(name === "cloudflare.zones.list" ? {} : { zoneId }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return { status, headers: [], body: Readable.from([JSON.stringify(v)]) };
      },
    },
  });
}
test("Cloudflare uses scoped API token Bearer and fixed exact API base", () => {
  new Extensions({ providerPackages: [cloudflareProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/cloudflare.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const r = { target: "/graphql", headers: [] as [string, string][] };
  placeCredential(r, t.definition.credentialPlacement, {
    input: { kind: "token", value: "fixture" },
  });
  assert.deepEqual(r.headers, [["authorization", "Bearer fixture"]]);
  assert.equal(
    op("cloudflare.http.hourly").input.safeParse({ ...input, to: "2026-12-24T00:00:00Z" }).success,
    false,
  );
});
test("Cloudflare normal REST/GraphQL paths bind zone and retain hourly sampling metadata", async () => {
  const requests: ProviderRequest[] = [];
  const capture = (r: ProviderRequest) => requests.push(r);
  await invoke(
    "cloudflare.zones.list",
    { page: 2 },
    {
      success: true,
      result: [{ id: zoneId, name: "example.test", status: "active", name_servers: ["private"] }],
      result_info: { page: 2, per_page: 50, total_pages: 2 },
    },
    capture,
  );
  await invoke(
    "cloudflare.zones.get",
    {},
    { success: true, result: { id: zoneId, name: "example.test", status: "active" } },
    capture,
  );
  const result = await invoke("cloudflare.http.hourly", input, { data, errors: null }, capture);
  assert.equal((result as { outcome: string }).outcome, "success");
  assert.deepEqual((result as { data: unknown }).data, data);
  assert.equal(requests.length, 3);
  assert.ok(requests.every((r) => r.host === "https://api.cloudflare.com/client/v4"));
  assert.equal(requests[2]!.method, "POST");
  assert.equal(requests[2]!.path, "/graphql");
  const body = JSON.parse(String(requests[2]!.body));
  assert.deepEqual(body.variables, { zoneTag: zoneId, start: input.from, end: input.to });
  assert.ok(body.query.includes('requestSource: "eyeball"'));
  assert.ok(body.query.includes("sampleInterval"));
});
test("Cloudflare HTTP200 GraphQL partial/error/unavailable remain distinguishable and omit free-form errors", async () => {
  const partial = await invoke("cloudflare.http.hourly", input, {
    data,
    errors: [
      {
        message: "private",
        path: ["viewer", "zones", 0],
        extensions: { code: "FORBIDDEN", secret: "private" },
      },
    ],
  });
  assert.equal((partial as { outcome: string }).outcome, "partial");
  assert.ok(!JSON.stringify(partial).includes("private"));
  const unavailable = await invoke("cloudflare.http.hourly", input, {
    data: { viewer: { zones: [] } },
  });
  assert.equal((unavailable as { outcome: string }).outcome, "unavailable");
  const error = await invoke("cloudflare.http.hourly", input, {
    data: null,
    errors: [{ message: "not allowed" }],
  });
  assert.equal((error as { outcome: string }).outcome, "error");
  await assert.rejects(
    invoke("cloudflare.http.hourly", input, {
      data: { viewer: { zones: [{ zoneTag: "1123456789abcdef0123456789abcdef", series: [] }] } },
    }),
    { code: "provider-invalid-response" },
  );
});
test("Cloudflare logical REST errors and HTTP429 do not return empty success or retry", async () => {
  await assert.rejects(
    invoke("cloudflare.zones.list", {}, { success: false, errors: [{ message: "private" }] }),
    { code: "cloudflare-api-error" },
  );
  let calls = 0;
  await assert.rejects(
    invoke("cloudflare.http.hourly", input, {}, () => calls++, 429),
    { code: "provider-rate-limited" },
  );
  assert.equal(calls, 1);
});
