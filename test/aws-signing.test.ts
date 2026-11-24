import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { Readable } from "node:stream";
import { test } from "node:test";
import { signAwsRequest } from "../src/connections/aws-signing.ts";
import type { OutgoingRequest } from "../src/connections/types.ts";
import type { AwsJsonService, CredentialInput } from "../src/contracts/operator.ts";
import { costExplorerProvider } from "../src/extensions/aws-cost-explorer/operations.ts";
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
] as const;
const body = '{\n  "Key": "café"\n}';
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const mac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();
function verifySignature(
  service: AwsJsonService,
  raw: Buffer,
  headers: [string, string][],
  credential: Extract<CredentialInput, { kind: "aws" }>,
) {
  const h = Object.fromEntries(headers);
  assert.equal(h.host, service + ".us-east-1.amazonaws.com");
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
    "POST",
    "/",
    "",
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
