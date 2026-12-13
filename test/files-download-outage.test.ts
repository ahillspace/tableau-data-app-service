import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";

const { open, readFile, rename } = fs;

for (const fault of ["missing payload", "volume lost after lookup"] as const) {
  test(`local workspace and signed downloads report a backend error for a ${fault}`, async (t) => {
    const { app, store, root, id, bucket } = await filesHttp(t);
    const key = `${id}/files/buckets/assets/file`;
    await store.putObject({ key, body: Buffer.from("preserved") });
    const signed = await app.inject({
      method: "POST",
      url: `${bucket}/sign`,
      payload: { path: "file", expiresIn: 60 },
    });
    assert.equal(signed.statusCode, 200, signed.body);
    const link = new URL(signed.json().data.signedUrl);
    const dir = join(root, `e.${createHash("sha256").update(key).digest("hex")}`);
    const ref = JSON.parse(await readFile(join(dir, "_object.json"), "utf8")) as {
      payload: string;
    };
    const payload = join(dir, ref.payload);
    const moved = `${root}-outage`;
    let interrupted = 0;
    if (fault === "missing payload") await rename(payload, moved);
    else {
      fs.open = (async (path: Parameters<typeof open>[0], ...options: unknown[]) => {
        if (path !== payload) return Reflect.apply(open, fs, [path, ...options]);
        interrupted++;
        await rename(root, moved);
        try {
          return await Reflect.apply(open, fs, [path, ...options]);
        } finally {
          await rename(moved, root);
        }
      }) as typeof open;
      syncBuiltinESMExports();
    }
    try {
      const results = [];
      for (const url of [`${bucket}/objects?path=file`, `${link.pathname}${link.search}`])
        results.push(await app.inject(url));
      assert.deepEqual(
        results.map((result) => result.statusCode),
        [502, 502],
      );
      for (const result of results) {
        assert.equal(result.statusCode, 502, result.body);
        assert.equal(result.json().error.code, "files-backend-error");
        assert.deepEqual(result.json().error.fields, [{ path: "storage", rule: "local:ENOENT" }]);
      }
      if (fault === "volume lost after lookup") assert.equal(interrupted, 2);
      const listed = await app.inject({ method: "POST", url: `${bucket}/list`, payload: {} });
      assert.equal(listed.statusCode, 200, listed.body);
      assert.equal(listed.json().data[0].name, "file");
      const duplicate = await app.inject({
        method: "POST",
        url: `${bucket}/objects?path=file`,
        payload: "replacement",
        headers: { "content-type": "text/plain" },
      });
      assert.equal(duplicate.statusCode, 400, duplicate.body);
      assert.equal(duplicate.json().error.code, "files-already-exists");
    } finally {
      fs.open = open;
      syncBuiltinESMExports();
      if (fault === "missing payload") await rename(moved, payload);
    }
    for (const url of [`${bucket}/objects?path=file`, `${link.pathname}${link.search}`]) {
      const restored = await app.inject(url);
      assert.equal(restored.statusCode, 200, restored.body);
      assert.equal(restored.body, "preserved");
    }
  });
}

test("local workspace and signed downloads return not-found for an absent object", async (t) => {
  const { app, bucket } = await filesHttp(t);
  const signed = await app.inject({
    method: "POST",
    url: `${bucket}/sign`,
    payload: { path: "absent", expiresIn: 60 },
  });
  assert.equal(signed.statusCode, 200, signed.body);
  const link = new URL(signed.json().data.signedUrl);
  for (const url of [`${bucket}/objects?path=absent`, `${link.pathname}${link.search}`]) {
    const result = await app.inject(url);
    assert.equal(result.statusCode, 404, result.body);
    assert.equal(result.json().error.code, "files-not-found");
  }
});
