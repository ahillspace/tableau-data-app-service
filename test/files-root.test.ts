import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocalStore } from "../src/files/local.ts";
import { filesHttp } from "./support/files-http.ts";

test("local Files reports a lost root as a backend error rather than an empty list", async () => {
  const root = await mkdtemp(join(tmpdir(), "files-root-"));
  const store = new LocalStore({
    root,
  });
  assert.deepEqual(await store.listBuckets("w"), []);
  await rm(root, { recursive: true });
  await assert.rejects(store.listBuckets("w"), { code: "files-backend-error", status: 502 });
  await assert.rejects(store.listObjects("w/", { limit: 10, offset: 0 }), {
    code: "files-backend-error",
  });
  await assert.rejects(store.createBucket("w", "new"), { code: "files-backend-error" });
  await assert.rejects(stat(root), { code: "ENOENT" });
  await store.close();
});

test("Files HTTP distinguishes a missing bucket from a lost local root", async (t) => {
  const { app, root, base, bucket, store, id } = await filesHttp(t);
  const absent = await app.inject({ method: "POST", url: `${base}/absent/list`, payload: {} });
  assert.equal(absent.statusCode, 404);
  assert.equal(absent.json().error.code, "files-bucket-not-found");
  await store.putObject({
    key: `${id}/files/buckets/assets/read-only`,
    body: Buffer.from("preserved"),
  });
  if (process.getuid?.() !== 0) {
    const legacyDirectory = join(root, `e.${"a".repeat(64)}`);
    await mkdir(legacyDirectory);
    await chmod(root, 0o500);
    try {
      const readOnly = await app.inject({ method: "POST", url: `${bucket}/list`, payload: {} });
      assert.equal(readOnly.statusCode, 200, readOnly.body);
      assert.deepEqual(await store.listBuckets(id), [{ name: "assets" }]);
      assert.ok((await readdir(root)).includes(`e.${"a".repeat(64)}`));
      const download = await app.inject(`${bucket}/objects?path=read-only`);
      assert.equal(download.statusCode, 200, download.body);
      assert.equal(download.body, "preserved");
      const absentReadOnly = await app.inject({
        method: "POST",
        url: `${base}/absent/list`,
        payload: {},
      });
      assert.equal(absentReadOnly.statusCode, 404, absentReadOnly.body);
    } finally {
      await chmod(root, 0o700);
    }
  }
  if (process.getuid?.() !== 0) {
    await chmod(root, 0o000);
    try {
      const inaccessible = await app.inject({ method: "POST", url: `${bucket}/list`, payload: {} });
      assert.equal(inaccessible.statusCode, 502);
      assert.equal(inaccessible.json().error.code, "files-backend-error");
    } finally {
      await chmod(root, 0o700);
    }
  }
  await rm(root, { recursive: true });
  const unavailable = await app.inject({ method: "POST", url: `${bucket}/list`, payload: {} });
  assert.equal(unavailable.statusCode, 502);
  assert.equal(unavailable.json().error.code, "files-backend-error");
});

test("a signed local download reports root outage and recovers the same bytes", async (t) => {
  const { app, root, bucket, store, id } = await filesHttp(t);
  await store.putObject({
    key: `${id}/files/buckets/assets/existing`,
    body: Buffer.from("preserved"),
  });
  const signed = await app.inject({
    method: "POST",
    url: `${bucket}/sign`,
    payload: { path: "existing", expiresIn: 60 },
  });
  assert.equal(signed.statusCode, 200, signed.body);
  const url = new URL(signed.json().data.signedUrl);
  const download = () => app.inject(`${url.pathname}${url.search}`);
  const moved = `${root}-outage`;
  await rename(root, moved);
  try {
    const unavailable = await download();
    assert.equal(unavailable.statusCode, 502, unavailable.body);
    assert.equal(unavailable.json().error.code, "files-backend-error");
  } finally {
    await rename(moved, root);
  }
  const restored = await download();
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal(restored.body, "preserved");
});
