import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import entraTemplate from "../src/catalog/templates/azure-openai-entra.json" with { type: "json" };
import keyTemplate from "../src/catalog/templates/azure-openai-key.json" with { type: "json" };
import bedrockTemplate from "../src/catalog/templates/bedrock-api-key.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { azureOpenaiProvider } from "../src/extensions/azure-openai/operations.ts";
import { bedrockProvider } from "../src/extensions/bedrock/operations.ts";
import type { ProviderPackage, ProviderRequest } from "../src/extensions/provider.ts";

const config = { resourceName: "reports", deployment: "approved-coding-deployment" };
const options = { modelId: "us.anthropic.claude-sonnet-4-6", region: "us-east-1" };
const prompts = {
  messages: [{ role: "user", text: "Describe the monthly result." }],
  system: "Answer briefly.",
};
async function call(
  pkg: ProviderPackage,
  suffix: string,
  config: unknown,
  input: unknown,
  wire: unknown,
  calls: ProviderRequest[],
  status = 200,
) {
  const operation = pkg.operations.find((o) => o.name === pkg.id + "." + suffix)!;
  return operation.run({
    signal: AbortSignal.timeout(1000),
    input: operation.input.parse(input),
    options: operation.options.parse(config),
    upstream: {
      request: async (r) => {
        calls.push(r);
        return {
          status,
          headers: [] as [string, string][],
          body: Readable.from([JSON.stringify(wire)]),
        };
      },
    },
  });
}
test("cloud model packages expose separate Azure resource and Bedrock regional credentials, with examples accepted", () => {
  loadCatalog([keyTemplate, entraTemplate, bedrockTemplate]);
  assert.equal(entraTemplate.definition.authentication.method, "client_credentials");
  assert.deepEqual(entraTemplate.definition.scopes, ["https://ai.azure.com/.default"]);
  assert.deepEqual(keyTemplate.definition.apiHosts, ["https://resource.invalid/openai/v1"]);
  assert.equal(bedrockTemplate.definition.credentialPlacement.kind, "bearer");
  const extensions = new Extensions({ providerPackages: [azureOpenaiProvider, bedrockProvider] });
  for (const pkg of [azureOpenaiProvider, bedrockProvider]) {
    assert.equal(extensions.packageContract(pkg.id)?.operations.length, 2);
    for (const op of pkg.operations) op.input.parse(op.example);
  }
});
test("Azure routes one Responses request to a fixed deployment and retains refusal, incomplete state and consumption", async () => {
  const calls: ProviderRequest[] = [];
  const wire = {
    id: "resp_sample",
    model: "provider-model-version",
    object: "response",
    status: "incomplete",
    output: [{ type: "message", content: [{ type: "refusal", refusal: "unavailable" }] }],
    incomplete_details: { reason: "max_output_tokens" },
    usage: { input_tokens: 9, output_tokens: 7, total_tokens: 16 },
  };
  const input = {
    input: "Describe this record.",
    max_output_tokens: 256,
    text: {
      format: {
        type: "json_schema",
        name: "report",
        strict: true,
        schema: { type: "object", properties: {}, additionalProperties: false },
      },
    },
  };
  assert.deepEqual(
    await call(azureOpenaiProvider, "responses.create", config, input, wire, calls),
    wire,
  );
  assert.equal(calls.length, 1);
  const r = calls[0]!;
  assert.equal(r.host, "https://reports.openai.azure.com/openai/v1");
  assert.equal(r.path, "/responses");
  assert.deepEqual(JSON.parse(String(r.body)), {
    ...input,
    model: "approved-coding-deployment",
    store: false,
    stream: false,
  });
  for (const wrong of [
    { ...input, model: "other" },
    { ...input, tools: [] },
    { ...input, store: true },
    { ...input, max_output_tokens: 9999 },
  ]) {
    await assert.rejects(call(azureOpenaiProvider, "responses.create", config, wrong, wire, calls));
  }
  assert.equal(calls.length, 1);
});
test("Azure embeddings preserve positional identities and reject missing, duplicate or mis-sized vectors", async () => {
  const calls: ProviderRequest[] = [];
  const data = [
    { object: "embedding", index: 1, embedding: [0.1, 0.2] },
    { object: "embedding", index: 0, embedding: [0.3, 0.4] },
  ];
  const wire = {
      object: "list",
      model: "embedding-version",
      data,
      usage: { prompt_tokens: 2, total_tokens: 2 },
    },
    input = { input: ["a", "b"], dimensions: 2 };
  assert.deepEqual(
    await call(azureOpenaiProvider, "embeddings.create", config, input, wire, calls),
    wire,
  );
  assert.equal(calls[0]?.path, "/embeddings");
  assert.equal(JSON.parse(String(calls[0]?.body)).encoding_format, "float");
  for (const bad of [
    data.slice(1),
    [data[0], data[0]],
    [data[0], { ...data[1], embedding: [1] }],
  ]) {
    await assert.rejects(
      call(azureOpenaiProvider, "embeddings.create", config, input, { ...wire, data: bad }, calls),
      { code: "azure-openai-invalid-response" },
    );
  }
  await assert.rejects(
    call(azureOpenaiProvider, "responses.create", config, { input: "test" }, {}, calls, 429),
    { code: "azure-openai-rate-limited", status: 429 },
  );
  assert.equal(calls.length, 5);
});
test("Bedrock Converse pins the model and optional guardrail, and retains content, stop and cache usage", async () => {
  const calls: ProviderRequest[] = [];
  const guardrail = { guardrailIdentifier: "approvedguard", guardrailVersion: "3" };
  const wire = {
    output: {
      message: { role: "assistant", content: [{ text: "Report" }, { text: " complete" }] },
    },
    stopReason: "max_tokens",
    usage: { inputTokens: 18, outputTokens: 10, totalTokens: 28, cacheReadInputTokens: 4 },
    metrics: { latencyMs: 900 },
  };
  assert.deepEqual(
    await call(
      bedrockProvider,
      "converse",
      { ...options, guardrail, maxOutputTokens: 128 },
      prompts,
      wire,
      calls,
    ),
    wire,
  );
  assert.equal(calls[0]?.host, "https://bedrock-runtime.us-east-1.amazonaws.com");
  assert.equal(calls[0]?.path, "/model/us.anthropic.claude-sonnet-4-6/converse");
  assert.deepEqual(JSON.parse(String(calls[0]?.body)), {
    messages: [{ role: "user", content: [{ text: prompts.messages[0]?.text }] }],
    system: [{ text: prompts.system }],
    inferenceConfig: { maxTokens: 128 },
    guardrailConfig: guardrail,
  });
  for (const wrong of [
    { ...prompts, modelId: "other" },
    { ...prompts, guardrail: {} },
    { ...prompts, maxTokens: 3000 },
  ])
    await assert.rejects(call(bedrockProvider, "converse", options, wrong, wire, calls));
  assert.equal(calls.length, 1);
});
test("Bedrock counts through the runtime Converse envelope and preserves unsupported model, throttling and malformed failures", async () => {
  const calls: ProviderRequest[] = [];
  assert.deepEqual(
    await call(bedrockProvider, "tokens.count", options, prompts, { inputTokens: 20 }, calls),
    { inputTokens: 20 },
  );
  assert.match(calls[0]!.path, /\/count-tokens$/);
  assert.ok(JSON.parse(String(calls[0]?.body)).input.converse.messages);
  await assert.rejects(call(bedrockProvider, "tokens.count", options, prompts, {}, calls, 400), {
    upstreamStatus: 400,
    code: "bedrock-http-error",
  });
  await assert.rejects(call(bedrockProvider, "converse", options, prompts, {}, calls, 429), {
    code: "bedrock-rate-limited",
  });
  await assert.rejects(
    call(bedrockProvider, "converse", options, prompts, { stopReason: "end_turn" }, calls),
    { code: "bedrock-invalid-response" },
  );
  assert.equal(calls.length, 4);
});
