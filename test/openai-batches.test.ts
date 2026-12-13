import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { openaiProvider } from "../src/extensions/openai/operations.ts";
import type { ProviderRequest, ProviderResponse } from "../src/extensions/provider.ts";
import { ServiceError } from "../src/platform/errors.ts";

function named(name: string) {
  const op = openaiProvider.operations.find((op) => op.name === "openai.batches." + name);
  assert.ok(op);
  return op;
}
async function invoke(
  name: string,
  input: unknown,
  reply: (req: ProviderRequest) => ProviderResponse | Promise<ProviderResponse>,
) {
  const op = named(name);
  return op.run({
    input: op.input.parse(input),
    options: op.options.parse({ project: "proj_one" }),
    signal: AbortSignal.timeout(2000),
    upstream: {
      async request(req) {
        assert.equal(req.host, "https://api.openai.com/v1");
        assert.equal(Object.fromEntries(req.headers ?? [])["openai-project"], "proj_one");
        return reply(req);
      },
    },
  });
}
function response(text: string, status = 200, headers: [string, string][] = []): ProviderResponse {
  return { status, headers, body: Readable.from([text]) };
}
const json = (v: unknown) => response(JSON.stringify(v));
const batch = {
  id: "batch_example",
  object: "batch",
  input_file_id: "file-input",
  endpoint: "/v1/responses",
  completion_window: "24h",
  created_at: 10,
  status: "validating",
};
const file = {
  id: "file-input",
  object: "file",
  purpose: "batch",
  bytes: 230,
  filename: "batch-input.jsonl",
  created_at: 1,
};

test("OpenAI batch upload constructs a multipart purpose and individually tagged JSON lines for both supported endpoints", async () => {
  for (const endpoint of ["/v1/responses", "/v1/embeddings"]) {
    const requests = ["row-2", "row-1"].map((custom_id) => ({
      custom_id,
      body: { model: "example-model", input: "text\nwith delimiters" },
    }));
    const result = await invoke("upload-input", { endpoint, requests }, async (req) => {
      assert.equal(req.path, "/files");
      assert.equal(req.method, "POST");
      assert.ok(Buffer.isBuffer(req.body));
      const envelope = new Response(new Uint8Array(req.body), { headers: req.headers ?? [] });
      const form = await envelope.formData();
      assert.equal(form.get("purpose"), "batch");
      const attachment = form.get("file");
      assert.ok(attachment instanceof File);
      assert.equal(attachment.name, "batch-input.jsonl");
      const lines = (await attachment.text())
        .trimEnd()
        .split("\n")
        .map((row) => JSON.parse(row));
      assert.deepEqual(
        lines,
        requests.map(({ custom_id, body }) => ({
          custom_id,
          method: "POST",
          url: endpoint,
          body:
            endpoint === "/v1/responses"
              ? {
                  ...body,
                  store: false,
                  stream: false,
                  background: false,
                  tools: [],
                  tool_choice: "none",
                }
              : { ...body, encoding_format: "float" },
        })),
      );
      return json(file);
    });
    assert.deepEqual(result, file);
  }
});

test("OpenAI batch upload rejects duplicate row IDs, mixed models, oversized input and viewer-controlled endpoints before network access", async () => {
  const row = { custom_id: "a", body: { model: "m", input: "x" } };
  const input = { endpoint: "/v1/responses", requests: [row] };
  for (const invalid of [
    { ...input, requests: [row, row] },
    { ...input, requests: [row, { custom_id: "b", body: { model: "other", input: "y" } }] },
    { ...input, endpoint: "/v1/files" },
    { ...input, requests: [{ ...row, url: "https://other.invalid" }] },
    { ...input, requests: [{ ...row, body: { ...row.body, tools: [{}] } }] },
    { ...input, requests: [] },
  ])
    assert.equal(named("upload-input").input.safeParse(invalid).success, false);
  await assert.rejects(
    invoke(
      "upload-input",
      {
        ...input,
        requests: [{ ...row, body: { ...row.body, input: "a".repeat(2 * 1024 * 1024) } }],
      },
      () => assert.fail(),
    ),
    (e: unknown) => e instanceof ServiceError && e.code === "openai-batch-input-too-large",
  );
});

test("OpenAI batch create, native state, listing cursors and asynchronous cancellation use the documented routes", async () => {
  const inFile = { input_file_id: "file-input", endpoint: "/v1/responses" };
  assert.deepEqual(
    await invoke("create", inFile, (req) => {
      assert.equal(req.path, "/batches");
      assert.equal(req.method, "POST");
      assert.deepEqual(JSON.parse(String(req.body)), { ...inFile, completion_window: "24h" });
      return json(batch);
    }),
    batch,
  );
  const listing = {
    object: "list",
    data: [batch],
    first_id: batch.id,
    last_id: batch.id,
    has_more: true,
  };
  assert.deepEqual(
    await invoke("list", { limit: 3, after: "batch_previous" }, (req) => {
      assert.equal(req.path, "/batches?limit=3&after=batch_previous");
      assert.equal(req.method, "GET");
      return json(listing);
    }),
    listing,
  );
  const state = {
    ...batch,
    status: "cancelling",
    request_counts: { total: 2, completed: 1, failed: 0 },
  };
  for (const action of ["get", "cancel"])
    assert.deepEqual(
      await invoke(action, { batch_id: batch.id }, (req) => {
        assert.equal(req.method, action === "get" ? "GET" : "POST");
        assert.equal(req.body, undefined);
        assert.equal(req.path, "/batches/" + batch.id + (action === "cancel" ? "/cancel" : ""));
        return json(state);
      }),
      state,
    );
  assert.equal(named("get").input.safeParse({ batch_id: "batch_x/../../files" }).success, false);
  assert.equal(
    named("create").input.safeParse({ ...inFile, input_file_id: "https://other.invalid/file" })
      .success,
    false,
  );
});

