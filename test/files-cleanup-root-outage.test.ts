import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { mkdir, readFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";

const { rename } = fs;

for (const replacement of [false, true]) {
  test(`local cleanup retries after publication loses its ${replacement ? "mounted" : "missing"} volume`, async (t) => {
    const { app, store, root, id, bucket } = await filesHttp(t);
    const key = `${id}/files/buckets/assets/file`;
    const dirName = `e.${createHash("sha256").update(key).digest("hex")}`;
    const reference = join(root, dirName, "_object.json");
    await store.putObject({ key, body: Buffer.from("previous") });
    const previous = JSON.parse(await readFile(reference, "utf8")) as { payload: string };
    const moved = `${root}-outage`;
    let interrupted = false;
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (to === reference && !interrupted) {
        interrupted = true;
        await rename(root, moved);
        if (replacement) await mkdir(root);
      }
    };
    syncBuiltinESMExports();
    try {
      const uploaded = await app.inject({
        method: "POST",
        url: `${bucket}/objects?path=file&upsert=true`,
        payload: "latest",
        headers: { "content-type": "text/plain" },
      });
      assert.equal(interrupted, true);
      assert.equal(uploaded.statusCode, 200, uploaded.body);
      assert.equal(await readFile(join(moved, dirName, previous.payload), "utf8"), "previous");
    } finally {
      fs.rename = rename;
      syncBuiltinESMExports();
      if (interrupted) {
        if (replacement) await rm(root, { recursive: true });
        await rename(moved, root);
      }
    }
    assert.equal((await app.inject(`${bucket}/objects?path=file`)).body, "latest");
    const unrelated = await app.inject({
      method: "POST",
      url: `${bucket}/objects?path=unrelated`,
      payload: "other",
      headers: { "content-type": "text/plain" },
    });
    assert.equal(unrelated.statusCode, 200, unrelated.body);
    await assert.rejects(readFile(join(root, dirName, previous.payload)), { code: "ENOENT" });
    const preserved = await app.inject(`${bucket}/objects?path=file`);
    assert.equal(preserved.statusCode, 200, preserved.body);
    assert.equal(preserved.body, "latest");
  });
}
