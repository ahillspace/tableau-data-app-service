import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { access, readFile, rename } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";

const { unlink } = fs;

test("local removal retains payload cleanup retries after a deletion fault", async (t) => {
  const { app, store, root, id, bucket } = await filesHttp(t);
  const key = `${id}/files/buckets/assets/removed`;
  await store.putObject({ key, body: Buffer.from("removed bytes") });
  const dir = join(root, `e.${createHash("sha256").update(key).digest("hex")}`);
  const ref = JSON.parse(await readFile(join(dir, "_object.json"), "utf8")) as {
    payload: string;
  };
  const payload = join(dir, ref.payload);
  let failedRemovals = 0;
  fs.unlink = async (path) => {
    if (path === payload) {
      failedRemovals++;
      throw Object.assign(new Error("fixture deletion fault"), { code: "EIO" });
    }
    return unlink(path);
  };
  syncBuiltinESMExports();
  const write = (path: string) =>
    app.inject({
      method: "POST",
      url: `${bucket}/objects?path=${path}`,
      headers: { "content-type": "text/plain" },
      payload: "preserved",
    });
  try {
    const removed = await app.inject({
      method: "POST",
      url: `${bucket}/remove`,
      payload: { paths: ["removed"] },
    });
    assert.equal(removed.statusCode, 502, removed.body);
    assert.equal(removed.json().error.code, "files-backend-error");
    assert.deepEqual(removed.json().error.fields, [{ path: "storage", rule: "local:EIO" }]);
    assert.equal((await app.inject(`${bucket}/objects?path=removed`)).statusCode, 404);
    const listed = await app.inject({ method: "POST", url: `${bucket}/list`, payload: {} });
    assert.equal(listed.statusCode, 200, listed.body);
    assert.deepEqual(listed.json().data, []);
    assert.equal(await readFile(payload, "utf8"), "removed bytes");
    const unrelated = await write("unrelated");
    assert.equal(unrelated.statusCode, 200, unrelated.body);
    assert.equal(failedRemovals, 2, "the unrelated write retries without failing");
  } finally {
    fs.unlink = unlink;
    syncBuiltinESMExports();
  }
  const recovered = await write("after-recovery");
  assert.equal(recovered.statusCode, 200, recovered.body);
  await assert.rejects(access(dir), { code: "ENOENT" });
  assert.equal((await app.inject(`${bucket}/objects?path=unrelated`)).body, "preserved");
  const retried = await app.inject({
    method: "POST",
    url: `${bucket}/remove`,
    payload: { paths: ["removed"] },
  });
  assert.equal(retried.statusCode, 200, retried.body);
});

for (const operation of ["upload", "remove"] as const) {
  test(`a slow local removal does not block an unrelated ${operation}`, async (t) => {
    const { app, store, root, id, bucket } = await filesHttp(t);
    const key = `${id}/files/buckets/assets/slow`;
    await store.putObject({ key, body: Buffer.from("removed") });
    await store.putObject({
      key: `${id}/files/buckets/assets/other`,
      body: Buffer.from("other"),
    });
    const dir = join(root, `e.${createHash("sha256").update(key).digest("hex")}`);
    const ref = JSON.parse(await readFile(join(dir, "_object.json"), "utf8")) as {
      payload: string;
    };
    const payload = join(dir, ref.payload);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fs.unlink = async (path) => {
      if (path === payload) {
        entered.resolve();
        await release.promise;
      }
      return unlink(path);
    };
    syncBuiltinESMExports();
    const slow = app
      .inject({
        method: "POST",
        url: `${bucket}/remove`,
        payload: { paths: ["slow"] },
      })
      .then((response) => response);
    let timeout: NodeJS.Timeout | undefined;
    try {
      await entered.promise;
      const unrelated =
        operation === "upload"
          ? app.inject({
              method: "POST",
              url: `${bucket}/objects?path=written`,
              headers: { "content-type": "text/plain" },
              payload: "written",
            })
          : app.inject({
              method: "POST",
              url: `${bucket}/remove`,
              payload: { paths: ["other"] },
            });
      const completed = await Promise.race([
        unrelated,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error("unrelated write blocked on removal")), 1000);
        }),
      ]);
      assert.equal(completed.statusCode, 200, completed.body);
      if (operation === "upload")
        assert.equal((await app.inject(`${bucket}/objects?path=written`)).body, "written");
      else assert.equal((await app.inject(`${bucket}/objects?path=other`)).statusCode, 404);
    } finally {
      clearTimeout(timeout);
      release.resolve();
      fs.unlink = unlink;
      syncBuiltinESMExports();
      assert.equal((await slow).statusCode, 200);
    }
    await assert.rejects(access(dir), { code: "ENOENT" });
  });
}

for (const operation of ["payload unlink", "key enumeration"] as const) {
  test(`local removal retries cleanup after a brief volume outage during ${operation}`, async (t) => {
    const { app, store, root, id, bucket } = await filesHttp(t);
    const key = `${id}/files/buckets/assets/removed`;
    await store.putObject({ key, body: Buffer.from("removed bytes") });
    const dir = join(root, `e.${createHash("sha256").update(key).digest("hex")}`);
    const ref = JSON.parse(await readFile(join(dir, "_object.json"), "utf8")) as {
      payload: string;
    };
    const payload = join(dir, ref.payload);
    const moved = `${root}-outage`;
    const { readdir } = fs;
    let interrupted = false;
    const outage = async <T>(run: () => Promise<T>): Promise<T> => {
      interrupted = true;
      await rename(root, moved);
      try {
        return await run();
      } finally {
        await rename(moved, root);
      }
    };
    if (operation === "payload unlink") {
      fs.unlink = (path) =>
        path === payload && !interrupted ? outage(() => unlink(path)) : unlink(path);
    } else {
      fs.readdir = ((path, ...options) =>
        path === dir && !interrupted
          ? outage(() => Reflect.apply(readdir, fs, [path, ...options]))
          : Reflect.apply(readdir, fs, [path, ...options])) as typeof readdir;
    }
    syncBuiltinESMExports();
    let removed: Awaited<ReturnType<typeof app.inject>>;
    try {
      removed = await app.inject({
        method: "POST",
        url: `${bucket}/remove`,
        payload: { paths: ["removed"] },
      });
    } finally {
      fs.unlink = unlink;
      fs.readdir = readdir;
      syncBuiltinESMExports();
    }
    assert.equal(interrupted, true);
    await assert.rejects(access(join(dir, "_object.json")), { code: "ENOENT" });
    const unrelated = await app.inject({
      method: "POST",
      url: `${bucket}/objects?path=unrelated`,
      headers: { "content-type": "text/plain" },
      payload: "preserved",
    });
    assert.equal(unrelated.statusCode, 200, unrelated.body);
    await assert.rejects(access(dir), { code: "ENOENT" });
    assert.equal(removed.statusCode, 502, removed.body);
    assert.equal(removed.json().error.code, "files-backend-error");
    assert.deepEqual(removed.json().error.fields, [{ path: "storage", rule: "local:ENOENT" }]);
    assert.equal((await app.inject(`${bucket}/objects?path=unrelated`)).body, "preserved");
    const retried = await app.inject({
      method: "POST",
      url: `${bucket}/remove`,
      payload: { paths: ["removed", "always-absent"] },
    });
    assert.equal(retried.statusCode, 200, retried.body);
  });
}
