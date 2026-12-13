import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { Readable } from "node:stream";
import { test } from "node:test";
import {
  signAwsRequest,
  signBedrockInference,
  signS3Read,
} from "../src/connections/aws-signing.ts";
import type { OutgoingRequest } from "../src/connections/types.ts";
import type { AwsJsonService, CredentialInput } from "../src/contracts/operator.ts";
import { amazonS3Provider } from "../src/extensions/amazon-s3/operations.ts";
import { athenaProvider } from "../src/extensions/aws-athena/operations.ts";
import { costExplorerProvider } from "../src/extensions/aws-cost-explorer/operations.ts";
import { bedrockProvider } from "../src/extensions/bedrock/operations.ts";
import type { OutboundRequest } from "../src/platform/outbound.ts";
import { intakeFixture } from "./support/intake.ts";

const keys = {
  kind: "aws",
  accessKeyId: "TESTCREDENTIAL000001",
  secretAccessKey: "OnlyForSyntheticTests00000000000000000000",
} as const;
const awsDate = new Date("2026-05-01T02:03:04.000Z");
const protocols = [
  ["athena", "AmazonAthena.GetQueryExecution", "1.1"],
  ["ce", "AWSInsightsIndexService.GetCostAndUsage", "1.1"],
  ["dynamodb", "DynamoDB_20120810.Query", "1.0"],
  ["logs", "Logs_20140328.FilterLogEvents", "1.1"],
  ["glue", "AWSGlue.GetTables", "1.1"],
  ["redshift-data", "RedshiftData.DescribeStatement", "1.1"],
] as const;
const body = '{\n  "Key": "café"\n}';
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const mac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();
function verifySignature(
  service: AwsJsonService | "s3" | "bedrock",
  raw: Buffer,
  headers: [string, string][],
  credential: Extract<CredentialInput, { kind: "aws" }>,
  route = { method: "POST", host: service + ".us-east-1.amazonaws.com", path: "/", query: "" },
) {
  const h = Object.fromEntries(headers);
  assert.equal(h.host, route.host);
  assert.equal(h["x-amz-content-sha256"], sha256(raw));
  assert.equal(h["x-amz-security-token"], credential.sessionToken);
  const match =
    /^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
      h.authorization!,
    );
  assert.ok(match);
  const date = h["x-amz-date"]!,
    day = date.slice(0, 8);
  const scope = [day, "us-east-1", service, "aws4_request"].join("/");
  assert.equal(match[1], credential.accessKeyId + "/" + scope);
  const signed = Object.keys(h)
    .filter((k) => k !== "authorization")
    .sort()
    .join(";");
  assert.equal(match[2], signed);
  const canonical = [
    route.method,
    route.path,
    route.query,
    signed
      .split(";")
      .map((k) => k + ":" + h[k] + "\n")
      .join(""),
    signed,
    sha256(raw),
  ].join("\n");
  const derived = [day, "us-east-1", service, "aws4_request"].reduce<Buffer>(
    (key, value) => mac(key, value),
    Buffer.from("AWS4" + credential.secretAccessKey),
  );
  assert.equal(
    match[3],
    mac(derived, ["AWS4-HMAC-SHA256", date, scope, sha256(canonical)].join("\n")).toString("hex"),
  );
}
const request = (target: string, version: string): OutgoingRequest => ({
  method: "POST",
  target: "/",
  headers: [
    ["x-amz-target", target],
    ["content-type", "application/x-amz-json-" + version],
    ["X-Amz-Date", "19990101T000000Z"],
    ["X-Amz-Security-Token", "fake"],
    ["authorization", "caller"],
    ["cookie", "private-cookie"],
    ["host", "elsewhere.invalid"],
  ],
});
test("all supported AWS JSON services sign the actual UTF-8 body, host, target, scope and optional session token", async () => {
  for (const [service, target, version] of protocols) {
    const outgoing = request(target, version);
    const credential = {
      ...keys,
      sessionToken: "syntheticSession",
      expiresAt: "2027-01-01T00:00:00Z",
    };
    const raw = await signAwsRequest(
      { kind: "aws-sigv4", service, region: "us-east-1" },
      credential,
      new URL("https://" + service + ".us-east-1.amazonaws.com"),
      outgoing,
      Readable.from([body.slice(0, 5), body.slice(5)]),
      AbortSignal.timeout(1000),
      () => awsDate,
    );
    assert.equal(raw.toString(), body);
    assert.deepEqual(outgoing.headers.map(([k]) => k).sort(), [
      "authorization",
      "content-type",
      "host",
      "x-amz-content-sha256",
      "x-amz-date",
      "x-amz-security-token",
      "x-amz-target",
    ]);
    assert.equal(Object.fromEntries(outgoing.headers)["x-amz-date"], "20260501T020304Z");
    verifySignature(service, raw, outgoing.headers, credential);
  }
});
test("AWS signer refuses other services, methods, paths, ambiguous headers, malformed or excessive bodies, and expired credentials", async () => {
  const [service, target, version] = protocols[0],
    origin = new URL("https://athena.us-east-1.amazonaws.com"),
    placement = { kind: "aws-sigv4", service, region: "us-east-1" } as const;
  const sign = (
    r: OutgoingRequest,
    payload: Parameters<typeof signAwsRequest>[4] = body,
    url = origin,
    credential: Extract<CredentialInput, { kind: "aws" }> = keys,
    signal = AbortSignal.timeout(1500),
  ) => signAwsRequest(placement, credential, url, r, payload, signal, () => awsDate);
  const original = request(target, version);
  for (const changed of [
    { ...original, method: "GET" },
    { ...original, target: "/?bucket" },
    { ...original, headers: [...original.headers, ["x-amz-target", target] as [string, string]] },
    request("Logs_20140328.FilterLogEvents", version),
    request(target, "1.0"),
  ]) {
    await assert.rejects(sign(changed), { status: 400 });
  }
  for (const url of [
    "https://athena.us-east-1.amazonaws.com.example.invalid",
    origin.href + "?q=1",
    origin.href + "path",
  ]) {
    await assert.rejects(sign(original, body, new URL(url)), { status: 400 });
  }
  for (const payload of [null, "", "[]", "null", Buffer.from([0xff])])
    await assert.rejects(sign(original, payload), { status: 400 });
  await assert.rejects(
    sign(original, Readable.from([Buffer.alloc(600000), Buffer.alloc(600000)])),
    { status: 413, upstream: "not-sent" },
  );
  await assert.rejects(
    sign(original, body, origin, {
      ...keys,
      sessionToken: "session",
      expiresAt: awsDate.toISOString(),
    }),
    { code: "needs-authorization", upstream: "not-sent" },
  );
  await assert.rejects(sign(original, body, origin, keys, AbortSignal.abort()), {
    name: "AbortError",
  });
});

