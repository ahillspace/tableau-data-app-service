import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, get, type ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { Readable } from "node:stream";
import { test } from "node:test";
import { S3Store } from "../src/files/s3.ts";
import { filesHttp } from "./support/files-http.ts";

const { open } = fs;

async function within<T>(pending: Promise<T>): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("download lifecycle event timed out")), 1000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

test("first-byte local download failures return service errors without attachment metadata", async (t) => {
  const { app, store, id, bucket } = await filesHttp(t);
  await store.putObject({
    key: `${id}/files/buckets/assets/file`,
    body: Buffer.from("preserved"),
    contentType: "image/png",
  });
  const signed = await app.inject({
    method: "POST",
    url: `${bucket}/sign`,
    payload: { path: "file", expiresIn: 60 },
  });
  assert.equal(signed.statusCode, 200, signed.body);
  const link = new URL(signed.json().data.signedUrl);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  let failedReads = 0;
  fs.open = (async (path, ...options) => {
    const handle = await Reflect.apply(open, fs, [path, ...options]);
    if (String(path).endsWith(".bin")) {
      t.mock.method(handle, "read", async () => {
        failedReads++;
        throw Object.assign(new Error("fixture read fault"), { code: "EIO" });
      });
    }
    return handle;
  }) as typeof open;
  syncBuiltinESMExports();
  try {
    for (const [url, browser] of [
      [`${bucket}/objects?path=file`, false],
      [`${link.pathname}${link.search}`, false],
      [`${link.pathname}${link.search}&download=1`, true],
    ] as const) {
      const response = await fetch(`${origin}${url}`, {
        headers: browser ? { "sec-fetch-dest": "document" } : {},
      });
      const body = await response.text();
      assert.equal(response.status, 502, body);
      assert.equal(response.headers.get("content-disposition"), null);
      assert.equal(response.headers.get("etag"), null);
      if (browser) {
        assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
        assert.match(body, /files-backend-error/);
      } else {
        assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
        assert.equal(JSON.parse(body).error.code, "files-backend-error");
        assert.deepEqual(JSON.parse(body).error.fields, [{ path: "storage", rule: "local:EIO" }]);
      }
    }
    assert.equal(failedReads, 3);
  } finally {
    fs.open = open;
    syncBuiltinESMExports();
    t.mock.restoreAll();
  }
  const restored = await fetch(`${origin}${bucket}/objects?path=file`);
  assert.equal(restored.status, 200);
  assert.equal(await restored.text(), "preserved");
});

