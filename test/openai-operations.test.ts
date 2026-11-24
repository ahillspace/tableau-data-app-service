import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/openai.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { openaiProvider } from "../src/extensions/openai/operations.ts";
import type { ProviderResponse } from "../src/extensions/provider.ts";

function operation(name: string) {
  const value = openaiProvider.operations.find((entry) => entry.name === `openai.${name}`);
  assert.ok(value, name);
  return value;
}
const response = (
  data: unknown,
  status = 200,
  headers: [string, string][] = [],
): ProviderResponse => ({ status, headers, body: Readable.from([JSON.stringify(data)]) });
const generated = {
  id: "resp_example",
  object: "response",
  status: "incomplete",
  model: "gpt-5.3-codex",
  output: [
    { id: "rs_1", type: "reasoning", summary: [{ type: "summary_text", text: "Brief summary" }] },
    {
      id: "msg_1",
      type: "message",
      role: "assistant",
      phase: "commentary",
      status: "completed",
      content: [{ type: "output_text", text: "Checking the function", annotations: [] }],
    },
    {
      id: "msg_2",
      type: "message",
      role: "assistant",
      phase: "final_answer",
      status: "incomplete",
      content: [{ type: "refusal", refusal: "Cannot complete this request" }],
    },
  ],
  incomplete_details: { reason: "max_output_tokens" },
  error: null,
  usage: {
    input_tokens: 10,
    output_tokens: 20,
    total_tokens: 30,
    input_tokens_details: { cached_tokens: 2 },
    output_tokens_details: { reasoning_tokens: 15 },
  },
  additive_field: { preserved: true },
};

test("OpenAI template validates sealed static project credentials and named descriptors require explicit models", () => {
  assert.doesNotThrow(() => loadCatalog([template]));
  assert.doesNotThrow(() => new Extensions({ providerPackages: [openaiProvider] }));
  assert.deepEqual(template.definition.apiHosts, ["https://api.openai.com/v1"]);
  assert.equal(template.definition.authentication.method, "static");
  assert.equal(openaiProvider.operations.length, 14);
  for (const name of ["responses.create", "responses.input-tokens"])
    assert.equal(operation(name).input.safeParse({ input: "hello" }).success, false);
  for (const method of openaiProvider.operations) {
    assert.equal(method.input.safeParse(method.example).success, true);
    for (const key of [
      "api_key",
      "authorization",
      "headers",
      "host",
      "url",
      "tools",
      "tool_choice",
      "stream",
      "background",
      "command",
    ])
      assert.equal(
        method.input.safeParse({ ...(method.example as object), [key]: "override" }).success,
        false,
        `${method.name}.${key}`,
      );
    assert.equal(method.options.safeParse({ api_key: "secret" }).success, false);
    assert.equal(
      method.options.safeParse({ project: "proj_one\r\nAuthorization: secret" }).success,
      false,
    );
  }
});

test("OpenAI text/code generation sets fixed endpoint and project headers, defaults store:false and never enables execution", async () => {
  const method = operation("responses.create");
  let calls = 0;
  const input = method.input.parse({
    model: "gpt-5.3-codex",
    input: "Explain this pure function",
    max_output_tokens: 1000,
    reasoning: { effort: "medium" },
  });
  const result = await method.run({
    input,
    options: method.options.parse({ organization: "org_one", project: "proj_one" }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        calls++;
        assert.equal(request.host, "https://api.openai.com/v1");
        assert.equal(request.path, "/responses");
        assert.equal(request.method, "POST");
        assert.deepEqual(Object.fromEntries(request.headers ?? []), {
          accept: "application/json",
          "content-type": "application/json",
          "openai-organization": "org_one",
          "openai-project": "proj_one",
        });
        assert.deepEqual(JSON.parse(String(request.body)), {
          ...(input as object),
          store: false,
          stream: false,
          background: false,
          tools: [],
          tool_choice: "none",
        });
        return response(generated);
      },
    },
  });
  assert.deepEqual(result, generated);
  assert.deepEqual(method.output.parse(result), generated);
  assert.equal(calls, 1);
});

test("OpenAI role messages preserve phases, order and structured output selection without flattening provider items", async () => {
  const method = operation("responses.create");
  const input = method.input.parse({
    model: "gpt-5.3-codex",
    input: [
      { role: "developer", content: "Return a concise explanation" },
      { role: "assistant", phase: "commentary", content: "I will inspect the function" },
      {
        role: "user",
        content: [
          { type: "input_text", text: "function sum(a) { return a.reduce((n, x) => n + x, 0); }" },
        ],
      },
    ],
    text: {
      format: {
        type: "json_schema",
        name: "review",
        schema: {
          type: "object",
          properties: { summary: { type: "string" } },
          required: ["summary"],
          additionalProperties: false,
        },
        strict: true,
      },
    },
    store: true,
  });
  const result = await method.run({
    input,
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        assert.deepEqual(JSON.parse(String(request.body)), {
          ...(input as object),
          stream: false,
          background: false,
          tools: [],
          tool_choice: "none",
        });
        return response(generated);
      },
    },
  });
  assert.deepEqual((result as typeof generated).output, generated.output);
  assert.equal((result as typeof generated).status, "incomplete");
  assert.deepEqual((result as typeof generated).incomplete_details, generated.incomplete_details);
  assert.deepEqual((result as typeof generated).usage, generated.usage);
});

