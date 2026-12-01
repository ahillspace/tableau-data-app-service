import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/azure-blob-storage.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import {
  azureBlobApiVersion,
  azureBlobStorageProvider,
} from "../src/extensions/azure-blob-storage/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = {
  account: "reportaccount",
  container: "reports",
  prefix: "reports/customer/",
  columns: ["region", "amount"],
  maxRows: 10,
  maxBytes: 1024,
};
const name = "reports/customer/monthly.csv",
  versionId = "2026-11-01T12:00:00.1234567Z",
  etag = '"0x123ABC"';
const op = (name: string) =>
  azureBlobStorageProvider.operations.find((o) => o.name === `azure-blob-storage.${name}`)!;
type Response = { body?: string | Buffer; status?: number; headers?: [string, string][] };
async function run(
  name: string,
  input: unknown,
  responses: Response[],
  captures: ProviderRequest[] = [],
) {
  const operation = op(name);
  return operation.run({
    input: operation.input.parse(input),
    options: operation.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        captures.push(r);
        const next = responses.shift();
        assert.ok(next);
        return {
          status: next.status ?? 200,
          headers: next.headers ?? [],
          body: Readable.from([next.body ?? Buffer.alloc(0)]),
        };
      },
    },
  });
}
const list = (blobs = "", marker = "", prefix = options.prefix) =>
  `<?xml version="1.0" encoding="utf-8"?><EnumerationResults ServiceEndpoint="https://reportaccount.blob.core.windows.net/" ContainerName="reports"><Prefix>${prefix}</Prefix><Blobs>${blobs}</Blobs><NextMarker>${marker}</NextMarker></EnumerationResults>`;
const entry = (objectName = name) =>
  `<Blob><Name>${objectName}</Name><VersionId>${versionId}</VersionId><IsCurrentVersion>true</IsCurrentVersion><Properties><Content-Length>12</Content-Length><Etag>0x123ABC</Etag><Content-Type>text/csv</Content-Type><Content-Encoding/><BlobType>BlockBlob</BlobType><CopySource>https://private.test/object?sig=secret</CopySource></Properties><Metadata><secret>private</secret></Metadata></Blob>`;
