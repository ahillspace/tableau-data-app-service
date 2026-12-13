import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";

const { readFile, rename } = fs;

test("local upsert preserves a reference that returns after its initial read", async (t) => {
  const { app, store, root, id, bucket } = await filesHttp(t);
  const key = `${id}/files/buckets/assets/file`;
  await store.putObject({ key, body: Buffer.from("old") });
  const reference = join(
    root,
    `e.${createHash("sha256").update(key).digest("hex")}`,
    "_object.json",
  );
  const original = await readFile(reference, "utf8");
  const listing = async () => {
    const listed = await app.inject({ method: "POST", url: `${bucket}/list`, payload: {} });
    assert.equal(listed.statusCode, 200, listed.body);
    return listed.json().data.find((row: { name: string }) => row.name === "file");
  };
  const first = await listing();
  await new Promise((resolve) => setTimeout(resolve, 5));
  let interrupted = false;
  fs.readFile = (async (path: Parameters<typeof readFile>[0], ...options: unknown[]) => {
    if (path !== reference || interrupted) return Reflect.apply(readFile, fs, [path, ...options]);
    interrupted = true;
    const moved = `${root}-brief-outage`;
    await rename(root, moved);
    try {
      return await Reflect.apply(readFile, fs, [path, ...options]);
    } finally {
      await rename(moved, root);
    }
  }) as typeof readFile;
  syncBuiltinESMExports();
  const upload = (path: string, body: string) =>
    app.inject({
      method: "POST",
      url: `${bucket}/objects?path=${path}&upsert=true`,
      headers: { "content-type": "text/plain" },
      payload: body,
    });
  try {
    const result = await upload("file", "attempted replacement");
    assert.equal(interrupted, true);
    assert.equal(result.statusCode, 502, result.body);
    assert.equal(result.json().error.code, "files-backend-error");
    assert.equal(await readFile(reference, "utf8"), original);
  } finally {
    fs.readFile = readFile;
    syncBuiltinESMExports();
  }
  const unchanged = await listing();
  assert.equal(unchanged.created_at, first.created_at);
  assert.equal(unchanged.updated_at, first.updated_at);
  assert.equal((await app.inject(`${bucket}/objects?path=file`)).body, "old");
  const created = await upload("new", "new object");
  assert.equal(created.statusCode, 200, created.body);
  assert.equal((await app.inject(`${bucket}/objects?path=new`)).body, "new object");
  const replaced = await upload("file", "replacement");
  assert.equal(replaced.statusCode, 200, replaced.body);
  const last = await listing();
  assert.equal(last.created_at, first.created_at);
  assert.ok(last.updated_at > first.updated_at);
  assert.equal((await app.inject(`${bucket}/objects?path=file`)).body, "replacement");
});
