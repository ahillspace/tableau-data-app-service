import assert from "node:assert/strict";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";

test("Files rejects new trailing-slash objects and preserves exact legacy access", async (t) => {
  const { app, bucket, store, id } = await filesHttp(t);
  const upload = await app.inject({
    method: "POST",
    url: `${bucket}/objects?path=folder/`,
    payload: "bytes",
    headers: { "content-type": "text/plain" },
  });
  assert.equal(upload.statusCode, 400);
  await store.putObject({ key: `${id}/files/buckets/assets/legacy/`, body: Buffer.from("legacy") });
  assert.equal((await app.inject(`${bucket}/objects?path=legacy/`)).body, "legacy");
  const removed = await app.inject({
    method: "POST",
    url: `${bucket}/remove`,
    payload: { paths: ["legacy/"] },
  });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.equal((await app.inject(`${bucket}/objects?path=legacy/`)).statusCode, 404);
});
