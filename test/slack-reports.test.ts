import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { Extensions } from "../src/connections/extensions.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { slackCoverage, slackProvider } from "../src/extensions/slack/operations.ts";

const op = (name: string) => slackProvider.operations.find((o) => o.name === name)!;
const remoteOptions = {
  allowedOrigins: ["https://reports.example.com"],
  externalIdPrefix: "report:",
};
const report = {
  external_id: "report:monthly",
  external_url: "https://reports.example.com/monthly?view=summary",
  title: "Monthly report",
};
const handle = {
  list_id: "F1234567",
  job_id: "Le123",
  format: "json",
  include_archived: true,
  include_threads: true,
  include_attachments: true,
};
async function run(
  name: string,
  input: unknown,
  body: unknown,
  captures: ProviderRequest[] = [],
  options: unknown = {},
  status = 200,
  headers: readonly (readonly [string, string])[] = [],
) {
  const operation = op(name);
  return operation.run({
    input: operation.input.parse(input),
    options: operation.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        captures.push(r);
        return {
          status,
          headers: headers.map(([k, v]): [string, string] => [k, v]),
          body: Readable.from([JSON.stringify(body)]),
        };
      },
    },
  });
}
function png(width = 800, height = 400) {
  const chunk = (type: string, data: Buffer) => {
    const name = Buffer.from(type);
    let crc = 0xffffffff;
    for (const byte of Buffer.concat([name, data])) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    const header = Buffer.alloc(4),
      tail = Buffer.alloc(4);
    header.writeUInt32BE(data.length);
    tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([header, name, data, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.alloc((width * 3 + 1) * height))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
test("four Slack methods have custom coverage and installed typed contracts", () => {
  new Extensions({ providerPackages: [slackProvider] });
  for (const method of [
    "slackLists.download.start",
    "slackLists.download.get",
    "files.remote.add",
    "files.remote.update",
  ]) {
    const coverage = slackCoverage.find((m) => m.name === method)!;
    assert.equal(coverage.supported, true);
    assert.ok(coverage.reason !== "single-request-json-response");
    const operation = op(coverage.operation!);
    operation.input.parse(operation.example);
    assert.deepEqual(operation.requirements?.apiHosts, ["https://slack.com/api"]);
  }
  assert.equal(
    op("slack.slack-lists.download.start").input.safeParse({
      list_id: "F123",
      format: "csv",
      include_threads: true,
    }).success,
    false,
  );
});
test("List start returns all matching flags in a confirmed handle and sends exact Slack JSON", async () => {
  const captures: ProviderRequest[] = [];
  const { job_id: _, ...input } = handle;
  assert.deepEqual(
    await run(
      "slack.slack-lists.download.start",
      input,
      { ok: true, job_id: handle.job_id, access_token: "secret" },
      captures,
    ),
    { handle },
  );
  assert.equal(captures.length, 1);
  assert.equal(captures[0]?.host, "https://slack.com/api");
  assert.equal(captures[0]?.path, "/slackLists.download.start");
  assert.equal(captures[0]?.method, "POST");
  assert.deepEqual(captures[0]?.headers, [["content-type", "application/json"]]);
  assert.deepEqual(JSON.parse(String(captures[0]?.body)), input);
  assert.deepEqual(
    await run(
      "slack.slack-lists.download.start",
      { list_id: "F1234567" },
      { ok: true, job_id: "LeCsv" },
    ),
    {
      handle: {
        list_id: "F1234567",
        job_id: "LeCsv",
        format: "csv",
        include_archived: false,
        include_threads: false,
        include_attachments: false,
      },
    },
  );
});
test("List get echoes immutable-shape handle and exposes native status without following sample download URL", async () => {
  const captures: ProviderRequest[] = [];
  const url = "https://files.com/files-pri/123-F123/csv/list?origin_team=T123";
  assert.deepEqual(
    await run(
      "slack.slack-lists.download.get",
      { handle },
      { ok: true, status: "COMPLETED", download_url: url, token: "private" },
      captures,
    ),
    { handle, status: "COMPLETED", ready: true, download_url: url },
  );
  assert.equal(captures.length, 1);
  assert.equal(captures[0]?.host, "https://slack.com/api");
  assert.equal(captures[0]?.path, "/slackLists.download.get");
  assert.deepEqual(JSON.parse(String(captures[0]?.body)), handle);
  assert.deepEqual(
    await run("slack.slack-lists.download.get", { handle }, { ok: true, status: "IN_PROGRESS" }),
    { handle, status: "IN_PROGRESS", ready: false },
  );
  assert.equal(
    op("slack.slack-lists.download.get").input.safeParse({ handle, format: "csv" }).success,
    false,
  );
});
test("List pending/errors preserve confirmed jobs, safe Retry-After and unknown mutation outcome without replay", async () => {
  for (const [body, status, headers, code] of [
    [{ ok: true, status: "COMPLETED" }, 200, [], "slack-report-unconfirmed"],
    [{ ok: false, error: "missing_scope", token: "private" }, 200, [], "slack-api-error"],
    ["ignored", 429, [["Retry-After", "12"]], "slack-rate-limited"],
  ] as const) {
    const captures: ProviderRequest[] = [];
    await assert.rejects(
      run("slack.slack-lists.download.get", { handle }, body, captures, {}, status, headers),
      (e) => {
        assert.equal((e as any).code, code);
        assert.deepEqual((e as any).confirmedResource, {
          kind: "slack-list-export",
          id: handle.job_id,
        });
        if (status === 429) assert.equal((e as any).retryAfterSeconds, 12);
        assert.equal(String(e).includes("private"), false);
        return true;
      },
    );
    assert.equal(captures.length, 1);
  }
  await assert.rejects(
    run(
      "slack.slack-lists.download.start",
      { list_id: "F123" },
      { ok: false, error: "internal_error", job_id: "LeConfirmed" },
    ),
    {
      code: "slack-api-error",
      confirmedResource: { kind: "slack-list-export", id: "LeConfirmed" },
    },
  );
});
test("remote add/update post form values to Slack only, restricting origins and projecting confirmed file identity", async () => {
  for (const method of ["add", "update"]) {
    const captures: ProviderRequest[] = [];
    assert.deepEqual(
      await run(
        `slack.files.remote.${method}`,
        report,
        {
          ok: true,
          file: {
            id: "F123",
            external_id: report.external_id,
            title: report.title,
            is_external: true,
            url_private: report.external_url,
            external_url: report.external_url,
            token: "secret",
            shares: { private: "x" },
          },
        },
        captures,
        remoteOptions,
      ),
      {
        ok: true,
        file: {
          id: "F123",
          external_id: report.external_id,
          title: report.title,
          is_external: true,
        },
      },
    );
    assert.equal(captures.length, 1);
    assert.equal(captures[0]?.host, "https://slack.com/api");
    assert.equal(captures[0]?.path, `/files.remote.${method}`);
    assert.deepEqual(captures[0]?.headers, [["content-type", "application/x-www-form-urlencoded"]]);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(String(captures[0]?.body))), report);
  }
});
test("remote search and actual PNG preview use bounded multipart file fields without an external fetch", async () => {
  const image = png();
  const captures: ProviderRequest[] = [];
  assert.deepEqual(
    await run(
      "slack.files.remote.add",
      {
        ...report,
        search_text: "Revenue\nNorth America",
        preview_image: { encoding: "base64", data: image.toString("base64") },
      },
      { ok: true, file: { id: "F123", external_id: report.external_id, has_rich_preview: false } },
      captures,
      remoteOptions,
    ),
    { ok: true, file: { id: "F123", external_id: report.external_id, has_rich_preview: false } },
  );
  assert.equal(captures.length, 1);
  assert.ok(Buffer.isBuffer(captures[0]?.body));
  assert.match(captures[0]!.headers![0]![1], /^multipart\/form-data; boundary=tdas-/);
  const body = captures[0]!.body as Buffer;
  assert.ok(body.includes(image));
  assert.ok(body.includes(Buffer.from('name="indexable_file_contents"; filename="search.txt"')));
  assert.ok(body.includes(Buffer.from('name="preview_image"; filename="preview.png"')));
  assert.ok(body.includes(Buffer.from("Content-Type: image/png")));
  assert.ok(body.includes(Buffer.from(report.external_url)));
});
test("remote boundaries, unsupported preview and UTF8 byte limits reject before mutation", async () => {
  for (const input of [
    { ...report, external_url: "https://evil.test/report" },
    { ...report, external_id: "other:report" },
    { ...report, search_text: "界".repeat(30000) },
    { ...report, preview_image: { encoding: "base64", data: png(799, 400).toString("base64") } },
  ]) {
    const captures: ProviderRequest[] = [];
    await assert.rejects(run("slack.files.remote.add", input, {}, captures, remoteOptions));
    assert.equal(captures.length, 0);
  }
  for (const extra of [
    { token: "secret" },
    { headers: {} },
    { host: "https://evil.test" },
    { file: "FOTHER" },
  ])
    assert.equal(
      op("slack.files.remote.update").input.safeParse({ ...report, ...extra }).success,
      false,
    );
});
test("remote partial confirmation and rate/permission failures preserve safe errors with no replay", async () => {
  await assert.rejects(
    run(
      "slack.files.remote.add",
      report,
      { ok: true, file: { id: "FCONFIRMED" } },
      [],
      remoteOptions,
    ),
    {
      code: "slack-report-unconfirmed",
      confirmedResource: { kind: "slack-file", id: "FCONFIRMED" },
    },
  );
  for (const [status, body, headers, code] of [
    [429, "ignored", [["Retry-After", "21"]], "slack-rate-limited"],
    [200, { ok: false, error: "missing_scope", secret: "private" }, [], "slack-api-error"],
    [403, "ignored", [], "slack-http-error"],
  ] as const) {
    const captures: ProviderRequest[] = [];
    await assert.rejects(
      run("slack.files.remote.update", report, body, captures, remoteOptions, status, headers),
      { code },
    );
    assert.equal(captures.length, 1);
  }
});
