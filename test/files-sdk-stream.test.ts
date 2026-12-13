import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { filesHttp } from "./support/files-http.ts";
import { restorableService, sessionResponse } from "./support/sdk.ts";

const sdkModule = "../dist/sdk/index.js";
const storageModule = "../dist/sdk/storage.js";
const { createService } = (await import(sdkModule)) as typeof import("../src/sdk/index.ts");
const { workspace } = (await import(storageModule)) as typeof import("../src/sdk/storage.ts");

async function installedFilesBucket(t: TestContext) {
  const { app, id } = await filesHttp(t);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const service = await restorableService(
    {
      origin,
      appId: "a",
      fetch: (input, init) =>
        String(input).endsWith("/v1/session/restore")
          ? Promise.resolve(sessionResponse())
          : fetch(input, init),
    },
    undefined,
    createService,
  );
  t.after(() => service.signOut());
  return workspace(service, id).files.from("assets");
}

test("installed Files SDK streams an upload through fetch to Local Files", async (t) => {
  const bucket = await installedFilesBucket(t);
  const body = new Blob(["streamed bytes"]);
  const uploaded = await bucket.upload("stream", body.stream());
  assert.equal(uploaded.error, null);
  assert.equal(uploaded.data?.path, "stream");
  const downloaded = await bucket.download("stream");
  assert.equal(downloaded.error, null);
  assert.equal(await downloaded.data?.text(), "streamed bytes");
  assert.equal((await bucket.upload("blob", body)).error, null);
});

test("installed Files SDK replaces existing bytes only for boolean true", async (t) => {
  const bucket = await installedFilesBucket(t);
  assert.equal((await bucket.upload("file", "original")).error, null);
  for (const upsert of [undefined, false, "false", "true", 1]) {
    const result = await bucket.upload("file", "replacement", { upsert: upsert as boolean });
    assert.equal(result.error?.code, "files-already-exists");
    const downloaded = await bucket.download("file");
    assert.equal(downloaded.error, null);
    assert.equal(await downloaded.data?.text(), "original");
  }
  assert.equal((await bucket.upload("file", "replacement", { upsert: true })).error, null);
  const downloaded = await bucket.download("file");
  assert.equal(downloaded.error, null);
  assert.equal(await downloaded.data?.text(), "replacement");
});

test("installed Files SDK uploads typed and untyped empty bytes", async (t) => {
  const bucket = await installedFilesBucket(t);
  for (const [index, body] of [
    new Uint8Array(),
    new Blob([]),
    new Blob([], { type: "application/octet-stream" }),
    new Blob([], { type: "text/plain" }),
  ].entries()) {
    const path = `empty-${index}`;
    const uploaded = await bucket.upload(path, body);
    assert.equal(uploaded.error, null);
    const downloaded = await bucket.download(path);
    assert.equal(downloaded.error, null);
    assert.equal(downloaded.data?.size, 0);
    assert.equal(
      downloaded.data?.type,
      body instanceof Blob && body.type ? body.type : "application/octet-stream",
    );
  }
  assert.equal((await bucket.upload("bytes", new Uint8Array([65]))).error, null);
  assert.equal(await (await bucket.download("bytes")).data?.text(), "A");
});
