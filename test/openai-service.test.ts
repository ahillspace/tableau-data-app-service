import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { type TestContext, test } from "node:test";
import { openaiProvider } from "../src/extensions/openai/operations.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

async function fixture(t: TestContext) {
  const f = await intakeFixture(false, [openaiProvider]);
  t.after(() => f.close());
  const created = await f.call("/v1/admin/definitions", {
    body: {
      id: "openai",
      displayName: "OpenAI",
      ownership: "shared",
      authentication: { method: "static" },
      credentialPlacement: { kind: "bearer" },
      credential: { kind: "token", value: "synthetic" },
      apiHosts: ["https://api.openai.com/v1"],
      audience: [f.siteId],
      scopes: [],
      enabled: true,
      operations: Object.fromEntries(
        openaiProvider.operations.map(({ name }) => [
          name,
          { enabled: true, contractMajor: 1, options: { allowedModels: ["fixture-model"] } },
        ]),
      ),
    },
  });
  assert.equal(created.status, 201, await created.clone().text());
  const sent: { path: string; body: string }[] = [];
  const original = f.h.outbound.request.bind(f.h.outbound);
  t.mock.method(f.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    if (url.hostname !== "api.openai.com") return original(url, init);
    sent.push({ path: url.pathname, body: String(init.body) });
    const result = url.pathname.endsWith("/files")
      ? {
          id: "file-example",
          object: "file",
          purpose: "batch",
          bytes: 1,
          filename: "batch-input.jsonl",
          created_at: 1,
        }
      : url.pathname.endsWith("/input_tokens")
        ? { object: "response.input_tokens", input_tokens: 1 }
        : {
            id: "resp_example",
            object: "response",
            status: "completed",
            model: "fixture-model",
            output: [],
          };
    return { status: 200, headers: [], body: Readable.from([JSON.stringify(result)]) };
  });
  const call = (name: string, input: string) =>
    fetch(`${f.origin}/v1/capabilities/openai/openai.${name}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Tableau-Service-Authorization": `Bearer ${f.app.bearer}`,
      },
      body: `{"input":${input}}`,
    });
  return { sent, call };
}

const operations = [
  "responses.create",
  "responses.input-tokens",
  "responses.analyze-report",
  "responses.count-report-tokens",
  "batches.upload-input",
];
function input(name: string, maximum: string) {
  const body = `{"model":"fixture-model","input":${
    name.includes("report")
      ? '[{"role":"user","content":[{"type":"input_file","filename":"report.pdf","file_data":"data:application/pdf;base64,JVBERi0xLjcKJSVFT0YK"}]}]'
      : '"Return an invoice ID"'
  },"text":{"format":{"type":"json_schema","name":"invoice","strict":true,"schema":{"type":"object","properties":{"id":{"type":"integer","maximum":${maximum}}},"required":["id"],"additionalProperties":false}}}}`;
  return name === "batches.upload-input"
    ? `{"endpoint":"/v1/responses","requests":[{"custom_id":"invoice","body":${body}}]}`
    : body;
}

test("OpenAI HTTP rejects integer schema bounds that would change before any upstream send", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t);
  for (const name of operations) {
    for (const literal of [
      "9223372036854775807",
      "9223372036854775807.0",
      "9.223372036854775807e18",
    ]) {
      const response = await f.call(name, input(name, literal));
      assert.equal(response.status, 400, `${name}: ${await response.clone().text()}`);
      const error = (await response.json()).error;
      assert.equal(error.code, "invalid-request");
      assert.deepEqual(error.fields, [
        {
          path: `input.${name === "batches.upload-input" ? "requests.0.body." : ""}text.format.schema.properties.id.maximum`,
          rule: "integer:lossless",
        },
      ]);
      assert.deepEqual(f.sent, []);
    }
  }
});

test("OpenAI HTTP preserves lossless integer bounds and ordinary decimals in JSON and batch JSONL", {
  timeout: 25000,
}, async (t) => {
  const f = await fixture(t);
  for (const name of operations) {
    for (const literal of ["9007199254740992", "9.007199254740994e15", "1e30", "1.25"]) {
      const response = await f.call(name, input(name, literal));
      assert.equal(response.status, 200, `${name}: ${await response.clone().text()}`);
      const sent = f.sent.at(-1)!;
      let body;
      if (name === "batches.upload-input") {
        assert.equal(sent.path, "/v1/files");
        const row = sent.body.split("\r\n").find((line) => line.startsWith('{"custom_id"'));
        assert.ok(row);
        body = JSON.parse(row).body;
      } else {
        assert.equal(
          sent.path,
          name.includes("tokens") ? "/v1/responses/input_tokens" : "/v1/responses",
        );
        body = JSON.parse(sent.body);
      }
      assert.equal(body.text.format.schema.properties.id.maximum, Number(literal));
    }
  }
  assert.equal(f.sent.length, operations.length * 4);
});
