import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";

const { open } = fs;

for (const size of [0, 3]) {
  test(`local downloads reject a committed payload truncated to ${size} bytes`, async (t) => {
    const { app, store, root, id, bucket } = await filesHttp(t);
    const key = `${id}/files/buckets/assets/file`;
    await store.putObject({ key, body: Buffer.from("preserved") });
    await store.putObject({ key: `${key}-empty`, body: Buffer.alloc(0) });
    const signed = await app.inject({
      method: "POST",
      url: `${bucket}/sign`,
      payload: { path: "file", expiresIn: 60 },
    });
    assert.equal(signed.statusCode, 200, signed.body);
    const link = new URL(signed.json().data.signedUrl);
    const dir = join(root, `e.${createHash("sha256").update(key).digest("hex")}`);
    const ref = JSON.parse(await readFile(join(dir, "_object.json"), "utf8")) as {
      payload: string;
    };
    const payload = join(dir, ref.payload);
    await writeFile(payload, "preserved".slice(0, size));
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const handles: Awaited<ReturnType<typeof open>>[] = [];
    fs.open = (async (path, ...options) => {
      const handle = await Reflect.apply(open, fs, [path, ...options]);
      if (path === payload) handles.push(handle);
      return handle;
    }) as typeof open;
    syncBuiltinESMExports();
    try {
      for (const url of [`${bucket}/objects?path=file`, `${link.pathname}${link.search}`]) {
        const result = await fetch(`${origin}${url}`, { signal: AbortSignal.timeout(2000) });
        try {
          assert.equal(result.status, 502);
          assert.equal(result.headers.get("etag"), null);
          assert.equal(result.headers.get("content-disposition"), null);
          const body = await result.json();
          assert.equal(body.error.code, "files-backend-error");
          assert.deepEqual(body.error.fields, [{ path: "storage", rule: "local:EIO" }]);
        } finally {
          if (!result.bodyUsed) await result.body?.cancel();
        }
      }
      assert.equal(handles.length, 2);
      assert.ok(
        handles.every((handle) => handle.fd === -1),
        "failed downloads close their handles",
      );
    } finally {
      fs.open = open;
      syncBuiltinESMExports();
    }
    await writeFile(payload, "preserved");
    for (const url of [`${bucket}/objects?path=file`, `${link.pathname}${link.search}`]) {
      const restored = await fetch(`${origin}${url}`);
      assert.equal(restored.status, 200);
      assert.equal(restored.headers.get("content-length"), "9");
      assert.equal(await restored.text(), "preserved");
    }
    const signedEmpty = await app.inject({
      method: "POST",
      url: `${bucket}/sign`,
      payload: { path: "file-empty", expiresIn: 60 },
    });
    assert.equal(signedEmpty.statusCode, 200, signedEmpty.body);
    const emptyLink = new URL(signedEmpty.json().data.signedUrl);
    for (const url of [
      `${bucket}/objects?path=file-empty`,
      `${emptyLink.pathname}${emptyLink.search}`,
    ]) {
      const empty = await fetch(`${origin}${url}`);
      assert.equal(empty.status, 200);
      assert.equal(empty.headers.get("content-length"), "0");
      assert.equal(await empty.text(), "");
    }
  });
}
