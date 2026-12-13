import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { notionProvider } from "../src/extensions/notion/operations.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

test("Notion overload retains safe classification and retry timing through the capability API", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [notionProvider]);
  t.after(() => f.close());
  const name = "notion.data-sources.query";
  const created = await f.call("/v1/admin/definitions", {
    body: {
      id: "notion-reporting",
      displayName: "Notion reporting",
      ownership: "shared",
      authentication: { method: "static" },
      credentialPlacement: { kind: "bearer" },
      credential: { kind: "token", value: "synthetic-token" },
      apiHosts: ["https://api.notion.com/v1"],
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: { [name]: { enabled: true, contractMajor: 1, options: {} } },
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const contract = f.c.definitions.extensions.operationContract("notion", name);
  let status = 529;
  let header: string | undefined;
  let calls = 0;
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "api.notion.com") return original(url, init);
    calls++;
    assert.equal(init.method, "POST");
    assert.match(url.pathname, /^\/v1\/data_sources\/[^/]+\/query$/);
    return {
      status,
      headers: header === undefined ? [] : ([["Retry-After", header]] as [string, string][]),
      body: Readable.from([
        JSON.stringify({
          object: "error",
          code:
            status === 429
              ? "rate_limited"
              : status === 529
                ? "service_overload"
                : "validation_error",
          message: "private provider message",
        }),
      ]),
    };
  });
  for (const [nextStatus, nextHeader, expectedCode, delay] of [
    [529, "15", "notion-service-overload", 15],
    [529, "invalid", "notion-service-overload", undefined],
    [529, "-1", "notion-service-overload", undefined],
    [529, undefined, "notion-service-overload", undefined],
    [429, "11", "notion-rate-limited", 11],
    [400, "15", "notion-validation-error", undefined],
  ] as const) {
    status = nextStatus;
    header = nextHeader;
    const before = calls;
    const response = await f.call(`/v1/capabilities/notion-reporting/${name}`, {
      bearer: f.app.bearer,
      body: { input: { data_source_id: "00000000-0000-4000-8000-000000000001" } },
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.get("Retry-After"), delay === undefined ? null : String(delay));
    const body = await response.json();
    assert.equal(body.error.code, expectedCode);
    assert.equal(body.error.retryAfterSeconds, delay);
    assert.ok(!JSON.stringify(body).includes("private provider message"));
    assert.equal(calls, before + 1);
  }
  assert.ok(contract?.errors.includes("notion-service-overload"));
});
