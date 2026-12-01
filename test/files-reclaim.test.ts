import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { LocalDownloads, LocalStore } from "../src/files/local.ts";
import { Sealer } from "../src/sealing/sealer.ts";
import { testKeys } from "./support/db.ts";

test("local Files reclaims deleted keys and retains a directory during an upload", async () => {
  const root = await mkdtemp(join(tmpdir(), "files-reclaim-"));
  const store = new LocalStore({
    root,
    downloads: new LocalDownloads(new Sealer(testKeys()), "https://service.test"),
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