test("AWS sealed keys rotate across replicas, native and named sends sign once, and expiry is visible before the next send", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [costExplorerProvider]);
  t.after(() => f.close());
  const other = await f.replica();
  const name = "aws-cost-explorer.cost-and-usage";
  const input = {
    timePeriod: { Start: "2026-01-01", End: "2026-02-01" },
    granularity: "MONTHLY",
    metrics: ["UnblendedCost"],
  };
  const shared = {
    id: "cost",
    displayName: "Cost report",
    ownership: "shared",
    audience: [f.siteId],
    authentication: { method: "static" },
    apiHosts: ["https://ce.us-east-1.amazonaws.com"],
    credentialPlacement: { kind: "aws-sigv4", service: "ce", region: "us-east-1" },
    operations: {
      [name]: { enabled: true, contractMajor: 1, options: { linkedAccountId: "123456789012" } },
    },
  };
  for (const change of [
    { apiHosts: ["https://other.example"] },
    { credentialPlacement: { kind: "aws-sigv4", service: "ce", region: "us-west-2" } },
    { credential: { kind: "token", value: "wrong" } },
  ]) {
    const rejected = await f.call("/v1/admin/definitions", { body: { ...shared, ...change } });
    assert.equal(rejected.status, 400);
  }
  const expiresAt = new Date(f.h.clock.now().getTime() + 120000).toISOString();
  const temporary = { ...keys, sessionToken: "temporaryTestOnly", expiresAt };
  const result = await f.call("/v1/admin/definitions", {
    body: { ...shared, credential: temporary },
  });
  assert.equal(result.status, 201, await result.clone().text());
  const view = (await result.json()).definition;
  let expected: Extract<CredentialInput, { kind: "aws" }> = temporary;
  const sent: string[] = [];
  t.mock.method(other.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    assert.equal(url.href, "https://ce.us-east-1.amazonaws.com/");
    assert.ok(Buffer.isBuffer(init.body));
    verifySignature("ce", init.body, init.headers, expected);
    sent.push(init.body.toString());
    return {
      status: 200,
      headers: [] as [string, string][],
      body: Readable.from(['{"ResultsByTime":[]}']),
    };
  });
  const native = (data: string, path = "/") =>
    fetch(other.origin + "/v1/native/cost" + path, {
      method: "POST",
      headers: {
        "Tableau-Service-Authorization": "Bearer " + f.app.bearer,
        "Tableau-Service-Host": "https://ce.us-east-1.amazonaws.com:443",
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": "AWSInsightsIndexService.GetCostAndUsage",
        cookie: "caller=secret",
        "x-amz-security-token": "caller",
      },
      body: data,
    });
  const named = () =>
    f.call("/v1/capabilities/cost/" + name, {
      origin: other.origin,
      bearer: f.app.bearer,
      body: { input },
    });
  const success = await named();
  assert.equal(success.status, 200, await success.clone().text());
  assert.equal(JSON.parse(sent[0]!).Filter.Dimensions.Values[0], "123456789012");
  assert.equal((await native(body)).status, 200);
  assert.equal(sent[1], body);
  assert.equal((await native(body, "/?q=1")).status, 400);
  assert.equal((await native("[]")).status, 400);
  assert.equal((await native("x".repeat(1024 * 1024 + 1))).status, 413);
  assert.equal(sent.length, 2);
  other.h.clock.offsetMs = 121000;
  const safeRead = await f.call("/v1/admin/definitions/cost", { origin: other.origin });
  const safe = (await safeRead.json()).definition;
  assert.equal(safe.credential.set, true);
  assert.ok(safe.setup.missing.includes("credential"));
  const discovery = await f.call("/v1/discovery", { origin: other.origin, bearer: f.app.bearer });
  const d = await discovery.json();
  assert.equal(
    d.providers.find((p: { id: string }) => p.id === "cost").connection.status,
    "needs-authorization",
  );
  const blocked = await native(body);
  assert.equal((await blocked.json()).error.code, "needs-authorization");
  assert.equal(sent.length, 2);
  const replacement = {
    ...keys,
    accessKeyId: "TESTCREDENTIAL000002",
    secretAccessKey: "ReplacementOnlyForTests000000000000000000",
  };
  const rotated = await f.call("/v1/admin/definitions/cost/secrets", {
    method: "PUT",
    body: { expectedVersion: view.version, credential: replacement },
  });
  assert.equal(rotated.status, 200, await rotated.clone().text());
  expected = replacement;
  assert.equal((await native(body)).status, 200);
  assert.equal(sent.length, 3);
  const lastView = await rotated.clone().json();
  const secondExpiry = new Date(other.h.clock.now().getTime() + 30000).toISOString();
  const renewed = { ...replacement, sessionToken: "NewTestSession", expiresAt: secondExpiry };
  const next = await f.call("/v1/admin/definitions/cost/secrets", {
    method: "PUT",
    body: { expectedVersion: lastView.definition.version, credential: renewed },
  });
  assert.equal(next.status, 200, await next.clone().text());
  expected = renewed;
  assert.equal((await native(body)).status, 200);
  other.h.clock.offsetMs += 31000;
  const secondSafe = await f.call("/v1/admin/definitions/cost", { origin: other.origin });
  assert.ok((await secondSafe.json()).definition.setup.missing.includes("credential"));
  assert.equal((await (await native(body)).json()).error.code, "needs-authorization");
  const total = sent.length;
  assert.equal(total, 4);
  const stored = await f.db
    .selectFrom("connections")
    .selectAll()
    .where("definition_id", "=", "cost")
    .execute();
  assert.ok(stored.some((r) => r.status === "needs-authorization" && !!r.sealed));
  const publicAndStored = JSON.stringify([view, safe, d, f.lines, stored, await rotated.json()]);
  for (const secret of [
    keys.accessKeyId,
    keys.secretAccessKey,
    temporary.sessionToken,
    replacement.accessKeyId,
    replacement.secretAccessKey,
  ])
    assert.equal(publicAndStored.includes(secret), false);
});

