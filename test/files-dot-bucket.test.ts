import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { FilesBackend } from "../src/files/backend.ts";
import { S3Store } from "../src/files/s3.ts";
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
    const signed = await app.inject({
      method: "POST",
      url: `${alias}/sign`,
      payload: { path: "old", expiresIn: 60 },
    });
    assert.equal(signed.statusCode, 400);
    if (name === "..") {
      assert.equal(
        (await app.inject({ method: "POST", url: `${base}/~../list`, payload: {} })).statusCode,
        200,
      );
      continue;
    }
    await store.putObject({ key: `${id}/files/buckets/${name}/old`, body: Buffer.from(name) });
    assert.equal((await app.inject(`${alias}/objects?path=old`)).body, name);
    const removed = await app.inject({
      method: "POST",
      url: `${alias}/remove`,
      payload: { paths: ["old"] },
    });
    assert.equal(removed.statusCode, 200);
  }
});

test("cloud recovery preserves known dot-bucket objects and refuses normalized signed URLs", async (t) => {
  const objects = new Map<string, string>();
  const signedKeys: string[] = [];
  const signer = new S3Store({
    backend: "s3",
    endpoint: "https://cloud.test",
    region: "us-east-1",
    bucket: "fixture",
    accessKeyId: "fixture",
    secretAccessKey: "fixture",
    forcePathStyle: true,
  });
  t.after(() => signer.close());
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
    signedGetUrl: async (key, expiresIn) => {
      const url = await signer.signedGetUrl(key, expiresIn);
      signedKeys.push(key);
      return url;
    },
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
      (
        await app.inject({
          method: "POST",
          url: `${alias}/sign`,
          payload: { path: "old", expiresIn: 60 },
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (await app.inject({ method: "POST", url: `${alias}/remove`, payload: { paths: ["old"] } }))
        .statusCode,
      200,
    );
    assert.equal(objects.has(key), false);
  }
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: `${base}/assets/sign`,
        payload: { path: "reports/./old", expiresIn: 60 },
      })
    ).statusCode,
    400,
  );
  assert.deepEqual(signedKeys, []);
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: `${base}/assets/sign`,
        payload: { path: "reports/q.csv", expiresIn: 60 },
      })
    ).statusCode,
    200,
  );
  assert.deepEqual(signedKeys, [`${id}/files/buckets/assets/reports/q.csv`]);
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
