import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { FilesBackend } from "../src/files/backend.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { filesHttp } from "./support/files-http.ts";

/** A remote-style backend: it stores bytes but has no way to sign provider URLs. */
function remoteBackend() {
  const objects = new Map<string, string>();
  const reads: string[] = [];
  const backend: FilesBackend = {
    close: async () => {},
    createBucket: async () => {},
    bucketExists: async () => true,
    listBuckets: async () => [{ name: "assets" }],
    putObject: async ({ key, body }) => {
      objects.set(key, Buffer.from(body as Buffer).toString("utf8"));
      return {};
    },
    getObject: async (key) => {
      reads.push(key);
      const value = objects.get(key);
      if (value === undefined) throw new ServiceError(404, "files-not-found", "Object not found");
      return {
        body: Readable.from([value]),
        size: Buffer.byteLength(value),
        contentType: "text/html",
      };
    },
    deleteObjects: async (keys) => {
      for (const key of keys) objects.delete(key);
    },
    listObjects: async () => [],
  };
  return { backend, objects, reads };
}

const sign = (app: Awaited<ReturnType<typeof filesHttp>>["app"], url: string, path: string) =>
  app.inject({ method: "POST", url: `${url}/sign`, payload: { path, expiresIn: 60 } });

test("signed links on a remote backend are TDAS-origin bearer links that stream the object", async (t) => {
  const { backend, objects, reads } = remoteBackend();
  const { app, base, id } = await filesHttp(t, backend);
  const path = "slides/North (Q1) – plan.pptx";
  const key = `${id}/files/buckets/assets/${path}`;
  objects.set(key, "<slide bytes>");

  const signed = await sign(app, `${base}/assets`, path);
  assert.equal(signed.statusCode, 200);
  const url = new URL(signed.json().data.signedUrl);
  assert.equal(url.origin, "https://service.test");
  assert.match(url.pathname, /^\/v1\/files\/download\/[a-f0-9]{32}$/);
  assert.ok(!url.href.includes("slides"), "the object path is sealed, not visible");

  const download = await app.inject(`${url.pathname}${url.search}`);
  assert.equal(download.statusCode, 200);
  assert.equal(download.body, "<slide bytes>");
  assert.deepEqual(reads, [key]);
  assert.equal(download.headers["content-type"], "application/octet-stream");
  assert.equal(download.headers["content-length"], String("<slide bytes>".length));
  assert.equal(download.headers["referrer-policy"], "no-referrer");
  assert.equal(
    download.headers["content-disposition"],
    `attachment; filename="North (Q1) _ plan.pptx"; filename*=UTF-8''North%20%28Q1%29%20%E2%80%93%20plan.pptx`,
  );
  assert.equal(download.headers["x-content-type-options"], "nosniff");
  assert.equal(download.headers["cache-control"], "no-store");
  assert.match(String(download.headers["content-security-policy"]), /default-src 'none'; sandbox/);

  const forged = new URL(url);
  forged.searchParams.set("token", `${url.searchParams.get("token")?.slice(0, -2)}AA`);
  assert.equal((await app.inject(`${forged.pathname}${forged.search}`)).statusCode, 403);
  const moved = `/v1/files/download/${"0".repeat(32)}${url.search}`;
  assert.equal((await app.inject(moved)).statusCode, 403);

  objects.delete(key);
  assert.equal((await app.inject(`${url.pathname}${url.search}`)).statusCode, 404);
});

test("signed links cover legacy dot-segment paths and dot buckets, since the key travels sealed", async (t) => {
  const { backend, objects } = remoteBackend();
  const { app, base, id } = await filesHttp(t, backend);
  for (const [bucket, alias, path] of [
    ["assets", "assets", "reports/./old.csv"],
    [".", "~.", "old.csv"],
    ["..", "~..", "older.csv"],
  ] as const) {
    objects.set(`${id}/files/buckets/${bucket}/${path}`, bucket);
    const signed = await sign(app, `${base}/${alias}`, path);
    assert.equal(signed.statusCode, 200, `${bucket}/${path}`);
    const url = new URL(signed.json().data.signedUrl);
    const download = await app.inject(`${url.pathname}${url.search}`);
    assert.equal(download.body, bucket);
    assert.match(String(download.headers["content-disposition"]), /filename="old(er)?\.csv"/);
  }
});

