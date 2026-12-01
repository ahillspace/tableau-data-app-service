import assert from "node:assert/strict";
import { test } from "node:test";
import { filesHttp } from "./support/files-http.ts";

test("Files rejects malformed upload options and accepts valid overwrite options together", async (t) => {
  const { app, bucket } = await filesHttp(t);
  for (const query of [
    "upsert=yes",
    "contentType=text/plain&contentType=text/csv",
    "upsert=true&cacheControl=1&cacheControl=2",
  ]) {
    const response = await app.inject({
      method: "POST",
      url: `${bucket}/objects?path=a&${query}`,
      payload: "value",
      headers: { "content-type": "text/plain" },
    });
    assert.equal(response.statusCode, 400, response.body);
    assert.equal(response.json().error.code, "invalid-request");
    assert.ok(response.json().error.fields.length > 0);
  }
  for (const body of ["first", "second"]) {
    const response = await app.inject({
      method: "POST",
      url: `${bucket}/objects?path=a&upsert=true&contentType=text/plain&cacheControl=10`,
      payload: body,
      headers: { "content-type": "text/plain" },
    });
    assert.equal(response.statusCode, 200, response.body);
  }
  assert.equal((await app.inject(`${bucket}/objects?path=a`)).body, "second");
});
