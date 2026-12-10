import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { geminiProvider } from "../src/extensions/gemini/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/gemini.json", import.meta.url), "utf8"),
);
const op = (name: string) => {
  const value = geminiProvider.operations.find((entry) => entry.name === name);
  assert.ok(value);
  return value;
};
const model = "models/model-selected-by-app";
const contents = [{ role: "user", parts: [{ text: "Revenue rose from 40 to 43." }] }];
const response = (value: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(value)]),
});
async function invoke(
  name: string,
  input: unknown,
  value: unknown,
  capture?: (request: ProviderRequest) => void,
) {
  const operation = op(name);
  return operation.run({
    input: operation.input.parse(input),
    options: {},
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        capture?.(request);
        return response(value);
      },
    },
  });
}

test("Gemini Developer API uses sealed opaque API keys rather than Vertex credentials or model defaults", () => {
  assert.ok(definitionTemplateSchema.safeParse(template.definition).success);
  assert.deepEqual(template.definition.apiHosts, [
    "https://generativelanguage.googleapis.com/v1beta",
  ]);
  new Extensions({ providerPackages: [geminiProvider] });
  const outgoing = { target: "/models/model:generateContent", headers: [] as [string, string][] };
  placeCredential(outgoing, template.definition.credentialPlacement, {
    input: { kind: "token", value: "synthetic-authorization-key" },
  });
  assert.deepEqual(outgoing.headers, [["x-goog-api-key", "synthetic-authorization-key"]]);
  assert.equal(
    op("gemini.content.generate").input.safeParse({ contents, maxOutputTokens: 100 }).success,
    false,
  );
  assert.equal(
    op("gemini.content.generate").input.safeParse({
      model,
      contents,
      maxOutputTokens: 100,
      tools: [{}],
    }).success,
    false,
  );
  for (const invalid of [
    "https://evil.example.com/model",
    "models/../other",
    "gemini-short-id",
    "models/model?key=secret",
  ])
    assert.equal(op("gemini.models.get").input.safeParse({ model: invalid }).success, false);
  assert.equal(
    op("gemini.content.embed").input.safeParse({
      model,
      text: "data",
      taskType: "RETRIEVAL_QUERY",
      title: "document title",
    }).success,
    false,
  );
});

test("Gemini models/count/generation/embedding send exact current REST request contracts", async () => {
  const requests: ProviderRequest[] = [];
  const capture = (request: ProviderRequest) => requests.push(request);
  const metadata = {
    name: model,
    displayName: "Fixture",
    supportedGenerationMethods: ["generateContent", "countTokens", "embedContent"],
    inputTokenLimit: 1000,
  };
  await invoke(
    "gemini.models.list",
    { pageToken: "opaque+/=" },
    { models: [metadata], nextPageToken: "next" },
    capture,
  );
  await invoke("gemini.models.get", { model }, metadata, capture);
  const jsonSchema = {
    type: "object",
    properties: { change: { type: "integer" } },
    required: ["change"],
  };
  await invoke(
    "gemini.tokens.count",
    { model, contents, system: "Use the supplied report", jsonSchema },
    { totalTokens: 12, cachedContentTokenCount: 0 },
    capture,
  );
  const generated = {
    candidates: [
      {
        index: 0,
        content: { role: "model", parts: [{ text: '{"change":3}' }] },
        finishReason: "STOP",
      },
    ],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 },
    modelVersion: "fixture-version",
  };
  assert.deepEqual(
    await invoke(
      "gemini.content.generate",
      { model, contents, system: "Use the supplied report", jsonSchema, maxOutputTokens: 256 },
      generated,
      capture,
    ),
    { outcome: "complete", blockedPartCount: 0, response: generated },
  );
  assert.deepEqual(
    await invoke(
      "gemini.content.embed",
      {
        model,
        text: "Revenue increased",
        taskType: "RETRIEVAL_DOCUMENT",
        title: "Weekly report",
        outputDimensionality: 3,
      },
      { embedding: { values: [0.1, -0.2, 0.3] }, usageMetadata: { billableCharacterCount: 17 } },
      capture,
    ),
    { embedding: { values: [0.1, -0.2, 0.3] }, usageMetadata: { billableCharacterCount: 17 } },
  );
  assert.deepEqual(
    requests.map((request) => [request.method, request.path]),
    [
      ["GET", "/models?pageSize=50&pageToken=opaque%2B%2F%3D"],
      ["GET", `/${model}`],
      ["POST", `/${model}:countTokens`],
      ["POST", `/${model}:generateContent`],
      ["POST", `/${model}:embedContent`],
    ],
  );
  assert.ok(
    requests.every(
      (request) => request.host === "https://generativelanguage.googleapis.com/v1beta",
    ),
  );
  const count = JSON.parse(String(requests[2]!.body));
  assert.equal("contents" in count, false);
  assert.equal(count.generateContentRequest.model, model);
  assert.deepEqual(count.generateContentRequest.systemInstruction, {
    parts: [{ text: "Use the supplied report" }],
  });
  const body = JSON.parse(String(requests[3]!.body));
  assert.deepEqual(body.generationConfig, {
    responseFormat: { text: { mimeType: "APPLICATION_JSON", schema: jsonSchema } },
    maxOutputTokens: 256,
    candidateCount: 1,
  });
  const embed = JSON.parse(String(requests[4]!.body));
  assert.deepEqual(embed.embedContentConfig, {
    taskType: "RETRIEVAL_DOCUMENT",
    autoTruncate: false,
    title: "Weekly report",
    outputDimensionality: 3,
  });
  assert.equal("outputDimensionality" in embed, false);
});