test("OpenAI batch results distinguish pending files, out-of-order successful and failed rows, and reject mismatched identities", async () => {
  const ok = {
    id: "batch_req_2",
    custom_id: "row-2",
    response: { status_code: 200, request_id: "req_2", body: { usage: { total_tokens: 3 } } },
    error: null,
  };
  const failed = {
    id: "batch_req_1",
    custom_id: "row-1",
    response: null,
    error: { code: "batch_expired", message: "expired" },
  };
  for (const kind of ["output", "error"] as const) {
    const rows = kind === "output" ? [ok, failed] : [failed];
    const calls: string[] = [];
    const result = await invoke("results", { batch_id: batch.id, kind }, (req) => {
      calls.push(req.path);
      return calls.length === 1
        ? json({
            ...batch,
            status: "expired",
            output_file_id: "file-ok",
            error_file_id: "file-bad",
          })
        : response(rows.map((v) => JSON.stringify(v)).join("\n") + "\n");
    });
    const file_id = kind === "output" ? "file-ok" : "file-bad";
    assert.deepEqual(calls, ["/batches/batch_example", "/files/" + file_id + "/content"]);
    assert.deepEqual(result, { batch_id: batch.id, status: "expired", file_id, rows });
  }
  let calls = 0;
  assert.deepEqual(
    await invoke("results", { batch_id: batch.id, kind: "output" }, () => {
      calls++;
      return json(batch);
    }),
    { batch_id: batch.id, status: "validating", file_id: null, rows: [] },
  );
  assert.equal(calls, 1);
  for (const different of [
    { ...batch, id: "batch_wrong" },
    { ...batch, output_file_id: "file-a/../../elsewhere" },
  ]) {
    let calls = 0;
    await assert.rejects(
      invoke("results", { batch_id: batch.id, kind: "output" }, () => {
        calls++;
        return json(different);
      }),
      (e: unknown) => e instanceof ServiceError && e.code === "openai-invalid-response",
    );
    assert.equal(calls, 1);
  }
});

test("OpenAI batch row overflow, malformed files and rate limits remain explicit without retries or partial success", async () => {
  const row = JSON.stringify({
    id: "r",
    custom_id: "x",
    response: null,
    error: { code: "sample" },
  });
  for (const [payload, code] of [
    [(row + "\n").repeat(1001), "openai-response-too-large"],
    [row + "\n{", "openai-invalid-response"],
  ]) {
    let calls = 0;
    await assert.rejects(
      invoke("results", { batch_id: batch.id, kind: "output" }, () =>
        ++calls === 1 ? json({ ...batch, output_file_id: "file-out" }) : response(payload!),
      ),
      (e: unknown) => e instanceof ServiceError && e.code === code,
    );
    assert.equal(calls, 2);
  }
  let calls = 0;
  await assert.rejects(
    invoke("create", { input_file_id: "file-input", endpoint: "/v1/embeddings" }, () => {
      calls++;
      return response("private diagnostic", 429, [["retry-after", "11"]]);
    }),
    (e: unknown) => e instanceof ServiceError && e.code === "openai-rate-limited",
  );
  assert.equal(calls, 1);
});

test("OpenAI batch results reject malformed UTF-8 custom IDs and preserve valid Unicode IDs", async () => {
  const row = { id: "r", custom_id: "row-�-😀", response: null, error: { code: "sample" } };
  const valid = Buffer.from(JSON.stringify(row) + "\n");
  const invalid = Buffer.concat([
    Buffer.from('{"id":"r","custom_id":"row-'),
    Buffer.from([0x80]),
    Buffer.from('-😀","response":null,"error":{"code":"sample"}}\n'),
  ]);
  for (const payload of [valid, Buffer.concat([valid, invalid])]) {
    const calls: string[] = [];
    const result = invoke("results", { batch_id: batch.id, kind: "output" }, (req) => {
      calls.push(req.path);
      if (calls.length === 1) return json({ ...batch, output_file_id: "file-out" });
      return {
        status: 200,
        headers: [],
        body: Readable.from(Array.from(payload, (byte) => Buffer.from([byte]))),
      };
    });
    if (payload === valid)
      assert.deepEqual(await result, {
        batch_id: batch.id,
        status: batch.status,
        file_id: "file-out",
        rows: [row],
      });
    else
      await assert.rejects(result, {
        status: 502,
        code: "openai-invalid-response",
        upstream: "may-have-been-sent",
      });
    assert.deepEqual(calls, ["/batches/batch_example", "/files/file-out/content"]);
  }
});
