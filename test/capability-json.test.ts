import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { openaiProvider } from "../src/extensions/openai/operations.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

test("capability JSON rejects malformed UTF-8 before batch upload and preserves valid Unicode", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [openaiProvider]);
  t.after(() => f.close());
  const name = "openai.batches.upload-input";
  const created = await f.call("/v1/admin/definitions", {
    body: {
      id: "models",
      displayName: "Models",
      ownership: "shared",
      authentication: { method: "static" },
      credentialPlacement: { kind: "bearer" },
      credential: { kind: "token", value: "synthetic-key" },
      apiHosts: ["https://api.openai.com/v1"],
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: { [name]: { enabled: true, contractMajor: 1, options: {} } },
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const sent: unknown[] = [];
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "api.openai.com") return original(url, init);
    assert.equal(url.pathname, "/v1/files");
    assert.ok(Buffer.isBuffer(init.body));
    const form = await new Response(new Uint8Array(init.body), {
      headers: init.headers,
    }).formData();
    const attachment = form.get("file");
    assert.ok(attachment instanceof File);
    sent.push(JSON.parse(await attachment.text()));
    return {
      status: 200,
      headers: [],
      body: Readable.from([
        JSON.stringify({
          id: "file-input",
          object: "file",
          purpose: "batch",
          bytes: 100,
          filename: "batch-input.jsonl",
          created_at: 1,
        }),
      ]),
    };
  });
  const call = (body: Buffer) =>
    fetch(`${f.origin}/v1/capabilities/models/${name}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Tableau-Service-Authorization": `Bearer ${f.app.bearer}`,
      },
      body: new Uint8Array(body),
    });
  const envelope = (custom_id: string, input: string) => ({
    input: {
      endpoint: "/v1/responses",
      requests: [{ custom_id, body: { model: "example-model", input } }],
    },
  });
  for (const field of ["custom_id", "input"]) {
    const json = JSON.stringify(
      envelope(field === "custom_id" ? "MARKER" : "row-1", field === "input" ? "MARKER" : "text"),
    );
    const [prefix, suffix] = json.split("MARKER");
    for (const bytes of [[0xff], [0xc3], [0xe2, 0x28, 0xa1], [0xed, 0xa0, 0x80]]) {
      const response = await call(
        Buffer.concat([Buffer.from(prefix!), Buffer.from(bytes), Buffer.from(suffix!)]),
      );
      assert.equal(response.status, 400, await response.clone().text());
      assert.equal(response.headers.get("Tableau-Service-Error"), "1");
      assert.equal((await response.json()).error.code, "invalid-request");
      assert.equal(sent.length, 0);
    }
  }
  const custom_id = "röw-東京-😀-�";
  const input = "Résumé 東京 😀 �";
  const success = await call(Buffer.from(JSON.stringify(envelope(custom_id, input))));
  assert.equal(success.status, 200, await success.clone().text());
  assert.equal((await success.json()).result.id, "file-input");
  assert.equal(sent.length, 1);
  assert.equal((sent[0] as { custom_id: string }).custom_id, custom_id);
  assert.equal((sent[0] as { body: { input: string } }).body.input, input);
});
