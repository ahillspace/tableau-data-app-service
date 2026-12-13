import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { redashProvider } from "../src/extensions/redash/operations.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

test("Redash capability returns a complete bounded cached report through both result routes", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [redashProvider]);
  t.after(() => f.close());
  const names = ["redash.queries.cached", "redash.results.get"];
  const options = { apiBase: "https://redash.invalid/api", keyKind: "user", queryIds: [1] };
  const created = await f.call("/v1/admin/definitions", {
    body: {
      id: "reports",
      displayName: "Reports",
      ownership: "shared",
      authentication: { method: "static" },
      credentialPlacement: { kind: "header", name: "Authorization", prefix: "Key " },
      credential: { kind: "token", value: "synthetic-key" },
      apiHosts: [options.apiBase],
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: Object.fromEntries(
        names.map((name) => [name, { enabled: true, contractMajor: 1, options }]),
      ),
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const data = {
    columns: Array.from({ length: 20 }, (_, column) => ({
      name: `column${column}`,
      type: "float",
    })),
    rows: Array.from({ length: 10000 }, (_, row) =>
      Object.fromEntries(
        Array.from({ length: 20 }, (_, column) => [`column${column}`, row + column / 10]),
      ),
    ),
  };
  const body = JSON.stringify({ query_result: { id: 1, data, query: "omitted SQL" } });
  const paths: string[] = [];
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "redash.invalid") return original(url, init);
    paths.push(url.pathname);
    return { status: 200, headers: [], body: Readable.from([body]) };
  });
  for (const name of names) {
    const started = performance.now();
    const response = await f.call(`/v1/capabilities/reports/${name}`, {
      bearer: f.app.bearer,
      body: { input: name.endsWith("cached") ? { queryId: 1 } : { resultId: 1 } },
    });
    assert.equal(response.status, 200, await response.clone().text());
    const output = (await response.json()).result;
    t.diagnostic(
      `${name}: ${(performance.now() - started).toFixed(1)} ms including HTTP and serialization`,
    );
    assert.deepEqual(output.result.query_result.data, data);
    assert.equal(output.result.query_result.query, undefined);
  }
  assert.deepEqual(paths, ["/api/queries/1/results", "/api/query_results/1"]);
});