const s3Placement = { kind: "aws-s3-read", bucket: "report-fixture", region: "us-east-1" } as const;
const s3Origin = new URL("https://report-fixture.s3.us-east-1.amazonaws.com");
test("S3 SigV4 uses the actual canonical read path and query and only supported request headers", async () => {
  const routes = [
    {
      method: "GET",
      target: "/reports//Q1%20M%C3%A9ta+!'().csv?versionId=abc%2B%2F%3D",
      path: "/reports//Q1%20M%C3%A9ta%2B%21%27%28%29.csv",
      query: "versionId=abc%2B%2F%3D",
    },
    {
      method: "GET",
      target:
        "/?list-type=2&prefix=reports%2Fwith+space%2F&max-keys=100&encoding-type=url&continuation-token=a%2Bb%3D",
      path: "/",
      query:
        "continuation-token=a%2Bb%3D&encoding-type=url&list-type=2&max-keys=100&prefix=reports%2Fwith%20space%2F",
    },
    { method: "HEAD", target: "/", path: "/", query: "" },
  ];
  for (const route of routes) {
    const outgoing: OutgoingRequest = {
      method: route.method,
      target: route.target,
      headers: [
        ["if-match", '"revision"'],
        ["x-amz-checksum-mode", "ENABLED"],
        ["authorization", "external"],
        ["x-amz-security-token", "external"],
        ["cookie", "external"],
      ],
    };
    assert.equal(
      await signS3Read(
        s3Placement,
        keys,
        s3Origin,
        outgoing,
        null,
        AbortSignal.timeout(1000),
        () => awsDate,
      ),
      null,
    );
    assert.equal(outgoing.target, route.path + (route.query ? "?" + route.query : ""));
    assert.deepEqual(Object.keys(Object.fromEntries(outgoing.headers)).sort(), [
      "authorization",
      "host",
      "if-match",
      "x-amz-checksum-mode",
      "x-amz-content-sha256",
      "x-amz-date",
    ]);
    verifySignature("s3", Buffer.alloc(0), outgoing.headers, keys, {
      ...route,
      host: s3Origin.host,
    });
  }
});
test("S3 signing rejects replays, unbound destinations, ambiguous reads and expired session credentials before dispatch", async () => {
  const sign = (
    request: Partial<OutgoingRequest> = {},
    body: string | null = null,
    origin = s3Origin,
    credential: Extract<CredentialInput, { kind: "aws" }> = keys,
  ) =>
    signS3Read(
      s3Placement,
      credential,
      origin,
      { method: "GET", target: "/a", headers: [], ...request },
      body,
      AbortSignal.timeout(1000),
      () => awsDate,
    );
  for (const target of [
    "/",
    "/?uploads",
    "/?list-type=1",
    "/a?versionId=b&versionId=c",
    "/a?X-Amz-Signature=x",
    "/a?acl",
    "/x/%2E%2E/key",
    "/x/%2fkey",
    "/x#part",
    "/%FF",
    "/a?versionId=%GG",
  ])
    await assert.rejects(sign({ target }), { status: 400 });
  await assert.rejects(sign({ method: "PUT" }), { status: 400 });
  await assert.rejects(sign({}, "data"), { status: 400 });
  await assert.rejects(
    sign({
      headers: [
        ["If-Match", "v1"],
        ["if-match", "v2"],
      ],
    }),
    { status: 400 },
  );
  await assert.rejects(sign({}, null, new URL("https://elsewhere.example")), { status: 400 });
  await assert.rejects(
    sign({}, null, s3Origin, {
      ...keys,
      sessionToken: "expired",
      expiresAt: awsDate.toISOString(),
    }),
    { code: "needs-authorization", upstream: "not-sent" },
  );
});

