import assert from "node:assert/strict";
import fs, { rename } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";

for (const timing of ["after bucket lookup", "during a batch"] as const) {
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
    };
    const { unlink } = fs;
    if (timing === "after bucket lookup") {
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
      if (hidden) await rename(moved, root);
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
