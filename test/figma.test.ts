import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { figmaProvider } from "../src/extensions/figma/operations.ts";
import type { Outbound, OutboundRequest } from "../src/platform/outbound.ts";

const options = { teamId: "team1", folderId: "folder1", fileKey: "file1", nodeIds: ["1:2"] };
const component = {
  key: "C",
  file_key: "file1",
  node_id: "1:2",
  name: "Button",
  created_at: "2026-01-01",
  updated_at: "2026-01-02",
  description: "private",
  thumbnail_url: "private",
  user: { email: "private" },
};
const fixtures: Record<string, unknown> = {
  "teams.folders": { name: "Team", folders: [{ id: "F", name: "Design", parent_folder_id: null }] },
  "folders.subfolders": { folders: [{ id: "F2", name: "Nested", parent_folder_id: "folder1" }] },
  "folders.files": {
    name: "Design",
    files: [{ key: "file1", name: "File", last_modified: "2026-01-01", thumbnail_url: "private" }],
  },
  "files.metadata": {
    file: {
      name: "File",
      last_touched_at: "2026-01-01",
      editorType: "figma",
      creator: { email: "private" },
    },
  },
  "files.versions": {
    versions: [
      {
        id: "12345678901234567890",
        created_at: "2026-01-01",
        label: null,
        description: "private",
        user: { email: "private" },
      },
    ],
    pagination: {},
  },
  "teams.components": {
    status: 200,
    error: false,
    meta: { components: [component], cursor: { after: 123 } },
  },
  "files.components": { status: 200, error: false, meta: { components: [component] } },
  "files.nodes": {
    name: "File",
    lastModified: "2026-01-01",
    version: "123",
    nodes: {
      "1:2": {
        document: {
          id: "1:2",
          name: "Frame",
          type: "FRAME",
          characters: "private",
          children: [{ id: "3:4", name: "Text", type: "TEXT", characters: "private" }],
        },
        styles: { private: true },
      },
    },
  },
};
async function run(name: string, body: unknown, input: unknown = {}, status = 200) {
  const op = figmaProvider.operations.find((o) => o.name === `figma.${name}`)!;
  let path = "";
  const result = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        assert.equal(r.host, "https://api.figma.com");
        assert.equal(r.method, "GET");
        path = r.path;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  assert.equal(op.output.safeParse(result).success, true);
  return { result: result as any, path };
}
test("Figma eight typed reporting routes project metadata without content or URLs", async () => {
  for (const [name, body] of Object.entries(fixtures)) {
    const { result, path } = await run(name, body);
    assert.match(path, /^\/v[12]\//);
    assert.doesNotMatch(JSON.stringify(result), /private|thumbnail|characters|styles/);
  }
  const n = (await run("files.nodes", fixtures["files.nodes"])).result.result.nodes["1:2"].rows;
  assert.equal(n[1].parentId, "1:2");
  assert.equal(n[1].depth, 1);
});
test("Figma lossless version cursors and component cursor are distinct native shapes", async () => {
  const body = structuredClone(fixtures["files.versions"]) as any;
  body.pagination.next_page =
    "https://api.figma.com/v1/files/file1/versions?before=12345678901234567890&page_size=25";
  const { result } = await run("files.versions", body);
  assert.equal(result.nextBefore, "12345678901234567890");
  assert.deepEqual(result.result.pagination, {});
  assert.equal(
    (await run("teams.components", fixtures["teams.components"])).result.nextAfter,
    "123",
  );
});
test("Figma rejects unsafe pagination, node fanout/depth and malformed success envelopes", async () => {
  const body = structuredClone(fixtures["files.versions"]) as any;
  body.pagination.next_page = "https://evil.invalid/v1/files/file1/versions?before=1";
  await assert.rejects(run("files.versions", body));
  await assert.rejects(run("files.nodes", fixtures["files.nodes"], { maxNodes: 1 }));
  const deep = structuredClone(fixtures["files.nodes"]) as any;
  deep.nodes["1:2"].document.children[0].children = [
    { id: "5:6", name: "Too deep", type: "FRAME" },
  ];
  await assert.rejects(run("files.nodes", deep));
  await assert.rejects(
    run("files.components", { status: 200, error: true, meta: { components: [] } }),
  );
  await assert.rejects(run("files.metadata", { err: "private" }, {}, 429));
});
test("Figma PAT and OAuth presets validate actual registration and distinct header placement", () => {
  for (const preset of ["figma-pat", "figma-oauth"]) {
    const t = JSON.parse(
      readFileSync(new URL(`../src/catalog/templates/${preset}.json`, import.meta.url), "utf8"),
    );
    const v = validateDefinition({ ...t.definition, id: preset }, { siteIds: new Set() });
    assert.deepEqual(v.errors, []);
    const registry = new Extensions({ providerPackages: [figmaProvider] });
    for (const op of figmaProvider.operations)
      assert.equal(
        registry.resolve(op.name, { contractMajor: 1, enabled: true, options }, {
          ...v.definition,
          version: 1,
          generation: 1,
        } as ConnectionDefinition).ready,
        true,
      );
    if (preset.endsWith("pat"))
      assert.deepEqual(t.definition.credentialPlacement, { kind: "header", name: "X-Figma-Token" });
    else {
      assert.equal(
        t.definition.authentication.refreshEndpoint,
        "https://api.figma.com/v1/oauth/refresh",
      );
      assert.equal(t.definition.authentication.clientAuthentication.method, "client_secret_basic");
      assert.equal(t.definition.scopes.includes("folders:read"), false);
    }
  }
});

test("Figma OAuth synthetic code and refresh use distinct documented Basic/form endpoints", async () => {
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/figma-oauth.json", import.meta.url), "utf8"),
  );
  const checked = validateDefinition(
    { ...t.definition, id: "figma-oauth" },
    { siteIds: new Set() },
  );
  const d = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
  assert.equal(d.authentication.method, "authorization_code");
  if (d.authentication.method !== "authorization_code") return;
  for (const refresh of [false, true]) {
    let calls = 0;
    const outbound = {
      async request(url: URL, r: OutboundRequest) {
        calls++;
        assert.equal(url.href, `https://api.figma.com/v1/oauth/${refresh ? "refresh" : "token"}`);
        const body = new URLSearchParams(String(r.body));
        assert.equal(body.has("client_secret"), false);
        assert.equal(
          r.headers.find(([k]) => k === "authorization")?.[1],
          `Basic ${Buffer.from("YOUR_CLIENT_ID:synthetic-secret").toString("base64")}`,
        );
        if (refresh) assert.equal(body.get("refresh_token"), "synthetic-refresh");
        return {
          status: 200,
          headers: [],
          body: Readable.from([
            JSON.stringify({
              access_token: "synthetic-access",
              expires_in: 3600,
              ...(refresh ? {} : { refresh_token: "synthetic-refresh" }),
            }),
          ]),
        };
      },
    } as unknown as Outbound;
    const result = await tokenRequest(
      outbound,
      d,
      { clientSecret: "synthetic-secret" },
      refresh
        ? { grant_type: "refresh_token", refresh_token: "synthetic-refresh" }
        : {
            grant_type: "authorization_code",
            code: "synthetic-code",
            redirect_uri: "https://service.example.invalid/v1/oauth/callback",
          },
      refresh,
      new Date(),
      AbortSignal.timeout(1000),
    );
    assert.equal(readTokens(d.authentication.response, result, new Date()).kind, "ok");
    assert.equal(calls, 1);
  }
});
