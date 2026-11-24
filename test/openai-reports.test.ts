import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { openaiProvider } from "../src/extensions/openai/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { ServiceError } from "../src/platform/errors.ts";

const image = {
  type: "input_image",
  image_url:
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  detail: "low",
};
const pdf = {
  type: "input_file",
  filename: "report.pdf",
  file_data: "data:application/pdf;base64,JVBERi0xLjcKJSVFT0YK",
};
const input = {
  model: "approved-model",
  input: [
    { role: "user", content: [{ type: "input_text", text: "Analyze chart and PDF." }, image, pdf] },
  ],
};
const generated = {
  id: "resp_example",
  object: "response",
  status: "incomplete",
  model: "approved-model",
  output: [
    { type: "reasoning", summary: [] },
    {
      type: "message",
      content: [
        {
          type: "output_text",
          text: "Partial",
          annotations: [{ type: "file_citation", file_id: "inline", index: 0 }],
        },
        { type: "refusal", refusal: "Cannot infer hidden values" },
      ],
    },
  ],
  incomplete_details: { reason: "max_output_tokens" },
  usage: {
    input_tokens: 90,
    output_tokens: 10,
    total_tokens: 100,
    input_tokens_details: { cached_tokens: 0 },
  },
};
const op = (name: string) =>
  openaiProvider.operations.find((entry) => entry.name === `openai.responses.${name}`)!;
test("OpenAI report analysis/count preserve native inline blocks, no tools and full ordered usage/refusal output", async () => {
  for (const name of ["analyze-report", "count-report-tokens"]) {
    const operation = op(name);
    let calls = 0;
    const result = await operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse({ project: "proj_report", allowedModels: [input.model] }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request: ProviderRequest) {
          calls++;
          assert.equal(request.host, "https://api.openai.com/v1");
          assert.equal(
            request.path,
            name === "analyze-report" ? "/responses" : "/responses/input_tokens",
          );
          const body = JSON.parse(String(request.body));
          assert.deepEqual(body.input, input.input);
          assert.deepEqual(body.tools, []);
          assert.equal(body.tool_choice, "none");
          assert.ok(!("allowedModels" in body));
          if (name === "analyze-report") {
            assert.equal(body.store, false);
            assert.equal(body.stream, false);
            assert.equal(body.background, false);
          }
          return {
            status: 200,
            headers: [],
            body: Readable.from([
              JSON.stringify(
                name === "analyze-report"
                  ? generated
                  : { object: "response.input_tokens", input_tokens: 90 },
              ),
            ]),
          };
        },
      },
    });
    assert.equal(calls, 1);
    assert.deepEqual(
      result,
      name === "analyze-report" ? generated : { object: "response.input_tokens", input_tokens: 90 },
    );
  }
});
test("OpenAI report binding refuses unapproved models before upstream and bounds native formats", async () => {
  const operation = op("analyze-report");
  await assert.rejects(
    operation.run({
      input: operation.input.parse(input),
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          assert.fail("unapproved model sent");
        },
      },
    }),
    (error) =>
      error instanceof ServiceError &&
      error.code === "openai-model-not-allowed" &&
      error.upstream === "not-sent",
  );
  for (const content of [
    [{ ...image, image_url: "https://evil.invalid/report.png" }],
    [{ ...pdf, file_id: "file_secret" }],
    [{ ...image, image_url: "data:image/png;base64,YWJj" }],
    [{ ...pdf, filename: "../report.pdf" }],
    Array(9).fill(image),
    [
      {
        ...image,
        image_url: "data:image/png;base64," + Buffer.alloc(2 * 1024 * 1024 + 1).toString("base64"),
      },
    ],
  ])
    assert.equal(
      operation.input.safeParse({ ...input, input: [{ role: "user", content }] }).success,
      false,
    );
  assert.equal(
    operation.input.safeParse({ ...input, tools: [{ type: "computer_use_preview" }] }).success,
    false,
  );
  assert.equal(operation.input.safeParse({ ...input, store: true }).success, false);
  assert.equal(
    operation.input.safeParse({
      ...input,
      text: {
        format: {
          type: "json_schema",
          name: "report",
          schema: { type: "object", properties: {}, additionalProperties: false },
          strict: true,
        },
      },
    }).success,
    true,
  );
});
test("OpenAI report throttling exposes safe retry delay without inference replay", async () => {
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
          return { status: 429, headers: [["retry-after", "4"]], body: Readable.from(["secret"]) };
        },
      },
    }),
    (error) =>
      error instanceof ServiceError &&
      error.retryAfterSeconds === 4 &&
      !error.message.includes("secret"),
  );
  assert.equal(calls, 1);
});
