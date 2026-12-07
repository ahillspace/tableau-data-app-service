import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { FilesBackend } from "../src/files/backend.ts";
import { filesHttp } from "./support/files-http.ts";

test("Files refuses dot-only bucket creation and addresses existing buckets through reserved aliases", async (t) => {
  const { app, base, store, id } = await filesHttp(t);
  for (const name of [".", ".."]) {
    const create = await app.inject({ method: "POST", url: base, payload: { name } });
    assert.equal(create.statusCode, 400);
    await store.createBucket(id, name);
    const alias = `${base}/~${name}`;
    const upload = await app.inject({
      method: "POST",
      url: `${alias}/objects?path=new`,
      payload: "new",
      headers: { "content-type": "text/plain" },
    });
    assert.equal(upload.statusCode, 400);
    if (name === "..") {
      assert.equal(
        (await app.inject({ method: "POST", url: `${base}/~../list`, payload: {} })).statusCode,
        200,
      );
      continue;
    }
    await store.putObject({ key: `${id}/files/buckets/${name}/old`, body: Buffer.from(name) });
    assert.equal((await app.inject(`${alias}/objects?path=old`)).body, name);
    const signed = await app.inject({
      method: "POST",
      url: `${alias}/sign`,
      payload: { path: "old", expiresIn: 60 },
    });
    const link = new URL(signed.json().data.signedUrl);
    assert.equal((await app.inject(`${link.pathname}${link.search}`)).body, name);
    const removed = await app.inject({
      method: "POST",
      url: `${alias}/remove`,
      payload: { paths: ["old"] },
    });
    assert.equal(removed.statusCode, 200);
  }
});

test("cloud recovery preserves known dot-bucket objects", async (t) => {
  const objects = new Map<string, string>();
  const backend: FilesBackend = {
    close: async () => {},
    createBucket: async () => {},
    bucketExists: async () => true,
    listBuckets: async () => [{ name: "." }, { name: ".." }],
    putObject: async () => {
      throw new Error("Unexpected new upload");
    },
    getObject: async (key) => ({ body: Readable.from([objects.get(key)!]) }),
    deleteObjects: async (keys) => {
      for (const key of keys) objects.delete(key);
    },
    listObjects: async (prefix) =>
      [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(() => ({
          name: "old",
          id: "legacy",
          updated_at: null,
          created_at: null,
          last_accessed_at: null,
          metadata: null,
        })),
  };
  const { app, base, id } = await filesHttp(t, backend);
  for (const name of [".", ".."]) {
    const key = `${id}/files/buckets/${name}/old`;
    objects.set(key, name);
    const alias = `${base}/~${name}`;
    assert.equal((await app.inject(`${alias}/objects?path=old`)).body, name);
    const listed = await app.inject({ method: "POST", url: `${alias}/list`, payload: {} });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().data[0].name, "old");
    assert.equal(
      (await app.inject({ method: "POST", url: `${alias}/remove`, payload: { paths: ["old"] } }))
        .statusCode,
      200,
    );
    assert.equal(objects.has(key), false);
  }
});

test("built Files SDK keeps legacy dot bucket aliases in URL paths", async () => {
  const module = "../dist/sdk/storage.js";
  const { workspace } = (await import(module)) as typeof import("../src/sdk/storage.ts");
  const paths: string[] = [];
  const files = workspace(
    {
      request: async (path) => {
        paths.push(new URL(path, "https://service.test").pathname);
        return Response.json({ data: [] });
      },
    },
    "w",
  ).files;
  await files.from(".").list();
  await files.from("..").list();
  assert.deepEqual(paths, [
    "/v1/storage/workspaces/w/files/buckets/~./list",
    "/v1/storage/workspaces/w/files/buckets/~../list",
  ]);
});
