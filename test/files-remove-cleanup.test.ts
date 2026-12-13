import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { access, readFile } from "node:fs/promises";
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
