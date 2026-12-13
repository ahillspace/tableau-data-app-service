import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { LocalStore } from "../src/files/local.ts";
import { filesHttp } from "./support/files-http.ts";

const { link, readFile, rename } = fs;

for (const mode of ["create-only upload", "replacement", "new-key upsert"] as const) {
  const upsert = mode !== "create-only upload";
  const existing = mode === "replacement";
  for (const fault of [
    "before publication",
    "after publication",
    "EIO",
    "ENOENT",
    "EEXIST",
  ] as const) {
    if (existing && fault === "EEXIST") continue;
    test(`local ${mode} preserves bytes across a ${fault} failure`, async (t) => {
      const { app, store, root, id, bucket } = await filesHttp(t);
      const key = `${id}/files/buckets/assets/file`;
      const reference = join(
        root,
        `e.${createHash("sha256").update(key).digest("hex")}`,
        "_object.json",
      );
      if (existing) await store.putObject({ key, body: Buffer.from("previous") });
      let attempted = false;
      let readInterrupted = false;
      const publish =
        (original: typeof link): typeof link =>
        async (from, to) => {
          if (to !== reference) return original(from, to);
          attempted = true;
          if (fault !== "before publication") await original(from, to);
          throw Object.assign(new Error("Publication response unavailable"), {
            code: fault === "EEXIST" ? "EEXIST" : "EIO",
          });
        };
      fs.link = publish(link);
      fs.rename = publish(rename);
      fs.readFile = (async (path: Parameters<typeof readFile>[0], ...options: unknown[]) => {
        if (path === reference && attempted && (fault === "EIO" || fault === "ENOENT")) {
          readInterrupted = true;
          throw Object.assign(new Error("Reference temporarily unavailable"), { code: fault });
        }
        return Reflect.apply(readFile, fs, [path, ...options]);
      }) as typeof readFile;
      syncBuiltinESMExports();
      try {
        const result = await app.inject({
          method: "POST",
          url: `${bucket}/objects?path=file&upsert=${upsert}`,
          payload: "latest",
          headers: { "content-type": "text/plain" },
        });
        assert.equal(attempted, true);
        assert.equal(readInterrupted, fault === "EIO" || fault === "ENOENT");
        const conflict = !upsert && fault === "EEXIST";
        assert.equal(result.statusCode, conflict ? 400 : 502, result.body);
        assert.equal(
          result.json().error.code,
          conflict ? "files-already-exists" : "files-backend-error",
        );
      } finally {
        Object.assign(fs, { link, readFile, rename });
        syncBuiltinESMExports();
      }
      const expected =
        fault === "before publication" ? (existing ? "previous" : undefined) : "latest";
      const verify = async () => {
        const result = await app.inject(`${bucket}/objects?path=file`);
        assert.equal(result.statusCode, expected === undefined ? 404 : 200, result.body);
        if (expected !== undefined) assert.equal(result.body, expected);
        const listed = await app.inject({ method: "POST", url: `${bucket}/list`, payload: {} });
        assert.equal(listed.statusCode, 200, listed.body);
        assert.equal(
          listed.json().data.some((object: { name: string }) => object.name === "file"),
          expected !== undefined,
        );
      };
      await verify();
      await store.close();
      const restarted = new LocalStore({ root });
      try {
        // A fresh writer's recovery must preserve the published payload too.
        await restarted.putObject({ key: `${key}-other`, body: Buffer.from("other") });
        await verify();
        if (expected !== undefined) {
          const object = await restarted.getObject(key);
          assert.equal(Buffer.concat(await object.body.toArray()).toString(), expected);
          await assert.rejects(
            restarted.putObject({ key, body: Buffer.from("retry"), ifNoneMatch: true }),
            { code: "files-already-exists" },
          );
        }
        await restarted.putObject({
          key,
          body: Buffer.from("reconciled"),
          ifNoneMatch: expected === undefined,
        });
        const reconciled = await app.inject(`${bucket}/objects?path=file`);
        assert.equal(reconciled.statusCode, 200, reconciled.body);
        assert.equal(reconciled.body, "reconciled");
      } finally {
        await restarted.close();
      }
    });
  }
}
