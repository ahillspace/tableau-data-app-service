import assert from "node:assert/strict";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";
import { restorableService, sessionResponse } from "./support/sdk.ts";

const sdkModule = "../dist/sdk/index.js";
const storageModule = "../dist/sdk/storage.js";
const { createService } = (await import(sdkModule)) as typeof import("../src/sdk/index.ts");
const { workspace } = (await import(storageModule)) as typeof import("../src/sdk/storage.ts");

test("installed Files SDK streams an upload through fetch to Local Files", async (t) => {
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
  const body = new Blob(["streamed bytes"]);
  const uploaded = await bucket.upload("stream", body.stream());
  assert.equal(uploaded.error, null);
  assert.equal(uploaded.data?.path, "stream");
  const downloaded = await bucket.download("stream");
  assert.equal(downloaded.error, null);
  assert.equal(await downloaded.data?.text(), "streamed bytes");
  assert.equal((await bucket.upload("blob", body)).error, null);
});
