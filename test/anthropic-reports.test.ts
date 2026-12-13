import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { anthropicProvider } from "../src/extensions/anthropic/operations.ts";
import { ServiceError } from "../src/platform/errors.ts";

const image = {
  type: "image",
  source: {
    type: "base64",
    media_type: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  },
};
const pdf = {
  type: "document",
  source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjcKJSVFT0YK" },
  title: "Quarterly report",
  citations: { enabled: true },
};
const input = {
  model: "approved-model",
  messages: [
    { role: "user", content: [image, pdf, { type: "text", text: "Compare report and chart." }] },
  ],
};
const generated = {
  id: "msg_report",
  type: "message",
  role: "assistant",
  model: input.model,
  content: [
    {
      type: "text",
      text: "Report finding",
      citations: [
        {
          type: "page_location",
          cited_text: "Revenue",
          document_index: 0,
          document_title: "Quarterly report",
          start_page_number: 1,
          end_page_number: 2,
        },
      ],
    },
  ],
  stop_reason: "max_tokens",
  stop_sequence: null,
  usage: { input_tokens: 500, output_tokens: 30, cache_read_input_tokens: 12 },
};
const op = (name: string) =>
  anthropicProvider.operations.find((entry) => entry.name === `anthropic.messages.${name}`)!;
test("Claude report analysis and token counting share native bounded image/PDF inputs and preserve citations/usage", async () => {
  for (const name of ["analyze-report", "count-report-tokens"]) {
    const operation = op(name);
    let calls = 0;
    const result = await operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse({
        workspaceId: "wrkspc_report",
        allowedModels: [input.model],
      }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          calls++;
          assert.equal(request.host, "https://api.anthropic.com");
          assert.equal(
            request.path,
            name === "analyze-report" ? "/v1/messages" : "/v1/messages/count_tokens",
          );
          const body = JSON.parse(String(request.body));
          assert.deepEqual(body.messages, input.messages);
          assert.ok(!("tools" in body));
          assert.ok(!("allowedModels" in body));
          if (name === "analyze-report") assert.equal(body.stream, false);
          return {
            status: 200,
            headers: [],
            body: Readable.from([
              JSON.stringify(name === "analyze-report" ? generated : { input_tokens: 500 }),
            ]),
          };
        },
      },
    });
    assert.equal(calls, 1);
    assert.deepEqual(result, name === "analyze-report" ? generated : { input_tokens: 500 });
  }
});
test("Claude report inputs reject remote sources, excessive bytes/counts and citations plus strict outputs", async () => {
  const operation = op("analyze-report");
  await assert.rejects(
    operation.run({
      input: operation.input.parse(input),
      options: { allowedModels: ["other"] },
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          assert.fail("unapproved model sent");
        },
      },
    }),
    (error) => error instanceof ServiceError && error.upstream === "not-sent",
  );
  for (const content of [
    [{ type: "image", source: { type: "url", url: "https://evil.invalid" } }],
    [{ ...pdf, source: { type: "file", file_id: "file_secret" } }],
    [{ ...image, source: { ...image.source, data: "YWJj" } }],
    Array(9).fill(image),
    [
      {
        ...image,
        source: { ...image.source, data: Buffer.alloc(2 * 1024 * 1024 + 1).toString("base64") },
      },
    ],
  ])
    assert.equal(
      operation.input.safeParse({ ...input, messages: [{ role: "user", content }] }).success,
      false,
    );
  const output_config = {
    format: {
      type: "json_schema",
      schema: { type: "object", properties: {}, additionalProperties: false },
    },
  };
  assert.equal(operation.input.safeParse({ ...input, output_config }).success, false);
  assert.equal(
    operation.input.safeParse({
      ...input,
      messages: [{ role: "user", content: [image, { ...pdf, citations: { enabled: false } }] }],
      output_config,
    }).success,
    true,
  );
  assert.equal(operation.input.safeParse({ ...input, tools: [{ name: "bash" }] }).success, false);
});

test("Claude report throttling never retries or returns a provider's raw refusal body", async () => {
  const operation = op("analyze-report");
  let calls = 0;
  await assert.rejects(
    operation.run({
      input: operation.input.parse(input),
      options: { allowedModels: [input.model] },
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          calls++;
          return { status: 429, headers: [["retry-after", "6"]], body: Readable.from(["secret"]) };
        },
      },
    }),
    (error) =>
      error instanceof ServiceError &&
      error.retryAfterSeconds === 6 &&
      !error.message.includes("secret"),
  );
  assert.equal(calls, 1);
});

test("Claude report operations require an approved model list even when text generation is unrestricted", async () => {
  for (const name of ["analyze-report", "count-report-tokens"]) {
    const operation = op(name);
    for (const options of [{}, { allowedModels: ["other-model"] }]) {
      let calls = 0;
      await assert.rejects(
        operation.run({
          input: operation.input.parse(input),
          options: operation.options.parse(options),
          signal: AbortSignal.timeout(1000),
          upstream: {
            async request() {
              calls++;
              assert.fail("unapproved report model reached provider");
            },
          },
        }),
        (error: unknown) =>
          error instanceof ServiceError &&
          error.code === "anthropic-model-not-allowed" &&
          error.upstream === "not-sent",
      );
      assert.equal(calls, 0);
    }
  }
});
