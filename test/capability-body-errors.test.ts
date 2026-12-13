import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { z } from "zod";
import { openaiProvider } from "../src/extensions/openai/operations.ts";
import { defineOperation } from "../src/extensions/provider.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

test("named operation body failures retain transport diagnostics without replay", {
  timeout: 25000,
}, async (t) => {
  const name = "openai.batches.create";
  const broken = defineOperation({
    name: "fixture.broken",
    contractMajor: 1,
    description: "Synthetic handler failure",
    example: {},
    options: z.object({}),
    input: z.object({}),
    output: z.json(),
    async run() {
      throw Object.assign(new Error("handler defect"), { code: "ECONNRESET" });
    },
  });
  const f = await intakeFixture(false, [
    openaiProvider,
    { id: "fixture", version: "1.0.0", apiMajor: 1, operations: [broken] },
  ]);
  t.after(() => f.close());
  const created = await f.call("/v1/admin/definitions", {
    body: {
      id: "models",
      displayName: "Models",
      ownership: "shared",
      audience: [f.siteId],
      authentication: { method: "static" },
      credentialPlacement: { kind: "bearer" },
      credential: { kind: "token", value: "synthetic-key" },
      apiHosts: ["https://api.openai.com/v1"],
      operations: Object.fromEntries(
        [name, broken.name].map((key) => [key, { enabled: true, contractMajor: 1, options: {} }]),
      ),
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const batch = {
    id: "batch_example",
    object: "batch",
    input_file_id: "file-input",
    endpoint: "/v1/responses",
    completion_window: "24h",
    created_at: 10,
    status: "validating",
  };
  let reply: () => Readable = () => Readable.from([JSON.stringify(batch)]);
  let sends = 0;
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "api.openai.com") return original(url, init);
    sends++;
    assert.equal(url.pathname, "/v1/batches");
    return { status: 200, headers: [], body: reply() };
  });
  const call = (operation = name) =>
    f.call(`/v1/capabilities/models/${operation}`, {
      bearer: f.app.bearer,
      body: {
        input: operation === name ? { input_file_id: "file-input", endpoint: "/v1/responses" } : {},
      },
    });
  for (const [transportCode, status, code] of [
    ["UND_ERR_BODY_TIMEOUT", 504, "upstream-timeout"],
    ["ECONNRESET", 502, "upstream-interrupted"],
  ] as const) {
    await t.test(transportCode, async () => {
      reply = () =>
        Readable.from(
          (async function* () {
            yield Buffer.from('{"id":');
            throw Object.assign(new Error("synthetic transport failure"), { code: transportCode });
          })(),
        );
      const before = sends;
      const response = await call();
      assert.equal(response.status, status, await response.clone().text());
      const error = (await response.json()).error;
      assert.equal(error.code, code);
      assert.equal(error.upstream, "may-have-been-sent");
      assert.equal(sends, before + 1);
    });
  }
  reply = () => Readable.from([JSON.stringify(batch)]);
  const success = await call();
  assert.equal(success.status, 200, await success.clone().text());
  assert.deepEqual((await success.json()).result, batch);
  reply = () => Readable.from(["{"]);
  const invalid = await call();
  assert.equal(invalid.status, 502);
  assert.equal((await invalid.json()).error.code, "openai-invalid-response");
  const before = sends;
  const handler = await call(broken.name);
  assert.equal(handler.status, 502);
  assert.equal((await handler.json()).error.code, "capability-failed");
  assert.equal(sends, before);
});
