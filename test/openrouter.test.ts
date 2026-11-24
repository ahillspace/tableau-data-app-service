import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { validateDefinition } from "../src/connections/validation.ts";
import { openrouterProvider } from "../src/extensions/openrouter/operations.ts";

const model = "openai/gpt-4o-mini";
const metadata = {
  id: model,
  name: "Model",
  context_length: 128000,
  supported_parameters: ["response_format", "structured_outputs"],
  pricing: { prompt: "0.00000015", completion: "0.0000006" },
};
const response = {
  id: "gen1",
  object: "chat.completion",
  created: 1,
  model,
  choices: [
    {
      index: 0,
      finish_reason: "stop",
      native_finish_reason: "end_turn",
      message: { role: "assistant", content: "done" },
    },
  ],
  usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3, cost: 0.0001, is_byok: false },
};
async function run(
  kind: string,
  body: unknown = response,
  input: object = {},
  options: object = {},
  catalog: unknown = { data: [metadata] },
  status = 200,
) {
  const requests: any[] = [];
  const op = openrouterProvider.operations.find((o) => o.name === `openrouter.${kind}`)!;
  const result = await op.run({
    input: op.input.parse(
      kind === "models.list"
        ? input
        : { model, messages: [{ role: "user", content: "Summarize supplied text" }], ...input },
    ),
    options: op.options.parse({
      models: [model],
      provider: "openai",
      maxPromptPricePerMillion: "1",
      maxCompletionPricePerMillion: "2",
      ...options,
    }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return {
          status: r.method === "GET" ? 200 : status,
          headers: [["Retry-After", "4"]],
          body: Readable.from([JSON.stringify(r.method === "GET" ? catalog : body)]),
        };
      },
    },
  });
  return { result: result as any, requests };
}
test("OpenRouter fixed model/provider privacy and price gates preserve finish and credits", async () => {
  const r = await run("chat.complete");
  const b = JSON.parse(r.requests[0].body);
  assert.equal(r.requests[0].host, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(b.max_completion_tokens, 1024);
  assert.deepEqual(b.provider, {
    only: ["openai"],
    order: ["openai"],
    allow_fallbacks: false,
    require_parameters: true,
    data_collection: "deny",
    zdr: true,
    max_price: { prompt: "1", completion: "2" },
  });
  assert.deepEqual(b.plugins, []);
  assert.equal(r.result.outcome, "complete");
  assert.equal(r.result.choices[0].native_finish_reason, "end_turn");
  assert.equal(r.result.usage.cost, 0.0001);
  await assert.rejects(run("chat.complete", response, { model: "anthropic/claude-sonnet-4.6" }));
  await assert.rejects(run("chat.complete", { ...response, model: "other/model" }));
  await assert.rejects(run("chat.complete", response, {}, {}, undefined, 429));
});
test("OpenRouter200 errors and partial text remain explicit without provider raw errors", async () => {
  const top = await run("chat.complete", {
    id: "confirmed",
    error: { code: 503, message: "private prompt", metadata: { raw: "private" } },
  });
  assert.equal(top.result.outcome, "error");
  assert.equal(top.result.id, "confirmed");
  assert.deepEqual(top.result.error, { code: 503 });
  assert.doesNotMatch(JSON.stringify(top.result), /private|metadata/);
  const p = await run("chat.complete", {
    ...response,
    choices: [
      { ...response.choices[0], finish_reason: "error", error: { code: 502, message: "private" } },
    ],
  });
  assert.equal(p.result.outcome, "partial");
  assert.equal(p.result.choices[0].message.content, "done");
  const l = await run("chat.complete", {
    ...response,
    usage: undefined,
    choices: [{ ...response.choices[0], finish_reason: "length" }],
  });
  assert.equal(l.result.outcome, "partial");
  assert.equal(l.result.usage, undefined);
});
test("OpenRouter schema capability preflight and native catalog prices", async () => {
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
  assert.equal(r.requests.length, 2);
  assert.deepEqual(JSON.parse(r.requests[1].body).response_format, {
    type: "json_schema",
    json_schema: jsonSchema,
  });
  await assert.rejects(
    run(
      "chat.complete",
      response,
      { format: "json_schema" },
      { jsonSchema },
      { data: [{ ...metadata, supported_parameters: ["response_format"] }] },
    ),
  );
  const m = await run("models.list");
  assert.equal(m.result.data[0].pricing.prompt, "0.00000015");
});
test("OpenRouter preset remains endpoint-bound and schemas exclude automatic routes", () => {
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/openrouter.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    validateDefinition({ ...t.definition, id: t.id }, { siteIds: new Set() }).errors,
    [],
  );
  assert.equal(t.definition.credentialPlacement.kind, "bearer");
  const op = openrouterProvider.operations[0]!;
  for (const model of ["openrouter/auto", "openai/gpt-4o-mini:online", "openai/gpt-4o-mini:free"])
    assert.equal(
      op.input.safeParse({ model, messages: [{ role: "user", content: "hello" }] }).success,
      false,
    );
});
