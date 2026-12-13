import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { airtableProvider } from "../src/extensions/airtable/operations.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

test("Airtable capability preserves date and numeric retry advice above its thirty-second floor", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [airtableProvider]);
  t.after(() => f.close());
  const name = "airtable.bases.list";
  const created = await f.call("/v1/admin/definitions", {
    body: {
      id: "airtable-reporting",
      displayName: "Airtable reporting",
      ownership: "shared",
      authentication: { method: "static" },
      credentialPlacement: { kind: "bearer" },
      credential: { kind: "token", value: "synthetic-token" },
      apiHosts: ["https://api.airtable.com/v0"],
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: { [name]: { enabled: true, contractMajor: 1, options: {} } },
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  let header: string | undefined;
  let calls = 0;
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "api.airtable.com") return original(url, init);
    calls++;
    assert.equal(init.method, "GET");
    assert.equal(url.pathname, "/v0/meta/bases");
    return {
      status: 429,
      headers: header === undefined ? [] : ([["Retry-After", header]] as [string, string][]),
      body: Readable.from([JSON.stringify({ error: { message: "private provider message" } })]),
    };
  });
  const now = new Date();
  t.mock.timers.enable({ apis: ["Date"], now });
  for (const [nextHeader, delay] of [
    [new Date(now.getTime() + 120000).toUTCString(), 120],
    [new Date(now.getTime() + 5000).toUTCString(), 30],
    [new Date(now.getTime() - 120000).toUTCString(), 30],
    ["120", 120],
    ["5", 30],
    ["invalid", 30],
    [undefined, 30],
  ] as const) {
    header = nextHeader;
    const before = calls;
    const response = await f.call(`/v1/capabilities/airtable-reporting/${name}`, {
      bearer: f.app.bearer,
      body: { input: {} },
    });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("Retry-After"), String(delay));
    const body = await response.json();
    assert.equal(body.error.code, "airtable-rate-limited");
    assert.equal(body.error.retryAfterSeconds, delay);
    assert.ok(!JSON.stringify(body).includes("private provider message"));
    assert.equal(calls, before + 1);
  }
});