test("named S3 report reads and native HEAD sign with the active sealed bucket keys across replicas", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [amazonS3Provider]);
  t.after(() => f.close());
  const other = await f.replica();
  const name = "amazon-s3.reports.read";
  const shared = {
    id: "s3-reports",
    displayName: "S3 reports",
    ownership: "shared",
    audience: [f.siteId],
    authentication: { method: "static" },
    apiHosts: [s3Origin.origin],
    credentialPlacement: s3Placement,
    operations: {
      [name]: {
        enabled: true,
        contractMajor: 1,
        options: {
          bucket: s3Placement.bucket,
          region: s3Placement.region,
          prefix: "reports/",
          columns: ["total"],
          requestChecksums: true,
        },
      },
    },
  };
  for (const wrong of [
    { apiHosts: ["https://*.s3.us-east-1.amazonaws.com"] },
    { credentialPlacement: { ...s3Placement, bucket: "unsafe--x-s3" } },
    { credentialPlacement: { ...s3Placement, region: "cn-north-1" } },
  ])
    assert.equal(
      (await f.call("/v1/admin/definitions", { body: { ...shared, ...wrong } })).status,
      400,
    );
  const created = await f.call("/v1/admin/definitions", { body: { ...shared, credential: keys } });
  assert.equal(created.status, 201, await created.clone().text());
  const definition = (await created.json()).definition;
  const data = Buffer.from("private,total\nprivate-data,42\n");
  let expected: Extract<CredentialInput, { kind: "aws" }> = keys;
  let sends = 0;
  t.mock.method(other.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    assert.equal(url.origin, s3Origin.origin);
    assert.equal(init.body, null);
    const path = "/reports/space%20%2B.csv",
      query = "versionId=v%2B1";
    assert.equal(init.rawTarget, path + "?" + query);
    verifySignature("s3", Buffer.alloc(0), init.headers, expected, {
      method: init.method,
      host: s3Origin.host,
      path,
      query,
    });
    const h = Object.fromEntries(init.headers);
    if (init.method === "GET") {
      assert.equal(h["if-match"], '"revision"');
      assert.equal(h["x-amz-checksum-mode"], "ENABLED");
    }
    sends++;
    const headers = [
      ["etag", '"revision"'],
      ["x-amz-version-id", "v+1"],
      ["content-type", "text/csv"],
      ["content-length", String(data.length)],
      ["last-modified", "Thu, 01 Jan 2026 00:00:00 GMT"],
      ["x-amz-checksum-type", "FULL_OBJECT"],
      ["x-amz-checksum-sha256", createHash("sha256").update(data).digest("base64")],
    ];
    return { status: 200, headers, body: Readable.from(init.method === "GET" ? [data] : []) };
  });
  const named = (objectName = "reports/space +.csv") =>
    f.call("/v1/capabilities/s3-reports/" + name, {
      origin: other.origin,
      bearer: f.app.bearer,
      body: { input: { objectName, format: "csv", etag: '"revision"', versionId: "v+1" } },
    });
  const read = await named();
  const payload = await read.json();
  assert.equal(read.status, 200, JSON.stringify(payload));
  assert.deepEqual(payload.result.table, { columns: ["total"], rowCount: 1, rows: [["42"]] });
  assert.deepEqual(payload.result.verifiedAlgorithms, ["SHA256"]);
  assert.equal(JSON.stringify(payload).includes("private-data"), false);
  assert.equal((await named("another/file.csv")).status, 400);
  assert.equal(sends, 1);
  const rotated = {
    ...keys,
    accessKeyId: "TESTCREDENTIAL000002",
    sessionToken: "TemporaryS3",
    expiresAt: new Date(other.h.clock.now().getTime() + 60000).toISOString(),
  };
  const update = await f.call("/v1/admin/definitions/s3-reports/secrets", {
    method: "PUT",
    body: { expectedVersion: definition.version, credential: rotated },
  });
  assert.equal(update.status, 200, await update.clone().text());
  expected = rotated;
  const native = (method: string) =>
    fetch(other.origin + "/v1/native/s3-reports/reports/space%20%2B.csv?versionId=v%2B1", {
      method,
      headers: { "Tableau-Service-Authorization": "Bearer " + f.app.bearer },
    });
  assert.equal((await native("HEAD")).status, 200);
  assert.equal((await native("DELETE")).status, 400);
  other.h.clock.offsetMs += 61000;
  assert.equal((await (await named()).json()).error.code, "needs-authorization");
  assert.equal(sends, 2);
  const safe = JSON.stringify([await update.json(), definition, f.lines, payload]);
  for (const secret of [
    keys.accessKeyId,
    keys.secretAccessKey,
    rotated.accessKeyId,
    rotated.sessionToken,
  ])
    assert.ok(!safe.includes(secret));
});

