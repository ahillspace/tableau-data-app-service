import assert from "node:assert/strict";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";

const storageModule = "../dist/sdk/storage.js";
const sdkModule = "../dist/sdk/index.js";
const { workspace } = (await import(storageModule)) as typeof import("../src/sdk/storage.ts");
const { ServiceError } = (await import(sdkModule)) as typeof import("../src/sdk/index.ts");

test("Files SDK replaces existing bytes only for boolean true", async (t) => {
  const { app, id, bucket } = await filesHttp(t);
  const files = workspace(
    {
      request: async (path, init = {}) => {
        const response = await app.inject({
          method: "POST",
          url: path,
          payload: String(init.body),
          headers: { "content-type": "text/plain" },
        });
        if (response.statusCode !== 200) {
          const error = response.json().error;
          throw new ServiceError(error.code, error.message, response.statusCode);
        }
        return new Response(response.body);
      },
    },
    id,
  ).files.from("assets");
  assert.equal((await files.upload("file", "original")).error, null);
  for (const upsert of [undefined, false, "false", "true", 1]) {
    const result = await files.upload("file", "replacement", { upsert: upsert as boolean });
    assert.equal(result.error?.code, "files-already-exists");
    assert.equal((await app.inject(`${bucket}/objects?path=file`)).body, "original");
  }
  assert.equal((await files.upload("file", "replacement", { upsert: true })).error, null);
  assert.equal((await app.inject(`${bucket}/objects?path=file`)).body, "replacement");
});
