import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { LocalStore } from "../src/files/local.ts";

test("local Files reclaims deleted keys and retains a directory during an upload", async () => {
  const root = await mkdtemp(join(tmpdir(), "files-reclaim-"));
  const store = new LocalStore({
    root,
  });
  try {
    const oldDirectory = join(root, `e.${"a".repeat(64)}`);
    await mkdir(oldDirectory);
    assert.deepEqual(await store.listBuckets("w"), []);
    assert.deepEqual(await readdir(root), [oldDirectory.split("/").at(-1)]);
    await rm(oldDirectory, { recursive: true });
    for (const key of ["w/a", "w/b", "w/c"]) {
      await store.putObject({ key, body: Buffer.from("x") });
      await store.deleteObjects([key]);
    }
    assert.deepEqual(await readdir(root), []);
    await store.putObject({ key: "w/race", body: Buffer.from("old") });
    const source = new PassThrough();
    const upload = store.putObject({ key: "w/race", body: source });
    await Promise.all([
      store.deleteObjects(["w/race"]),
      store.listObjects("w/", { limit: 10, offset: 0 }),
    ]);
    source.end("new");
    await upload;
    assert.equal(
      await (await store.getObject("w/race")).body
        .toArray()
        .then((parts) => Buffer.concat(parts).toString()),
      "new",
    );
    await store.deleteObjects(["w/race"]);
    assert.deepEqual(await readdir(root), []);
    // Keep an ordinary directory in place so mkdir succeeds and opening the payload fails.
    if (process.getuid?.() !== 0) {
      const deniedDirectory = join(
        root,
        `e.${createHash("sha256").update("w/denied").digest("hex")}`,
      );
      await mkdir(deniedDirectory);
      await writeFile(join(deniedDirectory, "retained"), "fixture");
      await chmod(deniedDirectory, 0o500);
      try {
        await assert.rejects(
          store.putObject({ key: "w/denied", body: Buffer.from("x") }),
          (error: unknown) => {
            assert.equal((error as { code: string }).code, "files-backend-error");
            assert.equal((error as { status: number }).status, 502);
            assert.deepEqual((error as { fields: unknown }).fields, [
              { path: "storage", rule: "local:EACCES" },
            ]);
            return true;
          },
        );
      } finally {
        await chmod(deniedDirectory, 0o700);
      }
    }
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("existing corrupt local references fail reads, lists and removal without losing evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "files-corrupt-"));
  const store = new LocalStore({ root });
  try {
    const key = "w/file";
    await store.putObject({ key, body: Buffer.from("preserved") });
    const dir = join(root, `e.${createHash("sha256").update(key).digest("hex")}`);
    const path = join(dir, "_object.json");
    const original = await readFile(path, "utf8");
    for (const invalid of ["{", JSON.stringify({ ...JSON.parse(original), size: -1 })]) {
      await writeFile(path, invalid);
      const before = await readdir(dir);
      await assert.rejects(store.getObject(key), { code: "files-backend-error" });
      await assert.rejects(store.listObjects("w/", { limit: 10, offset: 0 }), {
        code: "files-backend-error",
      });
      await assert.rejects(store.deleteObjects([key]), { code: "files-backend-error" });
      assert.equal(await readFile(path, "utf8"), invalid);
      assert.deepEqual(await readdir(dir), before);
    }
    await writeFile(path, original);
    assert.equal(
      await (await store.getObject(key)).body
        .toArray()
        .then((parts) => Buffer.concat(parts).toString()),
      "preserved",
    );
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a new local writer recovers abandoned payloads without changing committed objects", async () => {
  const root = await mkdtemp(join(tmpdir(), "files-recovery-"));
  const first = new LocalStore({ root });
  try {
    await first.putObject({ key: "w/committed", body: Buffer.from("kept") });
    await first.close();
    const dir = join(root, `e.${createHash("sha256").update("w/committed").digest("hex")}`);
    const committed = await readdir(dir);
    await writeFile(join(dir, `${randomUUID()}.bin`), "abandoned");
    await writeFile(join(dir, `.${randomUUID()}.ref`), "staged");
    const orphan = join(root, `e.${"b".repeat(64)}`);
    await mkdir(orphan);
    await writeFile(join(orphan, `${randomUUID()}.bin`), "removed-reference");
    const next = new LocalStore({ root });
    try {
      // A read-only use does not require filesystem write access or reclaim evidence.
      assert.equal((await next.listObjects("w/", { limit: 10, offset: 0 })).length, 1);
      assert.equal((await readdir(dir)).length, committed.length + 2);
      await next.putObject({ key: "w/new", body: Buffer.from("new") });
      assert.deepEqual(await readdir(dir), committed);
      await assert.rejects(readdir(orphan), { code: "ENOENT" });
      assert.equal(
        await (await next.getObject("w/committed")).body
          .toArray()
          .then((parts) => Buffer.concat(parts).toString()),
        "kept",
      );
      // A retry after reference deletion also reclaims the remaining payload.
      await writeFile(join(dir, `${randomUUID()}.bin`), "partial-removal");
      await rm(join(dir, "_object.json"));
      await next.deleteObjects(["w/committed"]);
      await assert.rejects(readdir(dir), { code: "ENOENT" });
    } finally {
      await next.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("restart recovery preserves a damaged key while unrelated writes and deletes succeed", async () => {
  const root = await mkdtemp(join(tmpdir(), "files-recovery-corrupt-"));
  const first = new LocalStore({ root });
  const damaged = "w/damaged";
  const healthy = "w/healthy";
  const dir = join(root, `e.${createHash("sha256").update(damaged).digest("hex")}`);
  try {
    await first.putObject({ key: damaged, body: Buffer.from("preserved") });
    await first.putObject({ key: healthy, body: Buffer.from("old") });
    await first.close();
    await writeFile(join(dir, "_object.json"), "{");
    const before = await readdir(dir);
    const bytes = await Promise.all(before.map((name) => readFile(join(dir, name))));
    const next = new LocalStore({ root });
    try {
      await next.putObject({ key: "w/new", body: Buffer.from("new") });
      await next.deleteObjects([healthy]);
      await assert.rejects(next.getObject(healthy), { code: "files-not-found" });
      await assert.rejects(next.getObject(damaged), { code: "files-backend-error" });
      await assert.rejects(next.deleteObjects([damaged]), { code: "files-backend-error" });
      await assert.rejects(
        next.putObject({ key: damaged, body: Buffer.from("replacement"), ifNoneMatch: true }),
        { code: "files-already-exists" },
      );
      assert.deepEqual(await readdir(dir), before);
      assert.deepEqual(await Promise.all(before.map((name) => readFile(join(dir, name)))), bytes);
    } finally {
      await next.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