const bedrockPlacement = {
  kind: "aws-bedrock-model",
  region: "us-east-1",
  modelId: "anthropic.fixture:0",
} as const;
const runtime = new URL("https://bedrock-runtime.us-east-1.amazonaws.com");
test("Bedrock uses the bedrock signing name, escaped Runtime model path and bounded JSON bytes", async () => {
  const sign = (
    out: OutgoingRequest,
    payload: Readable | Buffer | string | null = body,
    origin = runtime,
  ) =>
    signBedrockInference(
      bedrockPlacement,
      keys,
      origin,
      out,
      payload,
      AbortSignal.timeout(2000),
      () => awsDate,
    );
  for (const action of ["converse", "count-tokens"]) {
    const req: OutgoingRequest = {
      method: "POST",
      target: "/model/anthropic.fixture%3A0/" + action,
      headers: [
        ["content-type", "application/json"],
        ["host", "external"],
        ["authorization", "external"],
        ["x-amzn-bedrock-trace", "ENABLED"],
      ],
    };
    const raw = await sign(req);
    assert.equal(raw.toString(), body);
    assert.equal(Object.hasOwn(Object.fromEntries(req.headers), "x-amzn-bedrock-trace"), false);
    verifySignature("bedrock", raw, req.headers, keys, {
      method: "POST",
      host: runtime.host,
      path: "/model/anthropic.fixture%253A0/" + action,
      query: "",
    });
  }
  const valid: OutgoingRequest = {
    method: "POST",
    target: "/model/anthropic.fixture%3A0/converse",
    headers: [["content-type", "application/json"]],
  };
  for (const target of [
    "/model/other/converse",
    valid.target + "?other",
    valid.target + "-stream",
    "/model/anthropic.fixture:0/invoke",
  ]) {
    await assert.rejects(sign({ ...valid, target }), { status: 400 });
  }
  await assert.rejects(sign({ ...valid, method: "GET" }), { status: 400 });
  await assert.rejects(
    sign({
      ...valid,
      headers: [
        ["content-type", "application/json"],
        ["Content-Type", "text/plain"],
      ],
    }),
    { status: 400 },
  );
  await assert.rejects(sign(valid, Buffer.alloc(1024 * 1024 + 1)), { status: 413 });
  await assert.rejects(sign(valid, "[]"), { status: 400 });
  await assert.rejects(
    sign(valid, body, new URL("https://bedrock-runtime.us-west-2.amazonaws.com")),
    { status: 400 },
  );
});

