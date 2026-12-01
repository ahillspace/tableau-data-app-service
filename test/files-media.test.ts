import assert from "node:assert/strict";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";

test("Files round-trips charset and multipart boundary parameters", async (t) => {
  const { app, bucket } = await filesHttp(t);
  for (const [path, type] of [
    ["text", "text/plain; charset=iso-8859-1"],
    ["multi", "multipart/mixed; boundary=parts"],
    ["empty", "text/plain;"],
    ["trailing", "text/plain; charset=UTF-8;"],
    ["segments", "text/plain; ; charset=UTF-8; ;"],
    ["quoted", 'multipart/mixed; boundary="parts; more"'],
    ["escaped", 'text/plain; name="a\\"b.txt"'],
  ]) {
    const upload = await app.inject({
      method: "POST",
      url: `${bucket}/objects?path=${path}`,
      payload: "bytes",
      headers: { "content-type": type },
    });
    assert.equal(upload.statusCode, 200, upload.body);
    const download = await app.inject(`${bucket}/objects?path=${path}`);
    assert.equal(download.statusCode, 200);
    assert.equal(download.headers["content-type"], type);
    assert.equal(download.body, "bytes");
  }
  const invalid = await app.inject({
    method: "POST",
    url: `${bucket}/objects?path=invalid&contentType=invalid`,
    payload: "bytes",
    headers: { "content-type": "text/plain" },
  });
  assert.equal(invalid.statusCode, 400);
});

test("Files rejects malformed complete media-type parameters in headers and explicit options", async (t) => {
  const { app, bucket } = await filesHttp(t);
  for (const type of [
    "multipart/mixed; boundary",
    "text/plain; charset=",
    'text/plain; charset="unfinished',
    "text/plain; charset=a b",
    "text/plain; =utf-8",
  ]) {
    for (const explicit of [false, true]) {
      const url = `${bucket}/objects?path=invalid${explicit ? `&contentType=${encodeURIComponent(type)}` : ""}`;
      const response = await app.inject({
        method: "POST",
        url,
        payload: "bytes",
        headers: { "content-type": explicit ? "text/plain" : type },
      });
      assert.equal(response.statusCode, 400, `${type}: ${response.body}`);
      assert.equal(response.json().error.code, "invalid-request");
    }
  }
});
