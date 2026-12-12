import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { filesConfiguration } from "../src/files/config.ts";
import { LocalStore } from "../src/files/local.ts";

for (const component of ["missing", "file", "dangling"] as const) {
  test(`local Files rejects a ${component} path component before a parent segment`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "files-config-invalid-path-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "archive"));
    await writeFile(join(root, "file"), "fixture");
    await symlink(join(root, "absent"), join(root, "dangling"), "dir");
    const config = filesConfiguration({
      FILES_BACKEND: "local",
      FILES_LOCAL_ROOT: `${root}/${component}/../archive`,
    });
    assert.ok(config && "reason" in config);
    assert.match(config.reason, /existing readable and writable directory/);
  });
}

test("local Files follows symlinks before parent segments and writes to the requested directory", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "files-config-linked-path-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const actual = join(root, "actual");
  await mkdir(join(actual, "landing"), { recursive: true });
  await mkdir(join(actual, "archive"));
  await mkdir(join(root, "archive"));
  await symlink(join(actual, "landing"), join(root, "linked"), "dir");
  const config = filesConfiguration({
    FILES_BACKEND: "local",
    FILES_LOCAL_ROOT: `${root}/linked/../archive`,
  });
  assert.ok(config && "backend" in config && config.backend === "local");
  const store = new LocalStore(config);
  await store.createBucket("workspace", "assets");
  await store.close();
  const intended = new LocalStore({ root: join(actual, "archive") });
  const lexical = new LocalStore({ root: join(root, "archive") });
  assert.equal(await intended.bucketExists("workspace", "assets"), true);
  assert.equal(await lexical.bucketExists("workspace", "assets"), false);
  assert.equal(config.root, realpathSync.native(join(actual, "archive")));
  await intended.close();
  await lexical.close();
});