test("OpenAI counts input tokens without generation or storage parameters", async () => {
  const method = operation("responses.input-tokens");
  const input = method.input.parse({
    model: "gpt-5.3-codex",
    input: "Review the code",
    instructions: "Be concise",
  });
  const result = await method.run({
    input,
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        assert.equal(request.method, "POST");
        assert.equal(request.path, "/responses/input_tokens");
        assert.deepEqual(JSON.parse(String(request.body)), {
          ...(input as object),
          tools: [],
          tool_choice: "none",
        });
        return response({ object: "response.input_tokens", input_tokens: 14 });
      },
    },
  });
  assert.deepEqual(result, { object: "response.input_tokens", input_tokens: 14 });
});

test("OpenAI model discovery and stored response lookup retain provider shapes and fixed read paths", async () => {
  const model = {
    id: "gpt-5.3-codex",
    object: "model",
    created: 123,
    owned_by: "openai",
    additive: true,
  };
  for (const [name, input, path, data] of [
    ["models.list", {}, "/models", { object: "list", data: [model] }],
    ["models.get", { model: "gpt-5.3-codex" }, "/models/gpt-5.3-codex", model],
    ["responses.get", { response_id: "resp_example" }, "/responses/resp_example", generated],
  ] as const) {
    const method = operation(name);
    const result = await method.run({
      input,
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          assert.equal(request.path, path);
          assert.equal(request.method, "GET");
          assert.equal(request.body, undefined);
          return response(data);
        },
      },
    });
    assert.deepEqual(result, data);
  }
  assert.equal(
    operation("responses.get").input.safeParse({ response_id: "resp_id/../secrets" }).success,
    false,
  );
});

test("OpenAI failures are bounded and credential-safe with no business replay", async () => {
  const method = operation("responses.create");
  for (const status of [400, 401, 403, 404, 429, 500]) {
    let calls = 0;
    await assert.rejects(
      method.run({
        input: method.input.parse({ model: "gpt-5.3-codex", input: "once" }),
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return response({ error: { message: "secret prompt or credential" } }, status, [
              ["retry-after", "9"],
            ]);
          },
        },
      }),
      (error: unknown) => {
        assert.equal(
          (error as { code: string }).code,
          status === 429 ? "openai-rate-limited" : "openai-http-error",
        );
        assert.doesNotMatch((error as Error).message, /secret|prompt|credential/);
        if (status === 429)
          assert.equal((error as { retryAfterSeconds: number }).retryAfterSeconds, 9);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
  await assert.rejects(
    method.run({
      input: method.example,
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return response({ unexpected: true });
        },
      },
    }),
    { code: "openai-invalid-response" },
  );
  await assert.rejects(
    method.run({
      input: method.example,
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return { status: 200, headers: [], body: Readable.from(["bad JSON"]) };
        },
      },
    }),
    { code: "openai-invalid-response" },
  );
  await assert.rejects(
    method.run({
      input: method.example,
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return {
            status: 200,
            headers: [],
            body: Readable.from([Buffer.alloc(8 * 1024 * 1024 + 1)]),
          };
        },
      },
    }),
    { code: "openai-response-too-large" },
  );
});

test("OpenAI embeddings preserve provider indices, dimensions and usage and reject incomplete or duplicate vectors", async () => {
  const method = operation("embeddings.create");
  const input = { model: "embedding-model", input: ["first", "second"], dimensions: 2 };
  const vector = (index: number) => ({ index, object: "embedding", embedding: [0.1, -0.2] });
  const run = async (data: unknown[]) =>
    method.run({
      input: method.input.parse(input),
      options: { project: "proj_one" },
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(r) {
          assert.equal(r.path, "/embeddings");
          assert.equal(r.method, "POST");
          assert.equal(r.host, "https://api.openai.com/v1");
          assert.deepEqual(JSON.parse(String(r.body)), { ...input, encoding_format: "float" });
          return response({
            object: "list",
            model: input.model,
            data,
            usage: { prompt_tokens: 5, total_tokens: 5 },
          });
        },
      },
    });
  const data = [vector(1), vector(0)];
  assert.deepEqual(await run(data), {
    object: "list",
    model: input.model,
    data,
    usage: { prompt_tokens: 5, total_tokens: 5 },
  });
  for (const invalid of [
    [vector(0)],
    [vector(0), vector(0)],
    [vector(0), vector(2)],
    [vector(1), { ...vector(0), embedding: [1] }],
  ])
    await assert.rejects(run(invalid), { code: "openai-invalid-response" });
  assert.ok(!method.input.safeParse({ ...input, input: [""] }).success);
});
