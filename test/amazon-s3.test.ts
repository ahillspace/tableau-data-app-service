import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { amazonS3Provider as provider } from "../src/extensions/amazon-s3/operations.ts";
import { parseS3List } from "../src/extensions/amazon-s3/xml.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = {
  bucket: "fixture-bucket",
  region: "us-east-1",
  prefix: "reports/",
  columns: ["name", "amount"],
  maxRows: 2,
  maxBytes: 1024,
  requestChecksums: true,
};
async function call(
  index: number,
  body: string,
  input: unknown = provider.operations[index]!.example,
  extra: [string, string][] = [],
  status = 200,
  overrides: unknown = options,
) {
  const op = provider.operations[index]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(overrides),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: extra, body: Readable.from([body]) };
      },
    },
  });
  return { request, output: op.output.parse(output) as Record<string, unknown> };
}
const xml = (extra = "", key = "reports%2Fmonthly.csv") =>
  `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>fixture-bucket</Name><Prefix>reports%2F</Prefix><MaxKeys>100</MaxKeys><KeyCount>1</KeyCount><EncodingType>url</EncodingType><IsTruncated>true</IsTruncated><NextContinuationToken>opaque&amp;+token</NextContinuationToken><Contents><Key>${key}</Key><ETag>&quot;multipart-2&quot;</ETag><Size>50</Size><LastModified>2026-01-01T00:00:00Z</LastModified><StorageClass>STANDARD</StorageClass><ChecksumAlgorithm>SHA256</ChecksumAlgorithm>${extra}</Contents></ListBucketResult>`;
