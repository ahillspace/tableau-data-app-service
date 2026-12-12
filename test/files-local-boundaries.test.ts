import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { cp, mkdir, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";

const { readFile, rename, unlink } = fs;
const directory = (root: string, key: string) =>
  join(root, `e.${createHash("sha256").update(key).digest("hex")}`);

for (const operation of ["listBuckets", "listObjects", "bucketExists"] as const) {
  test(`local ${operation} accepts normal publication after an absent-reference read`, async (t) => {
    const { app, store, root, id, base, bucket } = await filesHttp(t);
    const key =
      operation === "listObjects"
        ? `${id}/files/buckets/assets/new`
        : `${id}/files/_meta/buckets/new.json`;
    const dir = directory(root, key);
    const reference = join(dir, "_object.json");
    await mkdir(dir);
    let published = false;
    fs.readFile = (async (path: Parameters<typeof readFile>[0], ...options: unknown[]) => {
      if (path === reference && !published) {
        let absent: unknown;
        try {
          await Reflect.apply(readFile, fs, [path, ...options]);
        } catch (error) {
          absent = error;
        }
        assert.equal((absent as NodeJS.ErrnoException).code, "ENOENT");
        published = true;
        if (operation === "listObjects")
          await store.putObject({ key, body: Buffer.from("new"), ifNoneMatch: true });
        else await store.createBucket(id, "new");
        throw absent;
      }
      return Reflect.apply(readFile, fs, [path, ...options]);
    }) as typeof readFile;
    syncBuiltinESMExports();
    try {
      const result = await app.inject(
        operation === "listBuckets"
          ? { method: "GET", url: base }
          : {
              method: "POST",
              url: operation === "listObjects" ? `${bucket}/list` : `${base}/new/list`,
              payload: {},
            },
      );
      assert.equal(published, true);
      assert.notEqual(result.statusCode, 502, result.body);
      assert.ok(
        result.statusCode === 200 || (operation === "bucketExists" && result.statusCode === 404),
        result.body,
      );
    } finally {
      fs.readFile = readFile;
      syncBuiltinESMExports();
    }
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: operation === "listObjects" ? `${bucket}/list` : `${base}/new/list`,
          payload: {},
        })
      ).statusCode,
      200,
    );
  });
}

for (const operation of [
  "createBucket",
  "getObject",
  "remove after lookup",
  "remove between keys",
] as const) {
  test(`local ${operation} rejects a replacement root containing ${operation === "createBucket" ? "no" : "copied"} objects`, async (t) => {
    const { app, store, root, id, base, bucket } = await filesHttp(t);
    for (const name of ["first", "second"])
      await store.putObject({ key: `${id}/files/buckets/assets/${name}`, body: Buffer.from(name) });
    const replacement = `${root}-replacement`;
    const original = `${root}-original`;
    if (operation === "createBucket") await mkdir(replacement);
    else await cp(root, replacement, { recursive: true });
    let swapped = false;
    const swap = async () => {
      await rename(root, original);
      await rename(replacement, root);
      swapped = true;
    };
    if (operation === "remove after lookup") {
      const exists = store.bucketExists.bind(store);
      t.mock.method(store, "bucketExists", async (workspace: string, name: string) => {
        const result = await exists(workspace, name);
        await swap();
        return result;
      });
    } else if (operation === "remove between keys") {
      fs.unlink = async (path) => {
        await unlink(path);
        if (String(path).endsWith(".bin") && !swapped) await swap();
      };
      syncBuiltinESMExports();
    } else await swap();
    try {
      const result = await app.inject(
        operation === "createBucket"
          ? { method: "POST", url: base, payload: { name: "new" } }
          : operation === "getObject"
            ? { method: "GET", url: `${bucket}/objects?path=second` }
            : { method: "POST", url: `${bucket}/remove`, payload: { paths: ["first", "second"] } },
      );
      assert.equal(result.statusCode, 502, result.body);
      assert.equal(result.json().error.code, "files-backend-error");
      if (operation !== "createBucket") {
        const dir = directory(root, `${id}/files/buckets/assets/second`);
        const ref = JSON.parse(await readFile(join(dir, "_object.json"), "utf8")) as {
          payload: string;
        };
        assert.equal(await readFile(join(dir, ref.payload), "utf8"), "second");
      }
    } finally {
      fs.unlink = unlink;
      syncBuiltinESMExports();
      t.mock.restoreAll();
      if (swapped) {
        await rm(root, { recursive: true });
        await rename(original, root);
      }
      await rm(replacement, { recursive: true, force: true });
    }
    const restored = await app.inject(`${bucket}/objects?path=second`);
    assert.equal(restored.statusCode, 200, restored.body);
    assert.equal(restored.body, "second");
  });
}
