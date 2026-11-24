import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/dropbox.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { readTokens } from "../src/connections/protocol.ts";
import { dropboxProvider } from "../src/extensions/dropbox/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const file = {
  ".tag": "file",
  id: "id:stable",
  name: "Report.csv",
  path_lower: "/report.csv",
  client_modified: "2026-01-01T00:00:00Z",
  server_modified: "2026-01-02T00:00:00Z",
  rev: "abcdef12345",
  size: 10,
};
const operation = (name: string) => {
  const op = dropboxProvider.operations.find((o) => o.name === `dropbox.${name}`);
  assert.ok(op);
  return op;
};
async function run(
  name: string,
  input: unknown,
  body: unknown,
  inspect?: (r: ProviderRequest) => void,
  status = 200,
  headers: [string, string][] = [],
) {
  const op = operation(name);
  let calls = 0;
  const result = await op.run({
    input: op.input.parse(input),
    options: { namespaceId: "123" },
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        calls++;
        inspect?.(request);
        return { status, headers, body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  assert.equal(calls, 1);
  return result;
}
test("Dropbox OAuth template scopes offline access and accepts refresh responses without replacement refresh token", () => {
  const catalog = loadCatalog([template]);
  assert.doesNotThrow(() => new Extensions({ providerPackages: [dropboxProvider] }));
  assert.equal(dropboxProvider.operations.length, 7);
  assert.deepEqual(template.definition.scopes, ["files.metadata.read"]);
  const auth = catalog[0]?.definition.authentication;
  assert.equal(auth?.method, "authorization_code");
  if (auth?.method !== "authorization_code") throw new Error("Expected OAuth");
  assert.deepEqual(auth.authorizeParameters, { token_access_type: "offline" });
  assert.equal(
    readTokens(
      auth.response,
      { status: 200, body: { access_token: "synthetic", expires_in: 14400 } },
      new Date(),
    ).kind,
    "error",
  );
  const refreshed = readTokens(
    auth.refreshResponse ?? auth.response,
    { status: 200, body: { access_token: "synthetic", expires_in: 14400 } },
    new Date("2026-01-01T00:00:00Z"),
  );
  assert.equal(refreshed.kind, "ok");
  if (refreshed.kind === "ok")
    assert.equal(refreshed.credential.expiresAt, "2026-01-01T04:00:00.000Z");
  for (const op of dropboxProvider.operations) assert.ok(op.input.safeParse(op.example).success);
});
test("Dropbox metadata RPC origin/path and operator namespace are fixed and sensitive links are projected away", async () => {
  const result = await run(
    "metadata.get",
    { path: "id:stable", include_deleted: true },
    {
      ...file,
      preview_url: "secret",
      sharing_info: { read_only: true, modified_by: "address" },
      export_info: { export_as: "pdf" },
    },
    (r) => {
      assert.equal(r.host, "https://api.dropboxapi.com/2");
      assert.equal(r.path, "/files/get_metadata");
      assert.equal(r.method, "POST");
      assert.equal(
        r.headers?.find(([k]) => k === "Dropbox-API-Path-Root")?.[1],
        '{".tag":"namespace_id","namespace_id":"123"}',
      );
      assert.deepEqual(JSON.parse(String(r.body)), { path: "id:stable", include_deleted: true });
    },
  );
  assert.equal((result as any).data.id, "id:stable");
  assert.ok(!JSON.stringify(result).includes("secret"));
  assert.deepEqual((result as any).data.sharing_info, { read_only: true });
});
test("Dropbox ordered changes retain deletion tombstones without invented stable IDs and empty nonterminal pages", async () => {
  const result = await run(
    "folders.continue",
    { cursor: "opaque+/=" },
    {
      entries: [
        file,
        { ".tag": "deleted", name: "gone", path_lower: "/gone", is_restorable: true },
      ],
      cursor: "next",
      has_more: false,
    },
    (r) => assert.deepEqual(JSON.parse(String(r.body)), { cursor: "opaque+/=" }),
  );
  assert.equal((result as any).data.entries[1].id, undefined);
  assert.equal((result as any).data.entries[1][".tag"], "deleted");
  assert.equal((result as any).data.cursor, "next");
  assert.deepEqual(
    await run("folders.list", { path: "" }, { entries: [], cursor: "more", has_more: true }),
    { data: { entries: [], cursor: "more", has_more: true } },
  );
});
test("Dropbox search v2 retains wrapped metadata and explicit continuation", async () => {
  const result = await run(
    "search.query",
    { query: 'report"', options: { filename_only: true } },
    {
      matches: [
        { metadata: { ".tag": "metadata", metadata: file }, match_type: { ".tag": "filename" } },
      ],
      has_more: true,
      cursor: "search-next",
    },
    (r) => {
      assert.equal(r.path, "/files/search_v2");
      assert.equal(JSON.parse(String(r.body)).options.max_results, 100);
    },
  );
  assert.equal((result as any).data.matches[0].metadata.metadata.rev, file.rev);
  await run("search.continue", { cursor: "search-next" }, { matches: [], has_more: false }, (r) =>
    assert.equal(r.path, "/files/search/continue_v2"),
  );
});
test("Dropbox revisions use concrete file metadata without requiring a union tag", async () => {
  const { [".tag"]: _tag, ...concrete } = file;
  const result = await run(
    "files.revisions",
    { path: "/Report.csv", before_rev: "abcdef12345", include_restorable_info: true },
    { is_deleted: true, entries: [{ ...concrete, is_restorable: true }], has_more: false },
  );
  assert.equal((result as any).data.is_deleted, true);
  assert.equal(
    operation("files.revisions").input.safeParse({
      path: "id:stable",
      mode: "id",
      before_rev: "abcdef12345",
    }).success,
    false,
  );
  assert.equal(
    operation("folders.list").input.safeParse({ path: "", shared_link: { url: "secret" } }).success,
    false,
  );
  assert.equal(operation("metadata.get").input.safeParse({ path: "/" }).success, false);
});
test("Dropbox cursor invalidation, expiry, permission and rate failures remain distinct without replay", async () => {
  await assert.rejects(
    run(
      "folders.continue",
      { cursor: "old" },
      { error: { ".tag": "reset" }, error_summary: "secret" },
      undefined,
      409,
    ),
    { code: "dropbox-cursor-reset", upstreamStatus: 409 },
  );
  await assert.rejects(
    run(
      "metadata.get",
      { path: "/missing" },
      { error: { ".tag": "path", path: { ".tag": "not_found" } } },
      undefined,
      409,
    ),
    { code: "dropbox-route-error" },
  );
  await assert.rejects(
    run(
      "metadata.get",
      { path: "/file" },
      { error: { ".tag": "expired_access_token" } },
      undefined,
      401,
    ),
    { code: "dropbox-authentication-required" },
  );
  await assert.rejects(run("folders.list", { path: "" }, {}, undefined, 422), {
    code: "dropbox-path-root-error",
  });
  await assert.rejects(
    run("folders.list", { path: "" }, {}, undefined, 429, [["Retry-After", "9"]]),
    { code: "dropbox-rate-limited", retryAfterSeconds: 9 },
  );
  await assert.rejects(run("folders.list", { path: "" }, { entries: [], cursor: "next" }), {
    code: "dropbox-invalid-response",
  });
});
