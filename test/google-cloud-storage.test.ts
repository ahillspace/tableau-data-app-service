import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/google-cloud-storage.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { googleCloudStorageProvider } from "../src/extensions/google-cloud-storage/operations.ts";
import { crc32c } from "../src/extensions/object-report.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = {
  bucket: "report-bucket",
  prefix: "reports/customer/",
  columns: ["region", "amount"],
  maxRows: 10,
  maxBytes: 1024,
};
const name = "reports/customer/monthly.csv";
const op = (name: string) =>
  googleCloudStorageProvider.operations.find((o) => o.name === `google-cloud-storage.${name}`)!;
async function run(
  name: string,
  input: unknown,
  bodies: (unknown | Buffer)[],
  captures: ProviderRequest[] = [],
  headers: [string, string][][] = [],
  status = 200,
) {
  const operation = op(name);
  return operation.run({
    input: operation.input.parse(input),
    options: operation.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        captures.push(r);
        assert.ok(bodies.length);
        const body = bodies.shift();
        return {
          status,
          headers: headers.shift() ?? [],
          body: Readable.from([Buffer.isBuffer(body) ? body : JSON.stringify(body)]),
        };
      },
    },
  });
}
const metadata = (bytes: Buffer) => ({
  name,
  bucket: options.bucket,
  generation: "1728391234567890",
  metageneration: "1",
  size: String(bytes.length),
  contentType: "text/csv",
  crc32c: crc32c(bytes),
  md5Hash: createHash("md5").update(bytes).digest("base64"),
});
test("GCS service-account read-only template and three contracts discover", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [googleCloudStorageProvider] });
  assert.deepEqual(template.definition.scopes, [
    "https://www.googleapis.com/auth/devstorage.read_only",
  ]);
  assert.equal(template.definition.authentication.method, "jwt_bearer");
  assert.deepEqual(template.definition.credentialImport.fields.issuer, ["client_email"]);
  assert.equal(googleCloudStorageProvider.operations.length, 3);
  for (const o of googleCloudStorageProvider.operations) o.input.parse(o.example);
  assert.equal(crc32c(Buffer.from("123456789")), "4waSgw==");
});
test("list pins bucket/prefix and native generation paging while omitting ACLs/media URLs", async () => {
  const bytes = Buffer.from("region,amount\nWest,10\n");
  const item = metadata(bytes);
  const captures: ProviderRequest[] = [];
  assert.deepEqual(
    await run(
      "objects.list",
      { versions: true, pageToken: "opaque+token" },
      [
        {
          kind: "storage#objects",
          items: [
            {
              ...item,
              mediaLink: "https://signed/private",
              acl: ["private"],
              metadata: { secret: "x" },
            },
          ],
          nextPageToken: "next",
        },
      ],
      captures,
    ),
    { items: [item], nextPageToken: "next" },
  );
  const q = new URL(captures[0]!.path, "https://storage.googleapis.com");
  assert.equal(captures[0]?.host, "https://storage.googleapis.com/storage/v1");
  assert.equal(q.pathname, "/b/report-bucket/o");
  assert.equal(q.searchParams.get("prefix"), options.prefix);
  assert.equal(q.searchParams.get("versions"), "true");
  assert.equal(q.searchParams.get("pageToken"), "opaque+token");
  assert.deepEqual(await run("objects.list", {}, [{ kind: "storage#objects" }]), { items: [] });
  await assert.rejects(run("objects.list", {}, [{}]), {
    code: "google-cloud-storage-invalid-response",
  });
});
test("CSV report pins immutable generation and checksums, preserving quoted multiline and decimal cells", async () => {
  const bytes = Buffer.from(
    '\ufeffregion,amount,private\r\n"North, West",123456789012345.6789,secret\r\n"South\nEast",10,x\r\n',
  );
  const meta = metadata(bytes);
  const captures: ProviderRequest[] = [];
  assert.deepEqual(
    await run("reports.read", { objectName: name, format: "csv" }, [meta, bytes], captures, [
      [],
      [
        ["content-length", String(bytes.length)],
        ["x-goog-generation", meta.generation],
      ],
    ]),
    {
      object: meta,
      table: {
        columns: options.columns,
        rows: [
          ["North, West", "123456789012345.6789"],
          ["South\nEast", "10"],
        ],
        rowCount: 2,
      },
      checksumVerified: true,
    },
  );
  assert.equal(captures.length, 2);
  const q = new URL(captures[1]!.path, "https://storage.googleapis.com");
  assert.equal(q.pathname, "/b/report-bucket/o/reports%2Fcustomer%2Fmonthly.csv");
  assert.equal(q.searchParams.get("alt"), "media");
  assert.equal(q.searchParams.get("generation"), meta.generation);
  assert.equal(q.searchParams.get("ifGenerationMatch"), meta.generation);
  assert.deepEqual(captures[1]?.headers, [["accept-encoding", "identity"]]);
});
test("JSON reports project only configured fields, preserve null and reject unsafe numeric precision", async () => {
  const bytes = Buffer.from('[{"region":"West","amount":null,"secret":"private"}]');
  const meta = metadata(bytes);
  assert.deepEqual(await run("reports.read", { objectName: name, format: "json" }, [meta, bytes]), {
    object: meta,
    table: { columns: options.columns, rows: [["West", null]], rowCount: 1 },
    checksumVerified: true,
  });
  const bad = Buffer.from('[{"region":"West","amount":9007199254740993}]');
  await assert.rejects(
    run("reports.read", { objectName: name, format: "json" }, [metadata(bad), bad]),
    { code: "google-cloud-storage-invalid-report" },
  );
});
test("prefix/traversal and alternate destinations fail before a request", async () => {
  for (const objectName of [
    "reports/other/private.csv",
    "reports/customer/../private.csv",
    "reports/customer/%2e%2e/private.csv",
    "reports/customer/a\\b.csv",
  ]) {
    const captures: ProviderRequest[] = [];
    await assert.rejects(run("objects.get", { objectName }, [], captures));
    assert.equal(captures.length, 0);
  }
  assert.equal(op("objects.list").input.safeParse({ bucket: "other" }).success, false);
  assert.equal(
    op("reports.read").input.safeParse({
      objectName: name,
      format: "csv",
      url: "https://signed.test",
    }).success,
    false,
  );
});
test("generation/checksum/encoding/row limits and throttles fail without replay", async () => {
  const bytes = Buffer.from("region,amount\nWest,10\n");
  await assert.rejects(
    run("reports.read", { objectName: name, format: "csv" }, [
      { ...metadata(bytes), crc32c: "AAAAAA==" },
      bytes,
    ]),
    { code: "google-cloud-storage-checksum-mismatch" },
  );
  await assert.rejects(
    run("reports.read", { objectName: name, format: "csv" }, [
      { ...metadata(bytes), contentEncoding: "gzip" },
    ]),
    { code: "google-cloud-storage-report-too-large-or-encoded" },
  );
  await assert.rejects(
    run("objects.get", { objectName: name, generation: "1" }, [metadata(bytes)]),
    { code: "google-cloud-storage-invalid-response" },
  );
  const many = Buffer.from("region,amount\n" + "West,1\n".repeat(11));
  await assert.rejects(
    run("reports.read", { objectName: name, format: "csv" }, [metadata(many), many]),
    { code: "google-cloud-storage-invalid-report" },
  );
  await assert.rejects(
    run("reports.read", { objectName: name, format: "csv" }, [
      metadata(bytes),
      Buffer.alloc(1025, 65),
    ]),
    { code: "google-cloud-storage-response-too-large" },
  );
  const invalidUtf8 = Buffer.from([255]);
  await assert.rejects(
    run("reports.read", { objectName: name, format: "csv" }, [metadata(invalidUtf8), invalidUtf8]),
    { code: "google-cloud-storage-invalid-report" },
  );
  const captures: ProviderRequest[] = [];
  await assert.rejects(
    run("objects.list", {}, [Buffer.from("ignored")], captures, [[["Retry-After", "11"]]], 429),
    { code: "google-cloud-storage-rate-limited", retryAfterSeconds: 11 },
  );
  assert.equal(captures.length, 1);
});
