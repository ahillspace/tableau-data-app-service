import assert from "node:assert/strict";
import fs, { mkdir, rename, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";

for (const timing of [
  "after bucket lookup",
  "during a batch",
  "at an empty mount after lookup",
  "at an empty mount during a batch",
] as const) {
  test(`Files removal reports a local volume outage ${timing}`, async (t) => {
    const { app, store, root, id, bucket } = await filesHttp(t);
    const remove = (paths: string[]) =>
      app.inject({ method: "POST", url: `${bucket}/remove`, payload: { paths } });
    for (let attempt = 0; attempt < 2; attempt++) {
      const absent = await remove(["absent"]);
      assert.equal(absent.statusCode, 200, absent.body);
      assert.deepEqual(absent.json().data, [{ name: "absent" }]);
    }
    for (const path of ["first", "second"]) {
      await store.putObject({ key: `${id}/files/buckets/assets/${path}`, body: Buffer.from(path) });
    }
    const moved = `${root}-outage`;
    let hidden = false;
    const hide = async () => {
      await rename(root, moved);
      hidden = true;
      if (timing.startsWith("at an empty mount")) await mkdir(root);
    };
    const { unlink } = fs;
    if (timing.endsWith("lookup")) {
      const lookup = store.bucketExists.bind(store);
      t.mock.method(store, "bucketExists", async (workspace: string, name: string) => {
        const exists = await lookup(workspace, name);
        await hide();
        return exists;
      });
    } else {
      fs.unlink = async (path) => {
        await unlink(path);
        if (String(path).endsWith(".bin") && !hidden) await hide();
      };
      syncBuiltinESMExports();
    }
    try {
      const result = await remove(["first", "second"]);
      assert.equal(result.statusCode, 502, result.body);
      assert.equal(result.json().error.code, "files-backend-error");
    } finally {
      fs.unlink = unlink;
      syncBuiltinESMExports();
      if (hidden) {
        if (timing.startsWith("at an empty mount")) await rm(root, { recursive: true });
        await rename(moved, root);
      }
      t.mock.restoreAll();
    }
    const preserved = await app.inject(`${bucket}/objects?path=second`);
    assert.equal(preserved.statusCode, 200, preserved.body);
    assert.equal(preserved.body, "second");
    const retry = await remove(["first", "second"]);
    assert.equal(retry.statusCode, 200, retry.body);
    assert.equal((await app.inject(`${bucket}/objects?path=second`)).statusCode, 404);
  });
}

test("a failed local reference removal preserves the complete object and permits retry", async (t) => {
  const { app, store, root, id, bucket } = await filesHttp(t);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  await store.putObject({ key: `${id}/files/buckets/assets/file`, body: Buffer.from("preserved") });
  const { unlink } = fs;
  let interrupted = false;
  fs.unlink = async (path) => {
    if (String(path).endsWith("_object.json") && !interrupted) {
      interrupted = true;
      const moved = `${root}-brief-outage`;
      await rename(root, moved);
      await rename(moved, root);
      throw Object.assign(new Error("fixture"), { code: "ENOENT" });
    }
    return unlink(path);
  };
  syncBuiltinESMExports();
  const remove = () =>
    fetch(`${origin}${bucket}/remove`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paths: ["file"] }),
    });
  try {
    const result = await remove();
    assert.equal(result.status, 502, await result.text());
  } finally {
    fs.unlink = unlink;
    syncBuiltinESMExports();
  }
  const preserved = await fetch(`${origin}${bucket}/objects?path=file`);
  assert.equal(preserved.status, 200);
  assert.equal(await preserved.text(), "preserved");
  const retry = await remove();
  assert.equal(retry.status, 200, await retry.text());
  const absent = await fetch(`${origin}${bucket}/objects?path=file`);
  assert.equal(absent.status, 404);
  await absent.arrayBuffer();
});
