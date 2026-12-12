import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs, { mkdir, readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";

const { readdir } = fs;

for (const upsert of [false, true]) {
  test(`a committed local ${upsert ? "replacement" : "creation"} succeeds despite cleanup failure`, async (t) => {
    const { app, store, root, id, bucket } = await filesHttp(t);
    const key = `${id}/files/buckets/assets/file`;
    if (upsert) await store.putObject({ key, body: Buffer.from("previous") });
    const dir = join(root, `e.${createHash("sha256").update(key).digest("hex")}`);
    await mkdir(dir, { recursive: true });
    const orphan = join(dir, `${randomUUID()}.bin`);
    await writeFile(orphan, "abandoned");
    // Inject an ordinary I/O error only in reclamation, after atomic publication.
    fs.readdir = ((path, ...options) => {
      if (path === dir) return Promise.reject(Object.assign(new Error("fixture"), { code: "EIO" }));
      return Reflect.apply(readdir, fs, [path, ...options]);
    }) as typeof readdir;
    syncBuiltinESMExports();
    let status: number;
    let response: string;
    try {
      const uploaded = await app.inject({
        method: "POST",
        url: `${bucket}/objects?path=file&upsert=${upsert}`,
        payload: Buffer.from("committed"),
        headers: { "content-type": "application/octet-stream" },
      });
      status = uploaded.statusCode;
      response = uploaded.body;
    } finally {
      fs.readdir = readdir;
      syncBuiltinESMExports();
    }
    assert.equal(status, 200, response);
    const downloaded = await app.inject(`${bucket}/objects?path=file`);
    assert.equal(downloaded.statusCode, 200, downloaded.body);
    assert.equal(downloaded.body, "committed");
    assert.equal(await readFile(orphan, "utf8"), "abandoned");
    // The next writer retries deferred recovery, including unrelated keys.
    await store.putObject({ key: `${id}/files/buckets/assets/next`, body: Buffer.from("next") });
    await assert.rejects(readFile(orphan), { code: "ENOENT" });
    assert.equal((await readdir(dir)).length, 2);
    assert.equal((await app.inject(`${bucket}/objects?path=file`)).body, "committed");
  });
}

test("deferred cleanup never reopens a global scan across live replacements", async (t) => {
  const { app, store, root, id, bucket } = await filesHttp(t);
  const dir = (name: string) =>
    join(
      root,
      `e.${createHash("sha256").update(`${id}/files/buckets/assets/${name}`).digest("hex")}`,
    );
  const upload = (name: string, bytes: string) =>
    app.inject({
      method: "POST",
      url: `${bucket}/objects?path=${name}&upsert=true`,
      payload: bytes,
      headers: { "content-type": "text/plain" },
    });
  await store.putObject({ key: `${id}/files/buckets/assets/target`, body: Buffer.from("old") });
  const enteredA = Promise.withResolvers<void>();
  const enteredB = Promise.withResolvers<void>();
  const releaseA = Promise.withResolvers<void>();
  const releaseB = Promise.withResolvers<void>();
  const scannedTarget = Promise.withResolvers<void>();
  const releaseScan = Promise.withResolvers<void>();
  let failedA = false;
  let failedB = false;
  let scanPhase = false;
  let pausedScan = false;
  let globalScan = false;
  fs.readdir = (async (path, ...options) => {
    if (path === dir("a") && !failedA) {
      enteredA.resolve();
      await releaseA.promise;
      failedA = true;
      throw Object.assign(new Error("fixture A"), { code: "EIO" });
    }
    if (path === dir("b") && !failedB) {
      enteredB.resolve();
      await releaseB.promise;
      failedB = true;
      throw Object.assign(new Error("fixture B"), { code: "EIO" });
    }
    if (scanPhase && globalScan && path === dir("target") && !pausedScan) {
      pausedScan = true;
      scannedTarget.resolve();
      await releaseScan.promise;
    }
    if (scanPhase && path === root) globalScan = true;
    const entries = await Reflect.apply(readdir, fs, [path, ...options]);
    if (scanPhase && path === root) {
      // Visit the committed target before the other keys during a global recovery.
      const target = dir("target").split("/").at(-1);
      entries.sort(
        (a: { name: string }, b: { name: string }) =>
          Number(b.name === target) - Number(a.name === target),
      );
    }
    return entries;
  }) as typeof readdir;
  syncBuiltinESMExports();
  const operations: Promise<unknown>[] = [];
  try {
    const a = upload("a", "A");
    const b = upload("b", "B");
    operations.push(a, b);
    await Promise.all([enteredA.promise, enteredB.promise]);
    releaseA.resolve();
    assert.equal((await a).statusCode, 200);
    scanPhase = true;
    const c = upload("c", "C");
    operations.push(c);
    // A correct implementation can finish C without scanning the unrelated target.
    await Promise.race([c, scannedTarget.promise]);
    releaseB.resolve();
    assert.equal((await b).statusCode, 200);
    assert.equal((await upload("target", "latest")).statusCode, 200);
    assert.equal((await app.inject(`${bucket}/objects?path=target`)).body, "latest");
    releaseScan.resolve();
    assert.equal((await c).statusCode, 200);
    const latest = await app.inject(`${bucket}/objects?path=target`);
    assert.equal(latest.statusCode, 200, latest.body);
    assert.equal(latest.body, "latest");
  } finally {
    releaseA.resolve();
    releaseB.resolve();
    releaseScan.resolve();
    await Promise.allSettled(operations);
    fs.readdir = readdir;
    syncBuiltinESMExports();
  }
});

test("a persistent per-key cleanup fault does not fail unrelated local writes", async (t) => {
  const { app, root, id, bucket } = await filesHttp(t);
  const key = `${id}/files/buckets/assets/faulted`;
  const dir = join(root, `e.${createHash("sha256").update(key).digest("hex")}`);
  const upload = (name: string, bytes: string, upsert = true) =>
    app.inject({
      method: "POST",
      url: `${bucket}/objects?path=${name}&upsert=${upsert}`,
      payload: bytes,
      headers: { "content-type": "text/plain" },
    });
  const orphan = join(dir, `${randomUUID()}.bin`);
  await mkdir(dir);
  await writeFile(orphan, "abandoned");
  fs.readdir = ((path, ...options) =>
    path === dir
      ? Promise.reject(Object.assign(new Error("fixture"), { code: "EIO" }))
      : Reflect.apply(readdir, fs, [path, ...options])) as typeof readdir;
  syncBuiltinESMExports();
  try {
    assert.equal((await upload("faulted", "kept")).statusCode, 200);
    for (const name of ["first", "second"]) {
      const result = await upload(name, name);
      assert.equal(result.statusCode, 200, result.body);
      assert.equal((await app.inject(`${bucket}/objects?path=${name}`)).body, name);
    }
    const conflict = await upload("faulted", "conflict", false);
    assert.equal(conflict.statusCode, 400, conflict.body);
    assert.equal(conflict.json().error.code, "files-already-exists");
  } finally {
    fs.readdir = readdir;
    syncBuiltinESMExports();
  }
  assert.equal((await app.inject(`${bucket}/objects?path=faulted`)).body, "kept");
  assert.equal((await upload("third", "third")).statusCode, 200);
  await assert.rejects(readFile(orphan), { code: "ENOENT" });
});
