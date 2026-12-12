import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { mkdir, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";

const { readFile, readdir, rename } = fs;

for (const operation of ["remove", "cleanup", "deferred cleanup"] as const) {
  test(`local ${operation} preserves an object when a missing reference reappears`, async (t) => {
    const { app, store, root, id, bucket } = await filesHttp(t);
    const key = `${id}/files/buckets/assets/file`;
    const reference = join(
      root,
      `e.${createHash("sha256").update(key).digest("hex")}`,
      "_object.json",
    );
    await store.putObject({ key, body: Buffer.from("old") });
    if (operation === "deferred cleanup") {
      const dir = reference.slice(0, reference.lastIndexOf("/"));
      fs.readdir = ((path, ...options) =>
        path === dir
          ? Promise.reject(Object.assign(new Error("fixture"), { code: "EIO" }))
          : Reflect.apply(readdir, fs, [path, ...options])) as typeof readdir;
      syncBuiltinESMExports();
      try {
        const uploaded = await app.inject({
          method: "POST",
          url: `${bucket}/objects?path=file&upsert=true`,
          payload: "latest",
          headers: { "content-type": "text/plain" },
        });
        assert.equal(uploaded.statusCode, 200, uploaded.body);
      } finally {
        fs.readdir = readdir;
        syncBuiltinESMExports();
      }
    }
    let armed = operation !== "cleanup";
    let interrupted = false;
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (to === reference) armed = true;
    };
    fs.readFile = (async (path: Parameters<typeof readFile>[0], ...options: unknown[]) => {
      if (path === reference && armed && !interrupted) {
        interrupted = true;
        const moved = `${root}-brief-outage`;
        await rename(root, moved);
        try {
          return await Reflect.apply(readFile, fs, [path, ...options]);
        } finally {
          await rename(moved, root);
        }
      }
      return Reflect.apply(readFile, fs, [path, ...options]);
    }) as typeof readFile;
    syncBuiltinESMExports();
    try {
      const result = await app.inject(
        operation === "remove"
          ? { method: "POST", url: `${bucket}/remove`, payload: { paths: ["file"] } }
          : {
              method: "POST",
              url: `${bucket}/objects?path=${operation === "deferred cleanup" ? "other" : "file"}&upsert=true`,
              payload: "latest",
              headers: { "content-type": "text/plain" },
            },
      );
      assert.equal(interrupted, true);
      assert.equal(result.statusCode, operation === "remove" ? 502 : 200, result.body);
    } finally {
      Object.assign(fs, { readFile, rename });
      syncBuiltinESMExports();
    }
    const preserved = await app.inject(`${bucket}/objects?path=file`);
    assert.equal(preserved.statusCode, 200, preserved.body);
    assert.equal(preserved.body, operation === "remove" ? "old" : "latest");
    if (operation === "remove") {
      const retried = await app.inject({
        method: "POST",
        url: `${bucket}/remove`,
        payload: { paths: ["file"] },
      });
      assert.equal(retried.statusCode, 200, retried.body);
      assert.equal((await app.inject(`${bucket}/objects?path=file`)).statusCode, 404);
    } else {
      await store.putObject({
        key: `${id}/files/buckets/assets/unrelated`,
        body: Buffer.from("next"),
      });
      assert.equal((await app.inject(`${bucket}/objects?path=file`)).body, "latest");
    }
  });
}

test("local bucket listing rejects an empty replacement root", async (t) => {
  const { app, root, base } = await filesHttp(t);
  const moved = `${root}-outage`;
  await rename(root, moved);
  await mkdir(root);
  try {
    const result = await app.inject(base);
    assert.equal(result.statusCode, 502, result.body);
    assert.equal(result.json().error.code, "files-backend-error");
  } finally {
    await rm(root, { recursive: true });
    await rename(moved, root);
  }
  const restored = await app.inject(base);
  assert.equal(restored.statusCode, 200, restored.body);
  assert.deepEqual(restored.json().data, [{ name: "assets" }]);
});
