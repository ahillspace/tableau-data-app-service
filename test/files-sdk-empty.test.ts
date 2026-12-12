import assert from "node:assert/strict";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";
import { restorableService, sessionResponse } from "./support/sdk.ts";

const sdkModule = "../dist/sdk/index.js";
const storageModule = "../dist/sdk/storage.js";
const { createService } = (await import(sdkModule)) as typeof import("../src/sdk/index.ts");
const { workspace } = (await import(storageModule)) as typeof import("../src/sdk/storage.ts");

test("installed Files SDK uploads empty bytes without an explicit media type", async (t) => {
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
  const bucket = workspace(service, id).files.from("assets");
  for (const [index, body] of [
    new Uint8Array(),
    new Blob([]),
    new Blob([], { type: "application/octet-stream" }),
  ].entries()) {
    const path = `empty-${index}`;
    const uploaded = await bucket.upload(path, body);
    assert.equal(uploaded.error, null);
    const downloaded = await bucket.download(path);
    assert.equal(downloaded.error, null);
    assert.equal(downloaded.data?.size, 0);
    assert.equal(downloaded.data?.type, "application/octet-stream");
  }
  assert.equal((await bucket.upload("bytes", new Uint8Array([65]))).error, null);
  assert.equal(await (await bucket.download("bytes")).data?.text(), "A");
});
