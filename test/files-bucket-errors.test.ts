import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { S3Store } from "../src/files/s3.ts";
import { filesHttp } from "./support/files-http.ts";

for (const status of [403, 503]) {
  for (const failedPage of [1, 2]) {
    test(`Files bucket listing preserves storage ${status} on page ${failedPage}`, {
      timeout: 15000,
    }, async (t) => {
      let failed = true;
      const server = createServer((request, response) => {
        request.resume();
        const url = new URL(request.url ?? "/", "http://local");
        const page = url.searchParams.has("continuation-token") ? 2 : 1;
        response.setHeader("content-type", "application/xml");
        if (failed && page === failedPage) {
          response.writeHead(status);
          response.end(
            `<Error><Code>${status === 403 ? "AccessDenied" : "ServiceUnavailable"}</Code></Error>`,
          );
          return;
        }
        const prefix = url.searchParams.get("prefix");
        response.end(
          `<ListBucketResult><IsTruncated>${page === 1}</IsTruncated>${page === 1 ? "<NextContinuationToken>second</NextContinuationToken>" : ""}<Contents><Key>${prefix}${page === 1 ? "z" : "a"}.json</Key></Contents></ListBucketResult>`,
        );
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const store = new S3Store({
        backend: "s3",
        endpoint: `http://127.0.0.1:${address.port}`,
        region: "us-east-1",
        bucket: "synthetic",
        accessKeyId: "synthetic-access",
        secretAccessKey: "synthetic-secret",
        forcePathStyle: true,
      });
      t.after(async () => {
        await store.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      });
      const { app, base } = await filesHttp(t, store);
      const result = await app.inject(base);
      assert.equal(result.statusCode, status === 403 ? 403 : 502, result.body);
      const error = result.json().error;
      assert.equal(error.code, status === 403 ? "files-forbidden" : "files-backend-error");
      if (status === 503) assert.deepEqual(error.fields, [{ path: "storage", rule: "s3:503" }]);
      assert.equal(result.json().data, undefined);
      failed = false;
      const restored = await app.inject(base);
      assert.equal(restored.statusCode, 200, restored.body);
      assert.deepEqual(restored.json().data, [{ name: "a" }, { name: "z" }]);
    });
  }
}
