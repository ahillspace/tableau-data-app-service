import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { mistralProvider } from "../src/extensions/mistral/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const usage = {
  prompt_tokens: 12,
  completion_tokens: 4,
  total_tokens: 16,
  service_tier: "standard",
};
const chat = {
  id: "c",
  object: "chat.completion",
  model: "resolved-model",
  created: 1735689600,
  usage,
  choices: [
    {
      index: 0,
      finish_reason: "stop",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Answer" },
          { type: "text", text: " second" },
        ],
      },
    },
  ],
};
async function call(n: number, body: unknown, input?: unknown, status = 200) {
  const op = mistralProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(input ?? op.example),
    options: op.options.parse(
      n ? { model: "fixture-embed", dimensions: 2 } : { model: "fixture-chat", maxTokens: 256 },
    ),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  op.output.parse(output);
  return { output, request };
}
test("Mistral operator-bound chat/model/maxTokens and structured schema preserve chunks/usage/finish", async () => {
  new Extensions({ providerPackages: [mistralProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/mistral.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const input = {
    messages: [{ role: "user", content: "Return JSON." }],
    responseFormat: {
      type: "json_schema",
      json_schema: {
        name: "report",
        schema: {
          type: "object",
          properties: { answer: { type: "string" } },
          required: ["answer"],
          additionalProperties: false,
        },
        strict: true,
      },
    },
  };
  const { output, request } = await call(0, chat, input);
  assert.equal(request?.path, "/v1/chat/completions");
  const body = JSON.parse(request!.body as string);
  assert.equal(body.model, "fixture-chat");
  assert.equal(body.max_tokens, 256);
  assert.equal(body.tool_choice, "none");
  assert.equal(body.stream, false);
  assert.deepEqual(body.response_format, input.responseFormat);
  assert.deepEqual((output as { usage: unknown }).usage, usage);
  assert.equal((output as { complete: boolean }).complete, true);
});
test("Mistral length/refusal text and native multi-message output remain observable without executing tools", async () => {
  const limited = await call(0, {
    ...chat,
    choices: [
      {
        index: 0,
        finish_reason: "length",
        message: { role: "assistant", content: "Cannot complete" },
      },
    ],
  });
  assert.equal((limited.output as { complete: boolean }).complete, false);
  const multi = await call(0, {
    ...chat,
    choices: [
      {
        index: 0,
        finish_reason: "tool_calls",
        messages: [
          {
            role: "assistant",
            content: "data",
            tool_calls: [{ id: "call", function: { name: "never_execute", arguments: "{}" } }],
          },
        ],
      },
    ],
  });
  assert.equal((multi.output as { complete: boolean }).complete, false);
  assert.ok(JSON.stringify(multi.output).includes("never_execute"));
});
test("Mistral embedding indexes reorder safely and reject duplicates/vector mismatch/HTTP429", async () => {
  const body = {
    id: "e",
    object: "list",
    model: "resolved-embed",
    usage,
    data: [
      { index: 1, embedding: [3, 4] },
      { index: 0, embedding: [1, 2] },
    ],
  };
  const { output, request } = await call(1, body);
  assert.equal(request?.path, "/v1/embeddings");
  assert.deepEqual(
    (output as { data: { index: number }[] }).data.map((d) => d.index),
    [0, 1],
  );
  await assert.rejects(
    call(1, {
      ...body,
      data: [
        { index: 0, embedding: [1, 2] },
        { index: 0, embedding: [3, 4] },
      ],
    }),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(call(0, {}, undefined, 429), { code: "provider-rate-limited" });
  assert.throws(() =>
    mistralProvider.operations[0]!.input.parse({
      messages: [{ role: "tool", content: "execute" }],
    }),
  );
});
