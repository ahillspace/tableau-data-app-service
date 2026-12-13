import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import type { Definition } from "../src/contracts/operator.ts";
import { anthropicProvider, anthropicVersion } from "../src/extensions/anthropic/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { restorableService, sessionResponse } from "./support/sdk.ts";

const template = JSON.parse(
  readFileSync(new URL("../src/catalog/templates/anthropic.json", import.meta.url), "utf8"),
);
const operation = (name: string) => {
  const value = anthropicProvider.operations.find((op) => op.name === name);
  assert.ok(value);
  return value;
};
const generated = (reason = "end_turn") => ({
  id: "msg_fixture",
  type: "message",
  role: "assistant",
  model: "model-selected-by-app",
  content: [
    { type: "text", text: "First" },
    { type: "text", text: "Second", citations: [] },
    { type: "future_block", payload: { retained: true } },
  ],
  stop_reason: reason,
  stop_sequence: null,
  usage: { input_tokens: 12, output_tokens: 6, cache_read_input_tokens: 3 },
  stop_details: { retained: true },
});
const prompt = {
  model: "model-selected-by-app",
  max_tokens: 128,
  messages: [
    { role: "user", content: "Report" },
    { role: "assistant", content: "Which period?" },
    { role: "user", content: [{ type: "text", text: "This week" }] },
  ],
};

test("Anthropic template and operation bindings validate without OAuth or tenant wildcards", () => {
  assert.ok(definitionTemplateSchema.safeParse(template.definition).success);
  assert.deepEqual(template.definition.apiHosts, ["https://api.anthropic.com"]);
  assert.deepEqual(template.definition.credentialPlacement, { kind: "bearer" });
  const extensions = new Extensions({ providerPackages: [anthropicProvider] });
  const definition = { ...template.definition, id: "claude" } as Definition;
  assert.equal(
    extensions.resolve(
      "anthropic.messages.create",
      { contractMajor: 1, enabled: true, options: {} },
      definition,
    ).ready,
    true,
  );
  const outgoing = { target: "/v1/messages", headers: [] as [string, string][] };
  placeCredential(outgoing, template.definition.credentialPlacement, {
    input: { kind: "token", value: "synthetic-key" },
  });
  assert.deepEqual(outgoing.headers, [["authorization", "Bearer synthetic-key"]]);
  const create = operation("anthropic.messages.create");
  assert.equal(create.input.safeParse({ ...prompt, tools: [{ name: "run" }] }).success, false);
  assert.equal(create.input.safeParse({ ...prompt, stream: true }).success, false);
  assert.equal(create.input.safeParse({ ...prompt, model: undefined }).success, false);
  assert.equal(create.input.safeParse({ ...prompt, max_tokens: 0 }).success, false);
  for (const parameter of ["temperature", "top_p", "top_k"])
    assert.equal(create.input.safeParse({ ...prompt, [parameter]: 1 }).success, false);
});

test("Anthropic discovery, counting and generation preserve content, usage and explicit model across one request each", async () => {
  const requests: ProviderRequest[] = [];
  async function call(
    name: string,
    input: unknown,
    value: unknown,
    options: unknown = { workspaceId: "wrkspc_fixture" },
  ) {
    const op = operation(name);
    return op.run({
      input: op.input.parse(input),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          requests.push(request);
          return { status: 200, headers: [], body: Readable.from([JSON.stringify(value)]) };
        },
      },
    });
  }
  const models = {
    data: [
      {
        id: "model-selected-by-app",
        type: "model",
        display_name: "Fixture Model",
        capabilities: { retained: true },
      },
    ],
    first_id: "model-selected-by-app",
    last_id: "model-selected-by-app",
    has_more: true,
  };
  assert.deepEqual(
    await call("anthropic.models.list", { after_id: "opaque+id", limit: 20 }, models),
    models,
  );
  const { max_tokens: _limit, ...count } = prompt;
  assert.deepEqual(await call("anthropic.messages.count-tokens", count, { input_tokens: 12 }), {
    input_tokens: 12,
  });
  assert.deepEqual(await call("anthropic.messages.create", prompt, generated()), generated());
  assert.deepEqual(
    requests.map((r) => [r.method, r.path]),
    [
      ["GET", "/v1/models?after_id=opaque%2Bid&limit=20"],
      ["POST", "/v1/messages/count_tokens"],
      ["POST", "/v1/messages"],
    ],
  );
  for (const request of requests) {
    assert.equal(request.host, "https://api.anthropic.com");
    assert.ok(
      request.headers?.some(
        ([key, value]) => key === "anthropic-version" && value === anthropicVersion,
      ),
    );
    assert.ok(
      request.headers?.some(
        ([key, value]) => key === "anthropic-workspace-id" && value === "wrkspc_fixture",
      ),
    );
  }
  const body = JSON.parse(String(requests[2]!.body));
  assert.deepEqual(body, { ...prompt, stream: false });
  assert.equal("max_tokens" in JSON.parse(String(requests[1]!.body)), false);
  for (const reason of ["refusal", "max_tokens", "future_stop_reason"]) {
    const result = generated(reason);
    assert.deepEqual(await call("anthropic.messages.create", prompt, result, {}), result);
    assert.ok(!requests.at(-1)!.headers?.some(([key]) => key === "anthropic-workspace-id"));
  }
});

