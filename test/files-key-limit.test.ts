import assert from "node:assert/strict";
import { test } from "node:test";
import { S3Store } from "../src/files/s3.ts";

test("remote Files rejects complete overlength ASCII and Unicode keys before a request", async () => {
  const store = new S3Store({
    backend: "s3",
    endpoint: "http://127.0.0.1:1",
    region: "us-east-1",
    bucket: "test",
    accessKeyId: "test",
    secretAccessKey: "test",
    forcePathStyle: true,
  });
  try {
    for (const key of ["w/files/buckets/assets/" + "a".repeat(1024), "é".repeat(513)])
      await assert.rejects(store.putObject({ key, body: Buffer.from("x") }), {
        code: "invalid-request",
        status: 400,
      });
  } finally {
    await store.close();
  }
});
