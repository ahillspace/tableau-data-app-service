import assert from "node:assert/strict";
import { test } from "node:test";
import { filesConfiguration } from "../src/files/config.ts";
import { S3Store } from "../src/files/s3.ts";

test("S3 Files starts with absent, empty and explicit optional regions", async () => {
  for (const region of [undefined, "", "eu-west-1"]) {
    const config = filesConfiguration({
      FILES_S3_ENDPOINT: "https://s3.example.test",
      FILES_S3_BUCKET: "files-test",
      FILES_S3_ACCESS_KEY_ID: "synthetic-key",
      FILES_S3_SECRET_ACCESS_KEY: "synthetic-secret",
      FILES_S3_REGION: region,
    });
    assert.ok(config && "backend" in config && config.backend === "s3");
    const store = new S3Store(config);
    await store.close();
    assert.equal(config.region, region || "us-east-1");
  }
});
