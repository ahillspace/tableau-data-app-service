import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Agent, createServer, type IncomingHttpHeaders } from "node:http";
import { connect } from "node:net";
import { Readable } from "node:stream";
import { test } from "node:test";
import { filesConfiguration } from "../src/files/config.ts";
import { S3Store } from "../src/files/s3.ts";
import { ServiceError } from "../src/platform/errors.ts";

const accessKeyId = "GOOGSYNTHETICACCESSKEY";
const secretAccessKey = "synthetic-secret-only";
const gcsBucket = "tdas-gcs-synthetic";
const s3Bucket = "tdas-s3-synthetic";

type Seen = { method: string; path: string; headers: IncomingHttpHeaders; body: Buffer };

const headerNames = (headers: IncomingHttpHeaders) =>
  Object.keys(headers).map((name) => name.toLowerCase());

const collect = async (body: Readable) => {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
};

async function localObjectStore() {
  const seen: Seen[] = [];
  const objects = new Map<string, Buffer>();
  const server = createServer(async (request, response) => {
    // The SDK adjusts its signing clock from the server date.
    response.setHeader("date", new Date().toUTCString());
    const url = new URL(request.url ?? "/", "http://local");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    seen.push({
      method: request.method ?? "",
      path: request.url ?? "",
      headers: request.headers,
      body,
    });
    if (request.method === "POST" && url.searchParams.has("delete")) {
      response.writeHead(200, { "content-type": "application/xml" });
      response.end(
        '<?xml version="1.0" encoding="UTF-8"?><DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Deleted><Key>objects/a.txt</Key></Deleted></DeleteResult>',
      );
      return;
    }
    if (request.method === "PUT") {
      // https://cloud.google.com/storage/docs/request-preconditions
      if (request.headers["x-goog-if-generation-match"] === "0" && objects.has(url.pathname)) {
        response.writeHead(412, { "content-type": "application/xml" });
        response.end("<Error><Code>PreconditionFailed</Code></Error>");
        return;
      }
      objects.set(url.pathname, body);
    }
    if (request.method === "GET") {
      if (url.searchParams.has("list-type")) {
        response.writeHead(200, { "content-type": "application/xml" });
        response.end("<ListBucketResult/>");
        return;
      }
      const object = objects.get(url.pathname);
      response.writeHead(object ? 200 : 404, { "content-type": "text/plain" });
      response.end(object);
      return;
    }
    response.writeHead(200, { etag: '"synthetic-etag"' });
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No local object store address");
  return {
    seen,
    port: address.port,
    close: async () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

const goog4 = (seen: Seen) => {
  const authorization = seen.headers.authorization ?? "";
  assert.match(
    authorization,
    new RegExp(
      `^GOOG4-HMAC-SHA256 Credential=${accessKeyId}/\\d{8}/auto/storage/goog4_request, SignedHeaders=[^,]+, Signature=[0-9a-f]{64}$`,
    ),
  );
  assert.ok(!headerNames(seen.headers).some((name) => name.startsWith("x-amz-")));
  assert.match(String(seen.headers["x-goog-date"]), /^\d{8}T\d{6}Z$/);
  assert.ok(seen.headers["x-goog-content-sha256"]);
  const signedHeaders = (/SignedHeaders=([^,]+)/.exec(authorization)?.[1] ?? "").split(";");
  for (const name of ["host", "x-goog-date", "x-goog-content-sha256"])
    assert.ok(signedHeaders.includes(name), `${name} is signed`);
  return signedHeaders;
};

// Fixed HMACs computed independently with Python hashlib/hmac using Google's V4 rules:
// https://cloud.google.com/storage/docs/authentication/canonical-requests
// https://cloud.google.com/storage/docs/authentication/signatures#signing-process
function assertKnownSignature(request: Seen, signedHeaders: string, signature: string) {
  assert.ok(!headerNames(request.headers).some((name) => name.startsWith("x-amz-")));
  assert.equal(request.headers.host, "storage.example.test");
  assert.equal(request.headers["x-goog-date"], "20260917T080910Z");
  assert.equal(
    request.headers.authorization,
    `GOOG4-HMAC-SHA256 Credential=${accessKeyId}/20260917/auto/storage/goog4_request, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  );
}

test("Files sends signed Google XML requests and preserves create-only objects", async (t) => {
  const store = await localObjectStore();
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-09-17T08:09:10Z") });
  // Keep the signed Host stable while sending real HTTP through an ephemeral loopback port.
  t.mock.method(Agent.prototype, "createConnection", () => connect(store.port, "127.0.0.1"));
  const endpoint = "http://storage.example.test";
  const gcs = new S3Store({
    backend: "gcs",
    endpoint,
    region: "auto",
    bucket: gcsBucket,
    accessKeyId,
    secretAccessKey,
    forcePathStyle: true,
  });
  const s3 = new S3Store({
    backend: "s3",
    endpoint,
    region: "us-east-1",
    bucket: s3Bucket,
    accessKeyId: "SYNTHETICS3ACCESSKEY",
    secretAccessKey,
    forcePathStyle: true,
  });
  t.after(async () => {
    gcs.close();
    s3.close();
    await store.close();
  });

  store.seen.length = 0;
  await gcs.createBucket("workspace-a", "assets");
  const create = store.seen.at(-1);
  assert.ok(create);
  assert.equal(create.method, "PUT");
  assert.match(
    create.path,
    new RegExp(`^/${gcsBucket}/workspace-a/files/_meta/buckets/assets\\.json(?:\\?.*)?$`),
  );
  assert.equal(create.headers["x-goog-if-generation-match"], "0");
  assert.ok(!headerNames(create.headers).includes("if-none-match"));
  assert.ok(goog4(create).includes("x-goog-if-generation-match"));
  assert.equal(
    create.headers["x-goog-content-sha256"],
    createHash("sha256").update(create.body).digest("hex"),
  );

  store.seen.length = 0;
  const key = "objects/été +%#.txt";
  const createBody = Buffer.from("synthetic-body");
  await gcs.putObject({
    key,
    body: Readable.from([createBody]),
    contentLength: createBody.byteLength,
    contentType: "text/plain",
    ifNoneMatch: true,
  });
  const createWrite = store.seen.at(-1);
  assert.ok(createWrite);
  assert.equal(createWrite.method, "PUT");
  assert.equal(createWrite.headers["x-goog-if-generation-match"], "0");
  assert.ok(!headerNames(createWrite.headers).includes("if-none-match"));
  assert.equal(
    createWrite.path,
    "/tdas-gcs-synthetic/objects/%C3%A9t%C3%A9%20%2B%25%23.txt?x-id=PutObject",
  );
  assert.equal(createWrite.headers["content-length"], "14");
  assert.equal(createWrite.headers["content-type"], "text/plain");
  assertKnownSignature(
    createWrite,
    "content-length;content-type;host;x-goog-content-sha256;x-goog-date;x-goog-if-generation-match",
    "384e063e249fb90519d110523c16a9e02deac16b1df38d439a05348f33979e1f",
  );
  assert.equal(createWrite.headers["x-goog-content-sha256"], "UNSIGNED-PAYLOAD");
  assert.equal(createWrite.body.toString("utf8"), "synthetic-body");

  store.seen.length = 0;
  await assert.rejects(
    gcs.putObject({
      key,
      body: Buffer.from("duplicate"),
      ifNoneMatch: true,
    }),
    (error: unknown) =>
      error instanceof ServiceError &&
      error.status === 400 &&
      error.code === "files-already-exists",
  );
  await assert.rejects(
    gcs.createBucket("workspace-a", "assets"),
    (error: unknown) =>
      error instanceof ServiceError &&
      error.status === 409 &&
      error.code === "files-bucket-already-exists",
  );
  assert.equal(await collect((await gcs.getObject(key)).body), "synthetic-body");

  await gcs.putObject({ key, body: Buffer.from("replacement") });
  const overwrite = store.seen.at(-1);
  assert.ok(overwrite);
  assert.ok(!headerNames(overwrite.headers).includes("x-goog-if-generation-match"));
  assert.ok(!headerNames(overwrite.headers).includes("if-none-match"));
  goog4(overwrite);
  assert.equal(await collect((await gcs.getObject(key)).body), "replacement");

  await gcs.listObjects("objects/été +%#/", { limit: 1, offset: 0 });
  const listing = store.seen.at(-1);
  assert.ok(listing);
  assert.equal(listing.method, "GET");
  assert.equal(
    listing.path,
    "/tdas-gcs-synthetic/?delimiter=%2F&list-type=2&max-keys=100&prefix=objects%2F%C3%A9t%C3%A9%20%2B%25%23%2F",
  );
  assert.equal(listing.headers["x-goog-content-sha256"], createHash("sha256").digest("hex"));
  assertKnownSignature(
    listing,
    "host;x-goog-content-sha256;x-goog-date",
    "e2d5b2de6bb1d5f8cb1d6c706a1f221b39ff1df9f0f4a659cec6a0b650d71755",
  );

  store.seen.length = 0;
  await gcs.deleteObjects(["objects/a.txt"]);
  const remove = store.seen.at(-1);
  assert.ok(remove);
  assert.equal(remove.method, "POST");
  assert.ok(goog4(remove).includes("content-md5"));
  assert.equal(
    remove.headers["content-md5"],
    createHash("md5").update(remove.body).digest("base64"),
  );

  store.seen.length = 0;
  await s3.putObject({
    key: "objects/s3-create-only.txt",
    body: Buffer.from("synthetic-body"),
    ifNoneMatch: true,
  });
  const s3Write = store.seen.at(-1);
  assert.ok(s3Write);
  assert.equal(s3Write.headers["if-none-match"], "*");
  assert.ok(!headerNames(s3Write.headers).some((name) => name.startsWith("x-goog-")));
  assert.match(s3Write.headers.authorization ?? "", /^AWS4-HMAC-SHA256 /);
});

test("Files GCS configuration uses fixed Google settings and rejects mixed backends", () => {
  const gcs = filesConfiguration({
    FILES_BACKEND: "gcs",
    FILES_GCS_BUCKET: gcsBucket,
    FILES_GCS_ACCESS_KEY_ID: accessKeyId,
    FILES_GCS_SECRET_ACCESS_KEY: secretAccessKey,
  });
  assert.ok(gcs && "backend" in gcs);
  assert.equal(gcs.backend, "gcs");
  assert.equal(gcs.endpoint, "https://storage.googleapis.com");
  assert.equal(gcs.region, "auto");
  assert.equal(gcs.forcePathStyle, true);

  const dotted = filesConfiguration({
    FILES_GCS_BUCKET: "tdas_gcs.synthetic-bucket",
    FILES_GCS_ACCESS_KEY_ID: accessKeyId,
    FILES_GCS_SECRET_ACCESS_KEY: secretAccessKey,
  });
  assert.ok(dotted && "bucket" in dotted);
  assert.equal(dotted.bucket, "tdas_gcs.synthetic-bucket");

  const mixed = filesConfiguration({
    FILES_BACKEND: "gcs",
    FILES_S3_ENDPOINT: "https://s3.example.test",
    FILES_GCS_BUCKET: gcsBucket,
  });
  assert.ok(mixed && "reason" in mixed);
  assert.match(mixed.reason, /FILES_S3_ENDPOINT/);
  assert.ok(!mixed.reason.includes(secretAccessKey));
});

test("Files bucket marker checks use HEAD without stranding later S3 operations", async (t) => {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    seen.push({
      method: request.method ?? "",
      path: request.url ?? "",
      headers: request.headers,
      body: Buffer.alloc(0),
    });
    const path = request.url ?? "";
    request.resume();
    const xml = (code: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>synthetic</Message></Error>`;
    if (path.includes("forbidden")) {
      response.writeHead(403, { "content-type": "application/xml" });
      response.end(xml("AccessDenied"));
      return;
    }
    if (path.includes("missing")) {
      response.writeHead(404, { "content-type": "application/xml" });
      response.end(xml("NoSuchKey"));
      return;
    }
    if (request.method === "HEAD") {
      response.writeHead(200, { etag: '"marker-etag"' });
      response.end();
      return;
    }
    if (request.method === "GET") {
      response.writeHead(200, {
        "content-type": "text/plain",
        etag: '"object-etag"',
      });
      response.end("object-body");
      return;
    }
    if (request.method === "PUT") {
      response.writeHead(200, { etag: '"object-etag"' });
      response.end();
      return;
    }
    response.writeHead(405);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No local object store address");
  const store = new S3Store({
    backend: "s3",
    endpoint: `http://127.0.0.1:${address.port}`,
    region: "us-east-1",
    bucket: "marker-bucket",
    accessKeyId,
    secretAccessKey,
    forcePathStyle: true,
  });
  t.after(async () => {
    store.close();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  assert.equal(await store.bucketExists("ws", "missing"), false);
  assert.equal(await store.bucketExists("ws", "assets"), true);
  await assert.rejects(
    store.bucketExists("ws", "forbidden"),
    (error: unknown) =>
      error instanceof ServiceError && error.status === 403 && error.code === "files-forbidden",
  );
  const markers = seen.filter((request) => request.path.includes("_meta/buckets"));
  assert.ok(markers.length >= 3);
  assert.ok(markers.every((request) => request.method === "HEAD"));

  const before = seen.length;
  for (let i = 0; i < 60; i++) assert.equal(await store.bucketExists("ws", `assets-${i}`), true);
  assert.ok(seen.length - before > 50);
  await store.putObject({ key: "objects/after-markers.txt", body: Buffer.from("object-body") });
  const object = await store.getObject("objects/after-markers.txt");
  assert.equal(await collect(object.body), "object-body");
  assert.ok(
    !seen
      .slice(before)
      .some((request) => request.method === "GET" && request.path.includes("_meta")),
  );
});

test("Files listing merges multi-page keys and folders in one stable byte order", async (t) => {
  const prefix = "ws/files/buckets/assets/";
  const seen: URL[] = [];
  const contents = (key: string, etag: string) =>
    `<Contents><Key>${key}</Key><LastModified>2026-01-01T00:00:00.000Z</LastModified><ETag>&quot;${etag}&quot;</ETag><Size>1</Size><StorageClass>STANDARD</StorageClass></Contents>`;
  const folder = (key: string) => `<CommonPrefixes><Prefix>${key}</Prefix></CommonPrefixes>`;
  const page = (entries: string, truncated: boolean, next?: string) =>
    `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>listing-bucket</Name><Prefix>${prefix}</Prefix><MaxKeys>100</MaxKeys><IsTruncated>${truncated}</IsTruncated>${next ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}${entries}</ListBucketResult>`;
  const pages: Record<string, string> = {
    first: page(`${folder(`${prefix}z/`)}${contents(`${prefix}m.txt`, "m")}`, true, "second"),
    second: page(
      `${folder(`${prefix}A/`)}${folder(`${prefix}aa/`)}${contents(`${prefix}a.txt`, "a")}`,
      false,
    ),
  };
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "", "http://local");
    seen.push(url);
    request.resume();
    response.writeHead(200, { "content-type": "application/xml" });
    response.end(pages[url.searchParams.get("continuation-token") ?? "first"] ?? pages.first);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No local object store address");
  const store = new S3Store({
    backend: "s3",
    endpoint: `http://127.0.0.1:${address.port}`,
    region: "us-east-1",
    bucket: "listing-bucket",
    accessKeyId,
    secretAccessKey,
    forcePathStyle: true,
  });
  t.after(async () => {
    store.close();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  const rows = await store.listObjects(prefix, { limit: 3, offset: 1 });
  assert.deepEqual(
    rows.map((row) => row.name),
    ["a.txt", "aa", "m.txt"],
  );
  assert.deepEqual(
    rows.map((row) => row.id === null),
    [false, true, false],
  );
  assert.equal(seen.length, 2);
  for (const url of seen) {
    assert.equal(url.searchParams.get("list-type"), "2");
    assert.equal(url.searchParams.get("prefix"), prefix);
    assert.ok(Number(url.searchParams.get("max-keys")) <= 1000);
  }
});

test("remote listings reject missing and repeated continuation for objects and buckets", async (t) => {
  let token: string | undefined;
  let truncated = true;
  let calls = 0;
  const server = createServer((request, response) => {
    request.resume();
    calls++;
    response.writeHead(200, { "content-type": "application/xml" });
    response.end(
      `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>${truncated}</IsTruncated>${token ? `<NextContinuationToken>${token}</NextContinuationToken>` : ""}</ListBucketResult>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const store = new S3Store({
    backend: "s3",
    endpoint: `http://127.0.0.1:${address.port}`,
    region: "us-east-1",
    bucket: "listing-bucket",
    accessKeyId,
    secretAccessKey,
    forcePathStyle: true,
  });
  t.after(async () => {
    await store.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  for (const list of [
    () => store.listBuckets("ws"),
    () => store.listObjects("ws/", { limit: 10, offset: 0 }),
  ]) {
    token = undefined;
    calls = 0;
    await assert.rejects(list(), { code: "files-backend-error", status: 502 });
    assert.equal(calls, 1);
    token = "repeated";
    calls = 0;
    await assert.rejects(list(), { code: "files-backend-error", status: 502 });
    assert.equal(calls, 2);
    truncated = false;
    assert.deepEqual(await list(), []);
    truncated = true;
  }
});
