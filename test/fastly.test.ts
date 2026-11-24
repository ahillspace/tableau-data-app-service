import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { fastlyProvider } from "../src/extensions/fastly/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const serviceId = "SU1Z0isxPaozGVKXdv0eY";
const input = { from: "2026-11-23T00:00:00Z", to: "2026-11-24T00:00:00Z", by: "hour" };
const realtime = {
  Timestamp: 1795478400,
  AggregateDelay: 2,
  Data: [
    {
      recorded: 1795478398,
      aggregated: { requests: 100, hits: 80, miss: 20 },
      datacenter: { private: { requests: 100 } },
    },
  ],
};
const op = (name: string) => {
  const o = fastlyProvider.operations.find((v) => v.name === name);
  assert.ok(o);
  return o;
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
    options: o.options.parse(name === "fastly.services.list" ? {} : { serviceId }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return { status, headers: [], body: Readable.from([JSON.stringify(v)]) };
      },
    },
  });
}
test("Fastly sealed key and separate real-time origin are explicit, with no mutable configuration calls", () => {
  new Extensions({ providerPackages: [fastlyProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/fastly.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.deepEqual(t.definition.apiHosts, ["https://api.fastly.com", "https://rt.fastly.com"]);
  const r = { target: "/service", headers: [] as [string, string][] };
  placeCredential(r, t.definition.credentialPlacement, {
    input: { kind: "token", value: "fixture" },
  });
  assert.deepEqual(r.headers, [["Fastly-Key", "fixture"]]);
  assert.equal(
    op("fastly.services.get").options.safeParse({ serviceId: "../tokens" }).success,
    false,
  );
});
test("Fastly five normal wire requests preserve time units, stats and latest-timestamp evidence", async () => {
  const requests: ProviderRequest[] = [];
  const capture = (r: ProviderRequest) => requests.push(r);
  await invoke(
    "fastly.services.list",
    {},
    [{ id: serviceId, name: "CDN", publish_key: "private", versions: [{ backends: ["private"] }] }],
    capture,
  );
  const service = await invoke(
    "fastly.services.get",
    {},
    { id: serviceId, name: "CDN", publish_key: "private" },
    capture,
  );
  assert.ok(!JSON.stringify(service).includes("private"));
  const historical = await invoke(
    "fastly.stats.historical",
    input,
    {
      status: "success",
      meta: { from: input.from, to: input.to, by: "hour" },
      data: [
        {
          start_time: 1795392000,
          requests: 100,
          hits: 80,
          miss: 20,
          bandwidth: 4096,
          private_field: "private",
        },
      ],
    },
    capture,
  );
  assert.ok(!JSON.stringify(historical).includes("private"));
  const live = await invoke("fastly.stats.realtime", { limit: 60 }, realtime, capture);
  await invoke("fastly.stats.realtime-since", { timestamp: 0 }, realtime, capture);
  assert.equal(requests.length, 5);
  assert.ok(requests.every((r) => r.method === "GET"));
  assert.equal(requests[2]!.host, "https://api.fastly.com");
  assert.equal(requests[3]!.host, "https://rt.fastly.com");
  assert.equal(requests[3]!.path, `/v1/channel/${serviceId}/ts/h/limit/60`);
  assert.equal(requests[4]!.path, `/v1/channel/${serviceId}/ts/0`);
  assert.equal(
    new URL(requests[2]!.path, "https://unit.invalid").searchParams.get("from"),
    String(Date.parse(input.from) / 1000),
  );
  assert.equal((live as { Timestamp: number }).Timestamp, realtime.Timestamp);
  assert.ok(!JSON.stringify(live).includes("private"));
});
test("Fastly bounded time windows, stale continuation and HTTP200 logical failure fail clearly", async () => {
  assert.equal(
    op("fastly.stats.historical").input.safeParse({
      ...input,
      by: "minute",
      to: "2026-11-25T00:00:00Z",
    }).success,
    false,
  );
  let calls = 0;
  await assert.rejects(
    invoke("fastly.stats.realtime-since", { timestamp: 1 }, realtime, () => calls++),
    { code: "invalid-input" },
  );
  assert.equal(calls, 0);
  await assert.rejects(
    invoke("fastly.stats.historical", input, { status: "error", msg: "private" }),
    { code: "fastly-api-error" },
  );
  await assert.rejects(invoke("fastly.stats.realtime", {}, { Timestamp: 1, Data: [] }), {
    code: "provider-invalid-response",
  });
});
test("Fastly provider limits are one request with no realtime/historical fallback or retry", async () => {
  let calls = 0;
  await assert.rejects(
    invoke("fastly.stats.realtime", {}, realtime, () => calls++, 429),
    { code: "provider-rate-limited" },
  );
  assert.equal(calls, 1);
});