test("Anthropic malformed successes, provider errors and 429 produce bounded errors without retry", async () => {
  for (const [status, value, code] of [
    [200, { type: "error", error: { message: "private" } }, "provider-invalid-response"],
    [401, { type: "error", error: { message: "synthetic-key" } }, "provider-http-error"],
    [429, { type: "error" }, "provider-rate-limited"],
  ] as const) {
    let calls = 0;
    const op = operation("anthropic.messages.create");
    await assert.rejects(
      op.run({
        input: prompt,
        options: {},
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            calls++;
            return {
              status,
              headers: [["retry-after", "9"]],
              body: Readable.from([JSON.stringify(value)]),
            };
          },
        },
      }),
      (error: unknown) =>
        error instanceof ServiceError &&
        error.code === code &&
        !/private|synthetic-key/.test(error.message) &&
        (status !== 429 || error.retryAfterSeconds === 9),
    );
    assert.equal(calls, 1);
  }
});

test("the actual browser SDK preserves native inference SSE and provider errors with redirect following disabled", async () => {
  const nativeCalls: RequestInit[] = [];
  let response = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode('event: message_start\ndata: {"type":"message_start"}\n\n'),
          );
          controller.enqueue(
            new TextEncoder().encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'),
          );
          controller.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  const service = await restorableService({
    origin: "https://service.test",
    appId: "fixture",
    attribution: {},
    fetch: (async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/session/restore")
        return sessionResponse({
          bearer: "fixture-bearer",
          session: {
            identity: {},
            appId: "fixture",
            attribution: {},
            expiresAt: "2999-01-01T00:00:00Z",
          },
        });
      assert.equal(path, "/v1/native/claude/v1/messages");
      nativeCalls.push(init!);
      return response();
    }) as typeof fetch,
  });
  assert.equal(await service.restore(), true);
  const streamed = await service.fetch("claude", "/v1/messages", {
    method: "POST",
    headers: { "anthropic-version": anthropicVersion, "content-type": "application/json" },
    body: JSON.stringify({ ...prompt, stream: true }),
  });
  assert.equal(streamed.headers.get("content-type"), "text/event-stream");
  assert.match(await streamed.text(), /event: message_stop/);
  assert.equal(nativeCalls[0]!.redirect, "error");
  response = () =>
    new Response('{"type":"error"}', { status: 429, headers: { "retry-after": "9" } });
  const rejected = await service.fetch("claude", "/v1/messages", { method: "POST", body: "{}" });
  assert.equal(rejected.status, 429);
  assert.equal(rejected.headers.get("retry-after"), "9");
  assert.equal(nativeCalls.length, 2);
});

