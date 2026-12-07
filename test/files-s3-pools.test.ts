import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { test } from "node:test";
import { S3Store } from "../src/files/s3.ts";

test("open object streams do not hold back bucket checks on the same store", async (t) => {
  const held: ServerResponse[] = [];
  const server = createServer((request, response) => {
    if (request.method === "HEAD") {
      response.writeHead(200, { "content-length": "0" });
      response.end();
      return;
    }
    // An object download that starts and then stalls, like a slow reader.
    response.writeHead(200, { "content-type": "text/plain", "content-length": "1000000" });
    response.write("x");
    held.push(response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No local object store address");
  const store = new S3Store({
    backend: "s3",
    endpoint: `http://127.0.0.1:${address.port}`,
    region: "us-east-1",
    bucket: "pool-bucket",
    accessKeyId: "synthetic",
    secretAccessKey: "synthetic",
    forcePathStyle: true,
  });
  t.after(async () => {
    for (const response of held) response.destroy();
    await store.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const objects = await Promise.all(
    Array.from({ length: 60 }, (_, i) => store.getObject(`ws/files/buckets/assets/${i}.txt`)),
  );
  assert.equal(objects[0]?.size, 1000000);
  const check = store.bucketExists("ws", "assets");
  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error("bucket check queued behind object streams")), 2000).unref(),
  );
  assert.equal(await Promise.race([check, timeout]), true);
  for (const object of objects) object.body.destroy();
});
