import assert from "node:assert/strict";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";

test("Files rejects new dot-segment keys while preserving existing exact key access", async (t) => {
  const { app, bucket, store, id } = await filesHttp(t);
  const upload = await app.inject({
    method: "POST",
    url: `${bucket}/objects?path=reports/./q.csv`,
    payload: "bytes",
    headers: { "content-type": "text/csv" },
  });
  assert.equal(upload.statusCode, 400);
  const ordinary = await app.inject({
    method: "POST",
    url: `${bucket}/objects?path=reports/q.v1.csv`,
    payload: "bytes",
    headers: { "content-type": "text/csv" },
  });
  assert.equal(ordinary.statusCode, 200);
  await store.putObject({
    key: `${id}/files/buckets/assets/reports/./old.csv`,
    body: Buffer.from("legacy"),
  });
  assert.equal((await app.inject(`${bucket}/objects?path=reports/./old.csv`)).body, "legacy");
  const removed = await app.inject({
    method: "POST",
    url: `${bucket}/remove`,
    payload: { paths: ["reports/./old.csv"] },
  });
  assert.equal(removed.statusCode, 200);
});