test("Claude structured-output batches keep task IDs and processing counts and exclude result URLs", async () => {
  const id = "msgbatch_TestA";
  const batch = {
    id,
    type: "message_batch",
    processing_status: "in_progress",
    created_at: "2026-01-01T00:00:00Z",
    expires_at: "2026-01-02T00:00:00Z",
    ended_at: null,
    cancel_initiated_at: null,
    request_counts: { processing: 1, succeeded: 0, errored: 0, canceled: 0, expired: 0 },
  };
  const output_config = {
    format: {
      type: "json_schema",
      schema: {
        type: "object",
        properties: { total: { type: "number" } },
        required: ["total"],
        additionalProperties: false,
      },
    },
  };
  const item = { custom_id: "row-1", params: { ...prompt, output_config } };
  const calls: ProviderRequest[] = [];
  async function run(name: string, input: unknown, result: unknown) {
    const m = operation("anthropic." + name);
    return m.run({
      input: m.input.parse(input),
      options: { workspaceId: "wrkspc_fixture" },
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(r) {
          calls.push(r);
          return { status: 200, headers: [], body: Readable.from([JSON.stringify(result)]) };
        },
      },
    });
  }
  assert.ok(operation("anthropic.messages.create").input.safeParse(item.params).success);
  assert.deepEqual(
    await run(
      "batches.create",
      { requests: [item] },
      { ...batch, results_url: "https://other.invalid/?token=private" },
    ),
    batch,
  );
  assert.deepEqual(JSON.parse(String(calls[0]?.body)), { requests: [item] });
  assert.deepEqual(await run("batches.get", { batchId: id }, batch), batch);
  await run(
    "batches.list",
    { after_id: id },
    { data: [batch], first_id: id, last_id: id, has_more: false },
  );
  const canceling = { ...batch, processing_status: "canceling" };
  assert.deepEqual(await run("batches.cancel", { batchId: id }, canceling), canceling);
  assert.deepEqual(
    calls.map((r) => [r.method, r.path]),
    [
      ["POST", "/v1/messages/batches"],
      ["GET", "/v1/messages/batches/" + id],
      ["GET", "/v1/messages/batches?limit=20&after_id=" + id],
      ["POST", "/v1/messages/batches/" + id + "/cancel"],
    ],
  );
  assert.ok(
    !operation("anthropic.batches.create").input.safeParse({ requests: [item, item] }).success,
  );
  assert.ok(
    !operation("anthropic.batches.list").input.safeParse({ after_id: id, before_id: id }).success,
  );
});
test("Claude JSON Lines batch results retain mixed outcomes by custom ID and reject malformed or truncated lines", async () => {
  const id = "msgbatch_TestB",
    rows = [
      { custom_id: "row2", result: { type: "expired" } },
      { custom_id: "row3", result: { type: "succeeded", message: generated() } },
      {
        custom_id: "row1",
        result: {
          type: "errored",
          error: { type: "error", error: { type: "invalid_request_error" } },
        },
      },
    ];
  const method = operation("anthropic.batches.results");
  const run = (text: string, status = 200) =>
    method.run({
      input: { batchId: id },
      options: {},
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(r) {
          assert.equal(r.path, "/v1/messages/batches/" + id + "/results");
          assert.equal(r.method, "GET");
          return { status, headers: [], body: Readable.from([text.slice(0, 10), text.slice(10)]) };
        },
      },
    });
  const wire = rows.map((r) => JSON.stringify(r));
  assert.deepEqual(await run(wire.join("\r\n") + "\r\n"), rows);
  for (const broken of [wire[0] + "\n{", wire[0] + "\n\n" + wire[1], [wire[0], wire[0]].join("\n")])
    await assert.rejects(run(broken), { code: "provider-invalid-response" });
  await assert.rejects(run(Array(1001).fill(wire[0]).join("\n")), {
    code: "provider-response-too-large",
  });
  await assert.rejects(run("private diagnostic", 429), { code: "provider-rate-limited" });
});

test("Claude generation bindings enforce configured model lists before dispatching any request", async () => {
  const registry = new Extensions({ providerPackages: [anthropicProvider] });
  const definition = { ...template.definition, id: "claude" } as Definition;
  const batch = {
    id: "msgbatch_fixture",
    type: "message_batch",
    processing_status: "in_progress",
    created_at: "2026-01-01T00:00:00Z",
    expires_at: "2026-01-02T00:00:00Z",
    ended_at: null,
    cancel_initiated_at: null,
    request_counts: { processing: 2, succeeded: 0, errored: 0, canceled: 0, expired: 0 },
  };
  for (const name of [
    "anthropic.messages.create",
    "anthropic.batches.create",
    "anthropic.messages.count-tokens",
  ]) {
    assert.match(
      JSON.stringify(registry.operationContract("anthropic", name)?.options),
      /"allowedModels"/,
    );
    for (const allowedModels of [undefined, [prompt.model]]) {
      const binding = {
        contractMajor: 1,
        enabled: true,
        options: allowedModels ? { allowedModels } : {},
      };
      assert.deepEqual(
        registry.validateBindings({ ...definition, operations: { [name]: binding } }).errors,
        [],
      );
      const resolved = registry.resolve(name, binding, definition);
      assert.ok(resolved.ready);
      const op = resolved.installed.operation;
      for (const rejected of [false, true]) {
        const disallowed = { ...prompt, model: "other-model" };
        const { max_tokens: _tokens, ...count } = rejected ? disallowed : prompt;
        const input =
          name === "anthropic.batches.create"
            ? {
                requests: [
                  { custom_id: "first", params: prompt },
                  { custom_id: "second", params: rejected ? disallowed : prompt },
                ],
              }
            : name === "anthropic.messages.count-tokens"
              ? count
              : rejected
                ? disallowed
                : prompt;
        let calls = 0;
        const run = () =>
          op.run({
            input: op.input.parse(input),
            options: resolved.options,
            signal: AbortSignal.timeout(1000),
            upstream: {
              async request(request) {
                calls++;
                assert.equal(String(request.body).includes("allowedModels"), false);
                return {
                  status: 200,
                  headers: [],
                  body: Readable.from([
                    JSON.stringify(
                      name === "anthropic.batches.create"
                        ? batch
                        : name === "anthropic.messages.count-tokens"
                          ? { input_tokens: 12 }
                          : generated(),
                    ),
                  ]),
                };
              },
            },
          });
        if (allowedModels && rejected) {
          await assert.rejects(
            run,
            (error: unknown) =>
              error instanceof ServiceError &&
              error.code === "anthropic-model-not-allowed" &&
              error.upstream === "not-sent",
          );
          assert.equal(calls, 0);
        } else {
          await run();
          assert.equal(calls, 1);
        }
      }
    }
  }
});
