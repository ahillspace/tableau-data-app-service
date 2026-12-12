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
