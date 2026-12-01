import assert from "node:assert/strict";
import { test } from "node:test";
import { S3Store } from "../src/files/s3.ts";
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

for (const backend of ["s3", "gcs"] as const)
  test(`${backend} signing validates every segment in the composed key`, async (t) => {
    const store = new S3Store({
      backend,
      endpoint: "https://objects.invalid",
      region: "us-east-1",
      bucket: "fixture",
      accessKeyId: "fixture",
      secretAccessKey: "fixture",
      forcePathStyle: true,
    });
    t.after(() => store.close());
    for (const key of [
      "./files/buckets/assets/report.csv",
      "w/files/buckets/./report.csv",
      "w/files/buckets/assets/reports/./old.csv",
      "w/files/buckets/assets/reports/../old.csv",
    ])
      await assert.rejects(store.signedGetUrl(key, 60), {
        status: 400,
        fields: [{ path: "path", rule: "use-authenticated-download-for-legacy-dot-segments" }],
      });
    const key = "w/files/buckets/assets/reports/q.v1.csv";
    const signed = new URL(await store.signedGetUrl(key, 60));
    assert.equal(signed.pathname, `/fixture/${key}`);
    assert.ok(signed.searchParams.has("X-Amz-Signature"));
  });