test("an object path ending in a slash downloads under a neutral name", async (t) => {
  const { backend, objects } = remoteBackend();
  const { app, base, id } = await filesHttp(t, backend);
  objects.set(`${id}/files/buckets/assets/reports/`, "folder-like");
  const url = new URL((await sign(app, `${base}/assets`, "reports/")).json().data.signedUrl);
  const download = await app.inject(`${url.pathname}${url.search}`);
  assert.equal(download.body, "folder-like");
  assert.equal(
    download.headers["content-disposition"],
    `attachment; filename="download"; filename*=UTF-8''download`,
  );
});

test("signed links answer like their workspace once it is no longer active", async (t) => {
  const { backend, objects } = remoteBackend();
  const { app, base, id, workspace } = await filesHttp(t, backend);
  objects.set(`${id}/files/buckets/assets/q1.csv`, "q1");
  const url = new URL((await sign(app, `${base}/assets`, "q1.csv")).json().data.signedUrl);
  const fetch = () => app.inject(`${url.pathname}${url.search}`);
  assert.equal((await fetch()).statusCode, 200);
  for (const [state, status, code] of [
    ["suspended", 409, "storage-workspace-inactive"],
    ["archived", 409, "storage-workspace-inactive"],
    ["retired", 404, "storage-workspace-not-found"],
  ] as const) {
    workspace.state = state;
    const response = await fetch();
    assert.equal(response.statusCode, status, state);
    assert.equal(response.json().error.code, code, state);
  }
  workspace.state = "active";
  assert.equal((await fetch()).statusCode, 200);
});

test("dot-segment and lone-surrogate names never become a download file name", async () => {
  const { attachmentDisposition } = await import("../src/files/downloads.ts");
  for (const key of ["w/files/buckets/.", "w/files/buckets/assets/..", "w/files/buckets/assets/"])
    assert.equal(
      attachmentDisposition(key),
      `attachment; filename="download"; filename*=UTF-8''download`,
      key,
    );
  assert.equal(
    attachmentDisposition("w/files/buckets/assets/a\ud800.csv"),
    `attachment; filename="a_.csv"; filename*=UTF-8''a%EF%BF%BD.csv`,
  );
});

test("object paths must be well-formed Unicode", async (t) => {
  const { app, base } = await filesHttp(t);
  const signed = await sign(app, `${base}/assets`, "a\ud800.csv");
  assert.equal(signed.statusCode, 400);
});

test("a signed link opened in a browser tab shows a page that starts the download", async (t) => {
  const { backend, objects, reads } = remoteBackend();
  const { app, base, id } = await filesHttp(t, backend);
  const key = `${id}/files/buckets/assets/decks/<Q1> & "plan".pptx`;
  objects.set(key, "<slide bytes>");
  const url = new URL(
    (await sign(app, `${base}/assets`, 'decks/<Q1> & "plan".pptx')).json().data.signedUrl,
  );
  const navigate = (path: string) =>
    app.inject({
      url: path,
      headers: { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" },
    });

  const page = await navigate(`${url.pathname}${url.search}`);
  assert.equal(page.statusCode, 200);
  assert.match(String(page.headers["content-type"]), /^text\/html/);
  assert.equal(page.headers["referrer-policy"], "no-referrer");
  assert.equal(page.headers["x-frame-options"], "DENY");
  assert.match(String(page.headers["content-security-policy"]), /frame-ancestors 'none'/);
  assert.ok(
    page.body.includes("&lt;Q1&gt; &amp; &quot;plan&quot;.pptx"),
    "names the file, escaped",
  );
  assert.ok(!page.body.includes('<Q1> & "plan"'), "never echoes the raw name");
  assert.deepEqual(reads, [], "the page does not read the object");
  const start = `${url.pathname}${url.search}&download=1`;
  assert.ok(page.body.includes(start.replaceAll("&", "&amp;")), "links the download");

  const download = await navigate(start);
  assert.equal(download.statusCode, 200);
  assert.equal(download.body, "<slide bytes>");
  assert.equal(download.headers["content-type"], "application/octet-stream");

  const expired = new URL(url);
  expired.searchParams.set("token", `${url.searchParams.get("token")?.slice(0, -2)}AA`);
  const refused = await navigate(`${expired.pathname}${expired.search}`);
  assert.equal(refused.statusCode, 403);
  assert.match(String(refused.headers["content-type"]), /^text\/html/);
  assert.ok(refused.body.includes("files-download-invalid"));

  objects.delete(key);
  const missing = await navigate(start);
  assert.equal(missing.statusCode, 404);
  assert.match(String(missing.headers["content-type"]), /^text\/html/);
});
