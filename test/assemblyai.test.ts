import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { assemblyaiProvider } from "../src/extensions/assemblyai/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { restorableService, sessionResponse } from "./support/sdk.ts";

const id = "12345678-1234-4234-8234-123456789abc";
const uploadUrl = "https://cdn.assemblyai.com/upload/12345678-1234-4234-8234-123456789abc";
const options = { apiOrigin: "https://api.eu.assemblyai.com" };
const op = (name: string) => {
  const o = assemblyaiProvider.operations.find((v) => v.name === name);
  assert.ok(o);
  return o;
};
async function invoke(
  name: string,
  input: unknown,
  v: unknown,
  capture?: (r: ProviderRequest) => void,
  status = 200,
) {
  const o = op(name);
  return o.run({
    input: o.input.parse(input),
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return { status, headers: [], body: Readable.from([JSON.stringify(v)]) };
      },
    },
  });
}
test("AssemblyAI US/EU raw API key placement is distinct from Bearer, with no arbitrary remote audio or callbacks", () => {
  new Extensions({ providerPackages: [assemblyaiProvider] });
  for (const region of ["us", "eu"]) {
    const t = JSON.parse(
      readFileSync(
        new URL(`../src/catalog/templates/assemblyai-${region}.json`, import.meta.url),
        "utf8",
      ),
    );
    assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
    assert.deepEqual(t.definition.apiHosts, [
      region === "us" ? "https://api.assemblyai.com" : "https://api.eu.assemblyai.com",
    ]);
    const r = { target: "/v2/transcript", headers: [] as [string, string][] };
    placeCredential(r, t.definition.credentialPlacement, {
      input: { kind: "token", value: "fixture" },
    });
    assert.deepEqual(r.headers, [["Authorization", "fixture"]]);
  }
  const input = { uploadUrl, speechModels: ["assemblyai-stt-3-7"], audioEndAtMs: 60000 };
  for (const bad of [
    "https://evil.example/file.wav",
    "https://cdn.assemblyai.com.evil.example/upload/id",
    "https://cdn.assemblyai.com/upload/../elsewhere",
    "https://user@cdn.assemblyai.com/upload/id",
  ]) {
    assert.equal(
      op("assemblyai.transcripts.create").input.safeParse({ ...input, uploadUrl: bad }).success,
      false,
    );
  }
  assert.equal(
    op("assemblyai.transcripts.create").input.safeParse({
      ...input,
      webhook_url: "https://evil.example",
    }).success,
    false,
  );
  assert.equal(
    op("assemblyai.transcripts.create").input.safeParse({ ...input, audioEndAtMs: 600001 }).success,
    false,
  );
});
test("AssemblyAI uploads decoded native bytes then submits one clipped explicitly modeled job", async () => {
  const requests: ProviderRequest[] = [];
  const capture = (r: ProviderRequest) => requests.push(r);
  const bytes = Buffer.from("RIFF-fixture-audio");
  assert.deepEqual(
    await invoke(
      "assemblyai.audio.upload",
      { audioBase64: bytes.toString("base64") },
      { upload_url: uploadUrl },
      capture,
    ),
    { upload_url: uploadUrl },
  );
  const queued = await invoke(
    "assemblyai.transcripts.create",
    {
      uploadUrl,
      speechModels: ["assemblyai-stt-3-7"],
      audioEndAtMs: 60000,
      audioStartFromMs: 1000,
    },
    { id, status: "queued", audio_url: uploadUrl, text: null },
    capture,
  );
  assert.equal(requests[0]!.path, "/v2/upload");
  assert.deepEqual(requests[0]!.body, bytes);
  assert.ok(
    requests[0]!.headers?.some(
      ([k, v]) => k === "content-type" && v === "application/octet-stream",
    ),
  );
  assert.equal(requests[1]!.host, options.apiOrigin);
  assert.equal(requests[1]!.path, "/v2/transcript");
  assert.deepEqual(JSON.parse(String(requests[1]!.body)), {
    audio_url: uploadUrl,
    speech_models: ["assemblyai-stt-3-7"],
    audio_end_at: 60000,
    audio_start_from: 1000,
    language_detection: true,
    speaker_labels: false,
  });
  assert.equal((queued as { id: string }).id, id);
  assert.equal((queued as { status: string }).status, "queued");
  assert.ok(!JSON.stringify(queued).includes(uploadUrl));
});
test("AssemblyAI retains job state and completed text/word confidence while bounding local projections", async () => {
  let r: ProviderRequest | undefined;
  const word = { text: "hello", start: 0, end: 100, confidence: 0.9, speaker: "A" };
  const v = {
    id,
    status: "completed",
    text: "x".repeat(100001),
    words: Array.from({ length: 5001 }, () => word),
    confidence: 0.9,
    audio_duration: 2,
    language_code: "en",
    speech_model_used: "assemblyai-stt-3-7",
    audio_url: uploadUrl,
    webhook_auth_header_value: "private",
  };
  const result = (await invoke("assemblyai.transcripts.get", { transcriptId: id }, v, (x) => {
    r = x;
  })) as { text: string; words: unknown[]; textTruncated: boolean; wordsTruncated: boolean };
  assert.equal(r?.path, `/v2/transcript/${id}`);
  assert.equal(r?.method, "GET");
  assert.equal(result.text.length, 100000);
  assert.equal(result.words.length, 5000);
  assert.equal(result.textTruncated, true);
  assert.equal(result.wordsTruncated, true);
  assert.ok(!JSON.stringify(result).includes("private"));
  for (const status of ["processing", "error"]) {
    const result = (await invoke(
      "assemblyai.transcripts.get",
      { transcriptId: id },
      { id, status, error: "private failure URL" },
    )) as { status: string; error: unknown };
    assert.equal(result.status, status);
    assert.deepEqual(result.error, status === "error" ? { code: "transcription-failed" } : null);
  }
});
test("AssemblyAI invalid/mismatched/completed-without-text results and oversized uploads fail closed", async () => {
  await assert.rejects(
    invoke(
      "assemblyai.transcripts.get",
      { transcriptId: id },
      { id, status: "completed", text: null },
    ),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(
    invoke(
      "assemblyai.transcripts.get",
      { transcriptId: id },
      { id: "22345678-1234-4234-8234-123456789abc", status: "queued" },
    ),
    { code: "provider-invalid-response" },
  );
  assert.equal(
    op("assemblyai.audio.upload").input.safeParse({
      audioBase64: Buffer.alloc(1048577).toString("base64"),
    }).success,
    false,
  );
  let calls = 0;
  await assert.rejects(
    invoke(
      "assemblyai.transcripts.get",
      { transcriptId: id },
      { error: "private" },
      () => calls++,
      429,
    ),
    { code: "provider-rate-limited" },
  );
  assert.equal(calls, 1);
});
test("actual SDK native upload preserves a file stream, redirect following disabled and upstream status", async () => {
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array([82, 73, 70, 70]));
      c.close();
    },
  });
  let captured: RequestInit | undefined;
  const service = await restorableService({
    origin: "https://service.test",
    appId: "fixture",
    attribution: {},
    fetch: (async (url, init) => {
      if (new URL(String(url)).pathname === "/v1/session/restore")
        return sessionResponse({
          bearer: "fixture-bearer",
          session: {
            identity: {},
            appId: "fixture",
            attribution: {},
            expiresAt: "2999-01-01T00:00:00Z",
          },
        });
      assert.equal(new URL(String(url)).pathname, "/v1/native/assemblyai/v2/upload");
      captured = init;
      return Response.json({ upload_url: uploadUrl });
    }) as typeof fetch,
  });
  await service.restore();
  const response = await service.fetch("assemblyai", "/v2/upload", {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: stream,
    duplex: "half",
  } as RequestInit);
  assert.equal(captured?.body, stream);
  assert.equal(captured?.redirect, "error");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { upload_url: uploadUrl });
});
