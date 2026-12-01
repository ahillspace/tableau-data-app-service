import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocalDownloads, LocalStore } from "../src/files/local.ts";
import { Sealer } from "../src/sealing/sealer.ts";
import { testKeys } from "./support/db.ts";

test("local Files replacement preserves creation and does not invent access timestamps", async () => {
  const root = await mkdtemp(join(tmpdir(), "files-times-"));
  const store = new LocalStore({
    root,
    downloads: new LocalDownloads(new Sealer(testKeys()), "https://service.test"),
  });
  try {
    await store.putObject({ key: "w/a", body: Buffer.from("first") });
    const [first] = await store.listObjects("w/", { limit: 10, offset: 0 });
    await (await store.getObject("w/a")).body.toArray();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.putObject({ key: "w/a", body: Buffer.from("second") });
    const [second] = await store.listObjects("w/", { limit: 10, offset: 0 });
    assert.equal(second!.created_at, first!.created_at);
    assert.ok(second!.updated_at! > first!.updated_at!);
    assert.equal(second!.last_accessed_at, null);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