test("remote download failures before body bytes retain the backend error", async (t) => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-length": "9" });
    response.flushHeaders();
    setImmediate(() => response.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const store = new S3Store({
    backend: "s3",
    endpoint: `http://127.0.0.1:${address.port}`,
    region: "us-east-1",
    bucket: "synthetic",
    accessKeyId: "synthetic",
    secretAccessKey: "synthetic",
    forcePathStyle: true,
  });
  t.after(async () => {
    await store.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await assert.rejects(store.getObject("workspace/files/buckets/assets/file"), {
    status: 502,
    code: "files-backend-error",
  });
});

for (const route of ["workspace", "signed", "browser transfer"] as const) {
  test(`disconnecting a ${route} download before its first bytes closes the remote body`, async (t) => {
    const started = Promise.withResolvers<ServerResponse>();
    let mode: "held" | "empty" | "chunks" = "held";
    const server = createServer((request, response) => {
      if (request.method === "HEAD") {
        response.writeHead(200, { "content-length": "0" });
        response.end();
        return;
      }
      if (mode === "empty") {
        response.writeHead(200, { "content-length": "0" });
        response.end();
      } else if (mode === "chunks") {
        response.writeHead(200, { "content-length": "9" });
        response.write("pre");
        setImmediate(() => response.end("served"));
      } else {
        response.writeHead(200, { "content-length": "9" });
        response.flushHeaders();
        started.resolve(response);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const store = new S3Store({
      backend: "s3",
      endpoint: `http://127.0.0.1:${address.port}`,
      region: "us-east-1",
      bucket: "synthetic",
      accessKeyId: "synthetic",
      secretAccessKey: "synthetic",
      forcePathStyle: true,
    });
    t.after(async () => {
      await store.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const { app, bucket } = await filesHttp(t, store);
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const signed = await app.inject({
      method: "POST",
      url: `${bucket}/sign`,
      payload: { path: "file", expiresIn: 60 },
    });
    assert.equal(signed.statusCode, 200, signed.body);
    const link = new URL(signed.json().data.signedUrl);
    const path =
      route === "workspace"
        ? `${bucket}/objects?path=file`
        : `${link.pathname}${link.search}&download=1`;
    const client = get(`${origin}${path}`, {
      headers: route === "browser transfer" ? { "sec-fetch-dest": "document" } : {},
    });
    client.on("error", () => {});
    t.after(() => client.destroy());
    const upstream = await started.promise;
    const closed = once(upstream, "close", { signal: AbortSignal.timeout(1000) });
    client.destroy();
    await closed;
    assert.equal(upstream.destroyed, true);
    for (const normal of ["empty", "chunks"] as const) {
      mode = normal;
      const response = await fetch(`${origin}${path}`, {
        headers: route === "browser transfer" ? { "sec-fetch-dest": "document" } : {},
      });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), normal === "empty" ? "" : "preserved");
    }
  });
}

for (const route of ["workspace", "signed"] as const) {
  for (const outcome of ["success", "EIO"] as const) {
    test(`a cancelled local ${route} download closes safely after a delayed ${outcome} read`, async (t) => {
      const { app, store, id, bucket } = await filesHttp(t);
      await store.putObject({
        key: `${id}/files/buckets/assets/file`,
        body: Buffer.from("preserved"),
      });
      const signed = await app.inject({
        method: "POST",
        url: `${bucket}/sign`,
        payload: { path: "file", expiresIn: 60 },
      });
      assert.equal(signed.statusCode, 200, signed.body);
      const link = new URL(signed.json().data.signedUrl);
      const origin = await app.listen({ host: "127.0.0.1", port: 0 });
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const streamClosed = Promise.withResolvers<void>();
      let failedReads = 0;
      let readStream: Readable | undefined;
      let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
      fs.open = (async (path, ...options) => {
        const handle = await Reflect.apply(open, fs, [path, ...options]);
        if (String(path).endsWith(".bin")) {
          fileHandle = handle;
          const read = handle.read.bind(handle);
          t.mock.method(handle, "read", async (...args: Parameters<typeof read>) => {
            entered.resolve();
            await release.promise;
            if (outcome === "EIO") {
              failedReads++;
              throw Object.assign(new Error("fixture delayed read fault"), { code: "EIO" });
            }
            return read(...args);
          });
          const createReadStream = handle.createReadStream.bind(handle);
          t.mock.method(
            handle,
            "createReadStream",
            (...args: Parameters<typeof createReadStream>) => {
              const stream = createReadStream(...args);
              readStream = stream;
              stream.once("close", () => streamClosed.resolve());
              return stream;
            },
          );
        }
        return handle;
      }) as typeof open;
      syncBuiltinESMExports();
      const path =
        route === "workspace" ? `${bucket}/objects?path=file` : `${link.pathname}${link.search}`;
      const responseClosed = Promise.withResolvers<void>();
      app.server.once("request", (_request, response) => {
        response.once("close", () => responseClosed.resolve());
      });
      const client = get(`${origin}${path}`);
      client.on("error", () => {});
      try {
        await within(entered.promise);
        client.destroy();
        await within(responseClosed.promise);
        assert.equal(readStream?.destroyed, true, "cancellation precedes read completion");
        release.resolve();
        await within(streamClosed.promise);
        assert.equal(fileHandle?.fd, -1, "the cancelled download releases its file handle");
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(failedReads, outcome === "EIO" ? 1 : 0);
      } finally {
        release.resolve();
        client.destroy();
        try {
          if (readStream) await within(streamClosed.promise);
        } finally {
          fs.open = open;
          syncBuiltinESMExports();
          t.mock.restoreAll();
        }
      }
      const restored = await fetch(`${origin}${path}`);
      assert.equal(restored.status, 200);
      assert.equal(await restored.text(), "preserved");
    });
  }
}