test("Bedrock counts through a bound model using the rotating shared AWS credential and refuses other models before sending", {
  timeout: 25000,
}, async (t) => {
  const f = await intakeFixture(false, [bedrockProvider, athenaProvider]);
  t.after(() => f.close());
  const other = await f.replica();
  const name = "bedrock.tokens.count",
    options = { region: bedrockPlacement.region, modelId: bedrockPlacement.modelId };
  const definition = {
    id: "claude-iam",
    displayName: "Claude model",
    ownership: "shared",
    audience: [f.siteId],
    apiHosts: [runtime.origin],
    authentication: { method: "static" },
    credentialPlacement: bedrockPlacement,
    credential: keys,
    operations: { [name]: { enabled: true, contractMajor: 1, options } },
  };
  for (const patch of [
    { apiHosts: ["https://bedrock-runtime.us-west-2.amazonaws.com"] },
    { credentialPlacement: { ...bedrockPlacement, modelId: "not/a/model" } },
    { authentication: { method: "none" } },
  ]) {
    assert.equal(
      (await f.call("/v1/admin/definitions", { body: { ...definition, ...patch } })).status,
      400,
    );
  }
  const wrongService = await f.call("/v1/admin/definitions", {
    body: {
      ...definition,
      id: "wrong-sigv4-service",
      apiHosts: ["https://dynamodb.us-east-1.amazonaws.com"],
      credentialPlacement: { kind: "aws-sigv4", service: "dynamodb", region: "us-east-1" },
      operations: {
        "aws-athena.queries.get": {
          enabled: true,
          contractMajor: 1,
          options: {
            region: "us-east-1",
            workgroup: "reports",
            catalog: "Catalog",
            database: "reporting",
            queryExecutionIds: ["allowed"],
          },
        },
      },
    },
  });
  assert.equal(wrongService.status, 400);
  const created = await f.call("/v1/admin/definitions", { body: definition });
  assert.equal(created.status, 201, await created.clone().text());
  let expected: Extract<CredentialInput, { kind: "aws" }> = keys;
  let sends = 0;
  t.mock.method(other.h.outbound, "request", async (url: URL, init: OutboundRequest) => {
    assert.equal(url.origin, runtime.origin);
    assert.equal(init.rawTarget, "/model/anthropic.fixture%3A0/count-tokens");
    assert.ok(Buffer.isBuffer(init.body));
    verifySignature("bedrock", init.body, init.headers, expected, {
      method: "POST",
      host: runtime.host,
      path: "/model/anthropic.fixture%253A0/count-tokens",
      query: "",
    });
    assert.deepEqual(JSON.parse(init.body.toString()), {
      input: { converse: { messages: [{ role: "user", content: [{ text: "test report" }] }] } },
    });
    sends++;
    return { status: 200, headers: [], body: Readable.from(['{"inputTokens":5}']) };
  });
  const named = () =>
    f.call("/v1/capabilities/claude-iam/" + name, {
      origin: other.origin,
      bearer: f.app.bearer,
      body: { input: { messages: [{ role: "user", text: "test report" }] } },
    });
  const count = await named();
  const record = await count.json();
  assert.equal(count.status, 200, JSON.stringify(record));
  assert.deepEqual(record.result, { inputTokens: 5 });
  const rotated = {
    ...keys,
    accessKeyId: "TESTCREDENTIAL000002",
    sessionToken: "PrivateSessionToken",
    expiresAt: new Date(other.h.clock.now().getTime() + 60000).toISOString(),
  };
  const update = await f.call("/v1/admin/definitions/claude-iam/secrets", {
    method: "PUT",
    body: { expectedVersion: (await created.json()).definition.version, credential: rotated },
  });
  assert.equal(update.status, 200);
  expected = rotated;
  assert.equal((await named()).status, 200);
  const otherModel = await fetch(other.origin + "/v1/native/claude-iam/model/other/converse", {
    method: "POST",
    headers: {
      "Tableau-Service-Authorization": "Bearer " + f.app.bearer,
      "content-type": "application/json",
    },
    body: "{}",
  });
  assert.equal(otherModel.status, 400);
  other.h.clock.offsetMs += 61000;
  assert.equal((await (await named()).json()).error.code, "needs-authorization");
  assert.equal(sends, 2);
});
