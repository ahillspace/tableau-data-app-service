import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { validateDefinition } from "../src/connections/validation.ts";
import { groqProvider } from "../src/extensions/groq/operations.ts";

const model = "openai/gpt-oss-20b";
const response = {
  id: "req1",
  object: "chat.completion",
  created: 1,
  model,
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "done" } }],
  usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3, total_time: 0.1 },
};
async function run(
  kind: string,
  body: unknown = response,
  input: object = {},
  options: object = {},
  status = 200,
) {
  const requests: any[] = [];
  const op = groqProvider.operations.find((o) => o.name === `groq.${kind}`)!;
  const result = await op.run({
    input: op.input.parse(
      kind === "models.list"
        ? input
        : { model, messages: [{ role: "user", content: "Summarize supplied text" }], ...input },
    ),
    options: op.options.parse({ models: [model], ...options }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return {
          status,
          headers: [["Retry-After", "3"]],
          body: Readable.from([JSON.stringify(body)]),
        };
      },
    },
  });
  return { result: result as any, requests };
}
test("Groq bounded completion uses documented route/parameters and preserves native finish/usage", async () => {
  const r = await run("chat.complete");
  const b = JSON.parse(r.requests[0].body);
  assert.equal(r.requests[0].host, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(b.max_completion_tokens, 1024);
  assert.equal(b.tool_choice, "none");
  assert.equal(b.stream, false);
  assert.equal(r.result.complete, true);
  assert.equal(r.result.usage.total_time, 0.1);
  const t = await run("chat.complete", {
    ...response,
    choices: [{ ...response.choices[0], finish_reason: "length" }],
  });
  assert.equal(t.result.complete, false);
  await assert.rejects(run("chat.complete", { ...response, model: "other" }));
  await assert.rejects(run("chat.complete", response, {}, {}, 429));
});
test("Groq strict JSON only uses proven model capability and operator schema", async () => {
  const jsonSchema = {
    name: "report",
    strict: true,
    schema: {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
      additionalProperties: false,
    },
  };
  const r = await run("chat.complete", response, { format: "json_schema" }, { jsonSchema });
  assert.deepEqual(JSON.parse(r.requests[0].body).response_format, {
    type: "json_schema",
    json_schema: jsonSchema,
  });
  await assert.rejects(run("chat.complete", response, { format: "json_schema" }));
  await assert.rejects(
    run(
      "chat.complete",
      response,
      { model: "llama-3.1-8b-instant", format: "json_schema" },
      { models: ["llama-3.1-8b-instant"], jsonSchema },
    ),
  );
});
test("Groq catalog filters allowed models and preset uses sealed Bearer", async () => {
  const r = await run("models.list", {
    data: [
      { id: model, active: true, context_window: 131072 },
      { id: "other", private: "omit" },
    ],
  });
  assert.deepEqual(r.result.data, [{ id: model, active: true, context_window: 131072 }]);
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/groq.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    validateDefinition({ ...t.definition, id: t.id }, { siteIds: new Set() }).errors,
    [],
  );
  assert.equal(t.definition.credentialPlacement.kind, "bearer");
});