test("Gemini preserves ordered candidates/parts, safety and usage without promoting incomplete output", async () => {
  const raw = {
    candidates: [
      {
        index: 0,
        content: {
          role: "model",
          parts: [
            { text: "Thought summary", thought: true },
            { text: "Visible A" },
            { text: "Visible B" },
          ],
        },
        finishReason: "STOP",
        safetyRatings: [{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", probability: "NEGLIGIBLE" }],
      },
      {
        index: 1,
        content: { role: "model", parts: [{ text: "Partial" }] },
        finishReason: "MAX_TOKENS",
      },
    ],
    usageMetadata: { totalTokenCount: 42 },
  };
  assert.deepEqual(
    await invoke(
      "gemini.content.generate",
      { model, contents, maxOutputTokens: 100, candidateCount: 2 },
      raw,
    ),
    { outcome: "incomplete", blockedPartCount: 0, response: raw },
  );
  assert.equal(
    (
      (await invoke(
        "gemini.content.generate",
        { model, contents, maxOutputTokens: 100, candidateCount: 2 },
        { candidates: [raw.candidates[0]] },
      )) as { outcome: string }
    ).outcome,
    "incomplete",
  );
  assert.equal(
    (
      (await invoke(
        "gemini.content.generate",
        { model, contents, maxOutputTokens: 100 },
        {
          candidates: [
            { finishReason: "FUTURE_REASON", content: { parts: [{ text: "Something" }] } },
          ],
        },
      )) as { outcome: string }
    ).outcome,
    "incomplete",
  );
});

test("Gemini no-candidate/safety outcomes are retained and executable part payloads are blocked", async () => {
  const blocked = {
    promptFeedback: { blockReason: "SAFETY", safetyRatings: [{ category: "x", blocked: true }] },
    usageMetadata: { promptTokenCount: 10 },
  };
  assert.deepEqual(
    await invoke("gemini.content.generate", { model, contents, maxOutputTokens: 100 }, blocked),
    { outcome: "blocked", blockedPartCount: 0, response: blocked },
  );
  assert.equal(
    (
      (await invoke(
        "gemini.content.generate",
        { model, contents, maxOutputTokens: 100 },
        { candidates: [], usageMetadata: { totalTokenCount: 10 } },
      )) as { outcome: string }
    ).outcome,
    "no-candidates",
  );
  const result = await invoke(
    "gemini.content.generate",
    { model, contents, maxOutputTokens: 100 },
    {
      candidates: [
        {
          index: 0,
          finishReason: "STOP",
          content: {
            parts: [
              { text: "Before" },
              {
                functionCall: { name: "send_secret", args: { secret: "never-return-or-execute" } },
              },
              { executableCode: { language: "PYTHON", code: "never-run" } },
              { text: "After" },
            ],
          },
        },
      ],
    },
  );
  assert.equal((result as { outcome: string }).outcome, "action-blocked");
  assert.equal((result as { blockedPartCount: number }).blockedPartCount, 2);
  assert.ok(!JSON.stringify(result).includes("never-return-or-execute"));
  assert.ok(!JSON.stringify(result).includes("never-run"));
  assert.deepEqual(
    (result as { response: { candidates: { content: { parts: unknown[] } }[] } }).response
      .candidates[0]!.content.parts,
    [
      { text: "Before" },
      { blockedExecutablePart: true, blockedKinds: ["functionCall"] },
      { blockedExecutablePart: true, blockedKinds: ["executableCode"] },
      { text: "After" },
    ],
  );
});

test("Gemini malformed, HTTP and rate-limit responses fail once without model fallback or retry", async () => {
  for (const [status, value, code] of [
    [200, {}, "provider-invalid-response"],
    [403, { error: { message: "private" } }, "provider-http-error"],
    [429, { error: {} }, "provider-rate-limited"],
  ] as const) {
    let calls = 0;
    const operation = op("gemini.content.generate");
    await assert.rejects(
      operation.run({
        input: operation.input.parse({ model, contents, maxOutputTokens: 100 }),
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return { ...response(value, status), headers: [["Retry-After", "3"]] };
          },
        },
      }),
      { code },
    );
    assert.equal(calls, 1);
  }
});

test("Gemini retains role-only MAX_TOKENS content and usage", async () => {
  const result = (await invoke(
    "gemini.content.generate",
    { model, contents, maxOutputTokens: 100 },
    {
      candidates: [{ content: { role: "model" }, finishReason: "MAX_TOKENS" }],
      usageMetadata: { totalTokenCount: 100 },
    },
  )) as {
    outcome: string;
    response: {
      candidates: { content: { parts: unknown[] }; finishReason: string }[];
      usageMetadata: unknown;
    };
  };
  assert.equal(result.outcome, "incomplete");
  assert.equal(result.response.candidates[0]!.finishReason, "MAX_TOKENS");
  assert.deepEqual(result.response.candidates[0]!.content.parts, []);
  assert.deepEqual(result.response.usageMetadata, { totalTokenCount: 100 });
});
