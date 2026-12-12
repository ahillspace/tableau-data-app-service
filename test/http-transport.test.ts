import assert from "node:assert/strict";
import { type RequestOptions, request } from "node:http";
import { Readable } from "node:stream";
import { test } from "node:test";
import { decodeNativeMetadata } from "../src/contracts/native-carrier.ts";
import { Outbound } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

const HSTS = "max-age=63072000; includeSubDomains; preload";

/** Real HTTP retains separate wire fields, unlike Fastify injection or Fetch's joined headers. */
async function receive(origin: string, path: string, options: RequestOptions = {}, body?: string) {
  const result = await new Promise<{
    status: number | undefined;
    headers: import("node:http").IncomingHttpHeaders;
    rawHeaders: string[];
    body: Buffer;
  }>((resolve, reject) => {
    const req = request(new URL(path, origin), options, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          rawHeaders: res.rawHeaders,
          body: Buffer.concat(chunks),
        }),
      );
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("HTTP response timed out")));
    req.end(body);
  });
  const values: string[] = [];
  for (let i = 0; i < result.rawHeaders.length; i += 2)
    if (result.rawHeaders[i]!.toLowerCase() === "strict-transport-security")
      values.push(result.rawHeaders[i + 1]!);
  assert.deepEqual(values, [HSTS], `${options.method ?? "GET"} ${path}`);
  return result;
}

test("the listening web edge sets one fixed HSTS field on pages, assets, redirects and errors", async (t) => {
  const f = await intakeFixture(true);
  t.after(() => f.close());
  for (const [path, status] of [
    ["/console", 200],
    ["/console/assets/index.js", 200],
    ["/console/assets/index.css", 200],
    ["/v1/tools/sdk/index.js", 200],
    ["/v1/discovery", 200],
    ["/health/live", 200],
    ["/health/ready", 200],
    ["/tableau/sign-in", 302],
    ["/operator-sign-in?mode=console", 303],
    ["/missing", 404],
    ["/v1/missing", 404],
    ["/v1/session", 401],
  ] as const) {
    const response = await receive(f.origin, path, {
      headers: { "x-forwarded-proto": "http", "x-forwarded-host": "ignored.example" },
    });
    assert.equal(response.status, status, path);
  }
  const malformed = await receive(
    f.origin,
    "/v1/app-sign-ins",
    { method: "POST", headers: { "content-type": "application/json" } },
    "{",
  );
  assert.equal(malformed.status, 400);
  const preflight = await receive(f.origin, "/v1/native/example/anything", {
    method: "OPTIONS",
    headers: { origin: "null", "access-control-request-method": "PROPFIND" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], "*");
  t.mock.method(f.h.identity, "authenticate", async () => {
    throw new Error("synthetic identity failure");
  });
  const failed = await receive(f.origin, "/v1/session", {
    headers: { "tableau-service-authorization": `Bearer ${f.app.bearer}` },
  });
  assert.equal(failed.status, 500);
  assert.equal(failed.headers["tableau-service-error"], "1");
});

test("native HSTS belongs to the web edge while duplicate fields, metadata and bytes survive", async (t) => {
  const f = await intakeFixture();
  const outbound = new Outbound({
    connectTimeoutMs: 2000,
    headersTimeoutMs: 2000,
    idleTimeoutMs: 2000,
  });
  t.after(async () => {
    await f.close();
    await outbound.close();
  });
  await f.c.definitions.create("test", {
    id: "transport",
    displayName: "Transport",
    authentication: { method: "none" },
    ownership: "shared",
    audience: [f.siteId],
    apiHosts: ["https://provider.example.test"],
  });
  const payload = Buffer.from([0, 255, 13, 10, 128, 97]);
  let status = 207;
  t.mock.method(outbound, "request", async () => ({
    status,
    headers: [
      ["Strict-Transport-Security", "max-age=0"],
      ["STRICT-TRANSPORT-SECURITY", "max-age=1"],
      ["X-Provider", "first"],
      ["X-Provider", "second"],
      ["Location", "/next"],
      ["Access-Control-Allow-Origin", "https://provider.example.test"],
    ],
    body: Readable.from([payload.subarray(0, 3), payload.subarray(3)]),
  }));
  const replica = await f.replica(outbound);
  const headers = { "tableau-service-authorization": `Bearer ${f.app.bearer}`, origin: "null" };
  const direct = await receive(replica.origin, "/v1/native/transport/bytes", { headers });
  assert.equal(direct.status, 207);
  assert.deepEqual(direct.body, payload);
  assert.equal(direct.headers["access-control-allow-origin"], "*");
  assert.equal(direct.headers["cache-control"], "private, no-store");
  const duplicates = direct.rawHeaders.flatMap((name, i) =>
    i % 2 === 0 && name.toLowerCase() === "x-provider" ? [direct.rawHeaders[i + 1]] : [],
  );
  assert.deepEqual(duplicates, ["first", "second"]);
  status = 302;
  const redirect = await receive(replica.origin, "/v1/native/transport/redirect", { headers });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, "/next");
  assert.deepEqual(redirect.body, payload);
  const carrier = await receive(replica.origin, "/v1/native/transport/redirect", {
    headers: { ...headers, "tableau-service-native-response": "1" },
  });
  assert.equal(carrier.status, 200);
  assert.equal(carrier.headers["tableau-service-native-origin"], "provider");
  const metadata = decodeNativeMetadata(
    carrier.headers["tableau-service-native-metadata"] as string,
    false,
  );
  assert.equal(metadata.status, 302);
  assert.ok(!metadata.headers.some(([name]) => name.toLowerCase() === "strict-transport-security"));
  assert.deepEqual(
    metadata.headers.filter(([name]) => name.toLowerCase() === "x-provider"),
    [
      ["X-Provider", "first"],
      ["X-Provider", "second"],
    ],
  );
  assert.deepEqual(carrier.body, payload);
});

test("a native header failure clears staged provider fields and retains HSTS and readable service errors", async (t) => {
  const f = await intakeFixture();
  const outbound = new Outbound({
    connectTimeoutMs: 2000,
    headersTimeoutMs: 2000,
    idleTimeoutMs: 2000,
  });
  t.after(async () => {
    await f.close();
    await outbound.close();
  });
  await f.c.definitions.create("test", {
    id: "unsendable",
    displayName: "Unsendable",
    authentication: { method: "none" },
    ownership: "shared",
    audience: [f.siteId],
    apiHosts: ["https://provider.example.test"],
  });
  let body: Readable | undefined;
  t.mock.method(outbound, "request", async () => ({
    status: 200,
    headers: [
      ["X-Provider", "must disappear"],
      ["Content-Length", "999999"],
      ["Set-Cookie", "provider=staged"],
      ["X-Unsendable", "invalid\nvalue"],
    ],
    body: (body = Readable.from(["must not relay"])),
  }));
  const replica = await f.replica(outbound);
  const response = await receive(replica.origin, "/v1/native/unsendable/bytes", {
    headers: { "tableau-service-authorization": `Bearer ${f.app.bearer}`, origin: "null" },
  });
  assert.equal(response.status, 502);
  assert.equal(response.headers["tableau-service-error"], "1");
  assert.equal(response.headers["access-control-allow-origin"], "*");
  assert.ok(response.headers["access-control-expose-headers"]?.includes("tableau-service-error"));
  for (const name of ["x-provider", "content-length", "set-cookie", "x-unsendable"])
    assert.equal(response.headers[name], undefined, name);
  assert.equal(JSON.parse(response.body.toString()).error.code, "upstream-interrupted");
  assert.equal(body?.destroyed, true);
});