const metadata = (bytes: string): [string, string][] => [
  ["ETag", '"multipart-2"'],
  ["Content-Length", String(Buffer.byteLength(bytes))],
  ["Last-Modified", "Thu, 01 Jan 2026 00:00:00 GMT"],
  ["x-amz-version-id", "opaque/version+id"],
];
test("S3 discovery, scoped signing placement and one XML page preserve opaque tokens without URLs", async () => {
  new Extensions({ providerPackages: [provider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/amazon-s3.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.credentialPlacement.kind, "aws-s3-read");
  const { output, request } = await call(0, xml());
  assert.equal(request?.host, "https://fixture-bucket.s3.us-east-1.amazonaws.com");
  assert.equal(request?.path, "/?list-type=2&prefix=reports%2F&max-keys=100&encoding-type=url");
  assert.equal(output.nextContinuationToken, "opaque&+token");
  assert.ok(!JSON.stringify(output).includes("http"));
  await assert.rejects(call(0, xml(), { continuationToken: "opaque&+token" }), {
    code: "amazon-s3-invalid-response",
  });
  assert.throws(() =>
    provider.operations[0]!.options.parse({ ...options, bucket: "dotted.bucket" }),
  );
  assert.throws(() =>
    provider.operations[0]!.options.parse({ ...options, region: "us-gov-west-1" }),
  );
});
test("S3 rejects malformed 200 XML, DTD, duplicate identity, cross-prefix keys and bad counts", async () => {
  for (const body of [
    xml().replace("</Contents>", ""),
    xml("<ETag>&quot;other&quot;</ETag>"),
    xml("", "private%2Fsecret.csv"),
    xml().replace("<KeyCount>1", "<KeyCount>2"),
    xml().replace('<?xml version="1.0"?>', '<!DOCTYPE x [<!ENTITY a "x">]>'),
  ])
    await assert.rejects(call(0, body), { code: "amazon-s3-invalid-response" });
  assert.throws(() =>
    parseS3List(Buffer.from(xml()), { ...options, bucket: "other", maxKeys: 100 }),
  );
});
test("S3 HEAD version encoding and selected metadata omit arbitrary custom headers", async () => {
  const { output, request } = await call(
    1,
    "",
    { objectName: "reports/monthly.csv", versionId: "opaque/version+id" },
    [...metadata(""), ["x-amz-meta-secret", "do-not-return"]],
  );
  assert.equal(request?.method, "HEAD");
  assert.equal(request?.path, "/reports/monthly.csv?versionId=opaque%2Fversion%2Bid");
  assert.equal(output.etag, '"multipart-2"');
  assert.ok(!JSON.stringify(output).includes("do-not-return"));
  assert.ok(request?.headers?.some(([k, v]) => k === "x-amz-checksum-mode" && v === "ENABLED"));
  await assert.rejects(call(1, "", { objectName: "elsewhere/monthly.csv" }), {
    code: "invalid-input",
  });
});
test("S3 projected CSV/JSON/NDJSON read is conditional, bounded and full-object SHA256 verified", async () => {
  for (const [format, body] of [
    ["csv", "name,amount,secret\nalpha,12,hidden\n"],
    ["json", '[{"name":"alpha","amount":12,"secret":"hidden"}]'],
    ["ndjson", '{"name":"alpha","amount":12,"secret":"hidden"}\n'],
  ] as const) {
    const digest = createHash("sha256").update(body).digest("base64");
    const { request, output } = await call(
      2,
      body,
      { objectName: "reports/monthly.csv", etag: '"multipart-2"', format },
      [
        ...metadata(body),
        ["x-amz-checksum-type", "FULL_OBJECT"],
        ["x-amz-checksum-sha256", digest],
      ],
    );
    assert.equal(request?.method, "GET");
    assert.ok(request?.headers?.some(([k, v]) => k === "if-match" && v === '"multipart-2"'));
    assert.deepEqual(output.verifiedAlgorithms, ["SHA256"]);
    assert.ok(!JSON.stringify(output).includes("hidden"));
    assert.deepEqual((output.table as { columns: string[] }).columns, ["name", "amount"]);
  }
});
test("S3 ETag is not MD5; composite/unsupported checksums are unverified and integrity/bounds fail closed", async () => {
  const body = '[{"name":"alpha","amount":12}]';
  const input = { objectName: "reports/monthly.csv", etag: '"multipart-2"', format: "json" };
  const composite = await call(2, body, input, [
    ...metadata(body),
    ["x-amz-checksum-type", "COMPOSITE"],
    ["x-amz-checksum-sha256", "composite-value-2"],
  ]);
  assert.deepEqual(composite.output.verifiedAlgorithms, []);
  assert.deepEqual(composite.output.unverifiedAlgorithms, ["SHA256"]);
  const unsupported = await call(2, body, input, [
    ...metadata(body),
    ["x-amz-checksum-type", "FULL_OBJECT"],
    ["x-amz-checksum-crc64nvme", "retained-only"],
  ]);
  assert.deepEqual(unsupported.output.verifiedAlgorithms, []);
  assert.deepEqual(unsupported.output.unverifiedAlgorithms, ["CRC64NVME"]);
  await assert.rejects(call(2, body, { ...input, versionId: "another-version" }, metadata(body)), {
    code: "amazon-s3-invalid-response",
  });
  await assert.rejects(
    call(
      2,
      '[{"name":"a","amount":9007199254740993}]',
      input,
      metadata('[{"name":"a","amount":9007199254740993}]'),
    ),
    { code: "amazon-s3-invalid-report" },
  );

  for (const headers of [
    [...metadata(body), ["x-amz-checksum-type", "FULL_OBJECT"], ["x-amz-checksum-sha256", "bad"]],
    [...metadata(body), ["content-encoding", "gzip"]],
    [...metadata(body), ["etag", '"duplicate"']],
  ] as [string, string][][])
    await assert.rejects(call(2, body, input, headers));
  await assert.rejects(call(2, body, input, metadata(body), 200, { ...options, maxBytes: 2 }), {
    code: "amazon-s3-report-too-large-or-encoded",
  });
  await assert.rejects(call(2, body, input, [], 412), { code: "amazon-s3-http-error" });
  await assert.rejects(call(2, body, input, metadata(body), 206), {
    code: "amazon-s3-invalid-report",
  });
  await assert.rejects(
    call(
      2,
      '{"name":"a","amount":1}\n\n',
      { ...input, format: "ndjson" },
      metadata('{"name":"a","amount":1}\n\n'),
    ),
    { code: "amazon-s3-invalid-report" },
  );
});