const props = (bytes: Buffer, extra: [string, string][] = []): [string, string][] => [
  ["content-length", String(bytes.length)],
  ["etag", etag],
  ["content-type", "text/csv"],
  ["content-md5", createHash("md5").update(bytes).digest("base64")],
  ["x-ms-version-id", versionId],
  ["x-ms-blob-type", "BlockBlob"],
  ...extra,
];
test("Azure Entra template scope, fixed container and three typed schemas discover", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [azureBlobStorageProvider] });
  assert.deepEqual(template.definition.scopes, ["https://storage.azure.com/.default"]);
  assert.equal(template.definition.authentication.method, "client_credentials");
  assert.equal(azureBlobApiVersion, "2026-04-06");
  for (const o of azureBlobStorageProvider.operations) o.input.parse(o.example);
  assert.equal(azureBlobStorageProvider.operations.length, 3);
});
test("XML list sends exact prefix/version/marker and strips metadata and copy-source SAS", async () => {
  const captures: ProviderRequest[] = [];
  assert.deepEqual(
    await run(
      "objects.list",
      { versions: true, marker: "opaque+previous" },
      [{ body: list(entry(), "opaque&amp;next") }],
      captures,
    ),
    {
      blobs: [
        {
          name,
          size: "12",
          etag,
          contentType: "text/csv",
          blobType: "BlockBlob",
          versionId,
          isCurrentVersion: true,
        },
      ],
      nextMarker: "opaque&next",
    },
  );
  assert.equal(captures[0]?.host, "https://reportaccount.blob.core.windows.net/reports");
  assert.equal(captures[0]?.method, "GET");
  const q = new URL(captures[0]!.path, "https://reportaccount.blob.core.windows.net/reports")
    .searchParams;
  assert.equal(q.get("restype"), "container");
  assert.equal(q.get("comp"), "list");
  assert.equal(q.get("prefix"), options.prefix);
  assert.equal(q.get("include"), "versions");
  assert.equal(q.get("marker"), "opaque+previous");
  assert.deepEqual(captures[0]?.headers, [
    ["x-ms-version", azureBlobApiVersion],
    ["accept", "application/xml"],
    ["accept-encoding", "identity"],
  ]);
});
test("empty XML pages retain markers and predefined entities decode safely", async () => {
  assert.deepEqual(await run("objects.list", {}, [{ body: list() }]), {
    blobs: [],
    nextMarker: null,
  });
  assert.deepEqual(
    await run("objects.list", {}, [
      { body: list().replace("https://reportaccount", "http://reportaccount") },
    ]),
    { blobs: [], nextMarker: null },
  );
  assert.deepEqual(await run("objects.list", {}, [{ body: list("", "next") }]), {
    blobs: [],
    nextMarker: "next",
  });
  const result = await run("objects.list", {}, [
    { body: list(entry("reports/customer/a&amp;b.csv")) },
  ]);
  assert.equal((result as any).blobs[0].name, "reports/customer/a&b.csv");
  for (const xml of [
    "<EnumerationResults>",
    list().replace("<Blobs></Blobs>", ""),
    '<!DOCTYPE EnumerationResults [<!ENTITY private SYSTEM "file:///etc/passwd">]>' +
      list(entry("&private;")),
    list(entry("&unknown;")),
    list(entry(name)).replace("0x123ABC", "invalid tag"),
    list(entry("reports/other/private.csv")),
    list().replace('ContainerName="reports"', 'ContainerName="other"'),
  ])
    await assert.rejects(run("objects.list", {}, [{ body: xml }]), {
      code: "azure-blob-storage-invalid-response",
    });
});
test("HEAD metadata reads native properties/version without exposing arbitrary response headers", async () => {
  const bytes = Buffer.from("region,amount\nWest,10\n");
  const headers = props(bytes, [
    ["x-ms-copy-source", "https://signed.test/?sig=secret"],
    ["x-ms-meta-token", "private"],
  ]);
  const captures: ProviderRequest[] = [];
  assert.deepEqual(
    await run("objects.get", { objectName: name, versionId }, [{ headers }], captures),
    {
      name,
      size: String(bytes.length),
      etag,
      contentType: "text/csv",
      contentMd5: createHash("md5").update(bytes).digest("base64"),
      versionId,
      blobType: "BlockBlob",
    },
  );
  assert.equal(captures[0]?.method, "HEAD");
  assert.equal(
    new URL(captures[0]!.path, "https://reportaccount.blob.core.windows.net").searchParams.get(
      "versionid",
    ),
    versionId,
  );
});
test("CSV and JSON reads pin version/ETag and verify stored MD5, preserving selected fields", async () => {
  for (const [format, text, rows] of [
    ["csv", "region,amount,secret\nWest,0001,private\n", [["West", "0001"]]],
    ["json", '[{"region":"West","amount":null,"secret":"private"}]', [["West", null]]],
  ] as const) {
    const bytes = Buffer.from(text);
    const headers = props(bytes);
    const captures: ProviderRequest[] = [];
    const result = await run(
      "reports.read",
      { objectName: name, format },
      [{ headers }, { body: bytes, headers }],
      captures,
    );
    assert.deepEqual((result as any).table, { columns: options.columns, rows, rowCount: 1 });
    assert.equal((result as any).checksumVerified, true);
    assert.equal(captures.length, 2);
    assert.deepEqual(captures[1]?.headers, [
      ["x-ms-version", azureBlobApiVersion],
      ["if-match", etag],
      ["accept-encoding", "identity"],
    ]);
    assert.equal(
      new URL(captures[1]!.path, "https://reportaccount.blob.core.windows.net").searchParams.get(
        "versionid",
      ),
      versionId,
    );
  }
});
test("report identity, checksums, response bounds and hostile headers fail without partial data", async () => {
  const bytes = Buffer.from("region,amount\nWest,10\n");
  await assert.rejects(run("objects.list", {}, [{ body: Buffer.alloc(2 * 1024 * 1024 + 1, 32) }]), {
    code: "azure-blob-storage-response-too-large",
  });
  await assert.rejects(
    run("reports.read", { objectName: name, format: "csv" }, [
      { headers: props(bytes) },
      { body: bytes, headers: props(bytes).map(([k, v]) => [k, k === "etag" ? '"other"' : v]) },
    ]),
    { code: "azure-blob-storage-invalid-response" },
  );
  await assert.rejects(
    run("reports.read", { objectName: name, format: "csv" }, [
      {
        headers: props(bytes).map(([k, v]) => [
          k,
          k === "content-md5" ? "AAAAAAAAAAAAAAAAAAAAAA==" : v,
        ]),
      },
      { body: bytes, headers: props(bytes) },
    ]),
    { code: "azure-blob-storage-checksum-mismatch" },
  );
  await assert.rejects(
    run("objects.get", { objectName: name }, [
      { headers: props(bytes, [["etag", '"duplicate"']]) },
    ]),
    { code: "azure-blob-storage-invalid-response" },
  );
  await assert.rejects(
    run("objects.get", { objectName: name }, [
      {
        headers: props(bytes).map(([k, v]) => [k, k === "etag" ? '"x"\r\nAuthorization: evil' : v]),
      },
    ]),
    { code: "azure-blob-storage-invalid-response" },
  );
  await assert.rejects(
    run("reports.read", { objectName: name, format: "csv" }, [
      { headers: props(bytes, [["content-encoding", "gzip"]]) },
    ]),
    { code: "azure-blob-storage-report-too-large-or-encoded" },
  );
});
test("prefix/path input and SAS overrides reject before transport; marker repeats/429/412 remain explicit", async () => {
  for (const objectName of [
    "reports/other/a.csv",
    "reports/customer/../a.csv",
    "reports/customer/%2Fsecret.csv",
    "reports/customer/a\\b.csv",
  ]) {
    const captures: ProviderRequest[] = [];
    await assert.rejects(run("objects.get", { objectName }, [], captures));
    assert.equal(captures.length, 0);
  }
  assert.equal(
    op("reports.read").input.safeParse({ objectName: name, format: "csv", sas: "secret" }).success,
    false,
  );
  await assert.rejects(run("objects.list", { marker: "same" }, [{ body: list("", "same") }]), {
    code: "azure-blob-storage-invalid-response",
  });
  const bytes = Buffer.from("region,amount\nWest,10\n");
  const captures: ProviderRequest[] = [];
  await assert.rejects(
    run(
      "reports.read",
      { objectName: name, format: "csv" },
      [
        { headers: props(bytes) },
        { status: 429, body: "ignored", headers: [["Retry-After", "13"]] },
      ],
      captures,
    ),
    { code: "azure-blob-storage-rate-limited", retryAfterSeconds: 13 },
  );
  assert.equal(captures.length, 2);
  await assert.rejects(
    run("reports.read", { objectName: name, format: "csv" }, [
      { headers: props(bytes) },
      { status: 412, body: "ignored" },
    ]),
    { code: "azure-blob-storage-http-error", upstreamStatus: 412 },
  );
});
