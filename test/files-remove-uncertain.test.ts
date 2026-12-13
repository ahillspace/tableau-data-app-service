import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { access, readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";

const { unlink } = fs;

for (const completed of [true, false]) {
  test(`local cleanup retries preserve reference-unlink outcome ${completed ? "after" : "before"} removal`, async (t) => {
    const { app, store, root, id, bucket } = await filesHttp(t);
    const key = `${id}/files/buckets/assets/file`;
    await store.putObject({ key, body: Buffer.alloc(131072, "a") });
    const dir = join(root, `e.${createHash("sha256").update(key).digest("hex")}`);
    const reference = join(dir, "_object.json");
    const original = await readFile(reference, "utf8");
    const ref = JSON.parse(original) as { payload: string };
    const errorCode = completed ? "ENOENT" : "EIO";
    fs.unlink = async (path) => {
      if (path === reference) {
        if (completed) await unlink(path);
        throw Object.assign(new Error("fixture reference deletion fault"), { code: errorCode });
      }
      return unlink(path);
    };
    syncBuiltinESMExports();
    try {
      const removed = await app.inject({
        method: "POST",
        url: `${bucket}/remove`,
        payload: { paths: ["file"] },
      });
      assert.equal(removed.statusCode, 502, removed.body);
      assert.equal(removed.json().error.code, "files-backend-error");
      assert.deepEqual(removed.json().error.fields, [
        { path: "storage", rule: `local:${errorCode}` },
      ]);
    } finally {
      fs.unlink = unlink;
      syncBuiltinESMExports();
    }
    const unrelated = await app.inject({
      method: "POST",
      url: `${bucket}/objects?path=unrelated`,
      headers: { "content-type": "text/plain" },
      payload: "preserved",
    });
    assert.equal(unrelated.statusCode, 200, unrelated.body);
    if (completed) {
      await assert.rejects(access(dir), { code: "ENOENT" });
      assert.equal((await app.inject(`${bucket}/objects?path=file`)).statusCode, 404);
    } else {
      assert.equal(await readFile(reference, "utf8"), original);
      assert.equal((await readFile(join(dir, ref.payload))).length, 131072);
      const preserved = await app.inject(`${bucket}/objects?path=file`);
      assert.equal(preserved.statusCode, 200, preserved.body);
      assert.equal(preserved.rawPayload.length, 131072);
    }
    assert.equal((await app.inject(`${bucket}/objects?path=unrelated`)).body, "preserved");
  });
}

test("reference-unlink retry leaves an active replacement upload intact", async (t) => {
  const { app, store, id, bucket } = await filesHttp(t);
  const key = `${id}/files/buckets/assets/file`;
  await store.putObject({ key, body: Buffer.from("old") });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const upload = store.putObject({
    key,
    body: Readable.from(
      (async function* () {
        yield Buffer.from("active");
        entered.resolve();
        await release.promise;
        yield Buffer.from(" upload");
      })(),
    ),
  });
  await entered.promise;
  fs.unlink = async (path) => {
    if (String(path).endsWith("_object.json"))
      throw Object.assign(new Error("fixture reference deletion fault"), { code: "EIO" });
    return unlink(path);
  };
  syncBuiltinESMExports();
  try {
    const removed = await app.inject({
      method: "POST",
      url: `${bucket}/remove`,
      payload: { paths: ["file"] },
    });
    assert.equal(removed.statusCode, 502, removed.body);
    await store.putObject({
      key: `${id}/files/buckets/assets/other`,
      body: Buffer.from("unrelated"),
    });
    assert.equal((await app.inject(`${bucket}/objects?path=file`)).body, "old");
  } finally {
    fs.unlink = unlink;
    syncBuiltinESMExports();
    release.resolve();
    await upload;
  }
  const replaced = await app.inject(`${bucket}/objects?path=file`);
  assert.equal(replaced.statusCode, 200, replaced.body);
  assert.equal(replaced.body, "active upload");
});
