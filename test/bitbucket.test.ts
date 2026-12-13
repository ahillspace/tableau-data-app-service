import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { bitbucketProvider } from "../src/extensions/bitbucket/operations.ts";

const uuid = "11111111-1111-4111-8111-111111111111";
const repo = {
  uuid,
  name: "Reporting",
  full_name: "team/reporting",
  is_private: true,
  links: { clone: [{ href: "private" }] },
  owner: { email: "private" },
};
const rows: Record<string, unknown> = {
  repositories: repo,
  pullrequests: {
    id: 1,
    title: "Fix",
    state: "OPEN",
    description: "private",
    author: { email: "private" },
  },
  pipelines: {
    uuid,
    build_number: 3,
    state: { name: "COMPLETED", result: { name: "SUCCESSFUL" } },
    variables: [{ key: "private", value: "private" }],
  },
  deployments: {
    uuid,
    environment: { uuid, name: "Production" },
    release: { name: "v1", url: "private" },
  },
  environments: { uuid, name: "Production", variables: [{ value: "private" }] },
};
async function run(
  name: string,
  body: unknown,
  input: unknown = {},
  status = 200,
  captures: string[] = [],
) {
  const op = bitbucketProvider.operations.find((o) => o.name === `bitbucket.${name}`)!;
  let requestPath = "";
  const result = await op.run({
    input: op.input.parse(input),
    options: op.options.parse({ workspace: "team", repository: "reporting" }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        assert.equal(r.host, "https://api.bitbucket.org/2.0");
        assert.equal(r.method, "GET");
        requestPath = r.path;
        captures.push(r.path);
        const response = typeof body === "function" ? body(r.path) : body;
        return { status, headers: [], body: Readable.from([JSON.stringify(response)]) };
      },
    },
  });
  return { result: result as any, requestPath };
}
test("Bitbucket all eight metadata routes keep selected fields and no credentials/content", async () => {
  for (const op of bitbucketProvider.operations) {
    const name = op.name.replace("bitbucket.", ""),
      family = name.split(".")[0]!,
      list = name.endsWith("list"),
      body = list ? { values: [rows[family]], pagelen: 25 } : rows[family];
    const { result, requestPath } = await run(name, body, op.example);
    assert.match(requestPath, /^\/repositories\/team/);
    assert.match(requestPath, /fields=/);
    assert.doesNotMatch(JSON.stringify(result), /:"private"|variables|clone|author|description/);
    assert.equal(result.nextPage, null);
  }
});
test("Bitbucket preserves opaque next link with fixed fields/filter authority", async () => {
  const first = await run("repositories.list", { values: [repo] });
  const base = new URL(`https://api.bitbucket.org/2.0${first.requestPath}`);
  base.searchParams.set("page", "2");
  const next = base.href;
  const page = await run("repositories.list", { values: [], next });
  assert.equal(page.result.nextPage, next);
  assert.equal(
    (await run("repositories.list", { values: [] }, { nextPage: next })).result.nextPage,
    null,
  );
  for (const u of [
    next.replace("api.bitbucket.org", "evil.invalid"),
    next.replace("/team?", "/other?"),
    next + "&fields=variables",
  ]) {
    await assert.rejects(run("repositories.list", { values: [] }, { nextPage: u }));
  }
});
test("Bitbucket pipeline filters are native query params and failures are explicit", async () => {
  const { requestPath } = await run(
    "pipelines.list",
    { values: [] },
    { branch: "feature/a", status: "PASSED" },
  );
  assert.match(requestPath, /target.ref_name=feature%2Fa/);
  assert.match(requestPath, /status=PASSED/);
  await assert.rejects(
    run("pullrequests.get", { id: 2, title: "Wrong", state: "OPEN" }, { pullrequestId: 1 }),
  );
  await assert.rejects(run("repositories.get", { ...repo, full_name: "other/repo" }));
  await assert.rejects(run("pipelines.list", { error: { message: "private" } }, {}, 429));
  await assert.rejects(run("repositories.list", { values: Array(26).fill(repo) }));
});
test("Bitbucket current Basic token and confidential OAuth presets resolve", () => {
  for (const preset of ["bitbucket-api-token", "bitbucket-oauth"]) {
    const t = JSON.parse(
      readFileSync(new URL(`../src/catalog/templates/${preset}.json`, import.meta.url), "utf8"),
    );
    const v = validateDefinition({ ...t.definition, id: preset }, { siteIds: new Set() });
    assert.deepEqual(v.errors, []);
    const registry = new Extensions({ providerPackages: [bitbucketProvider] });
    for (const op of bitbucketProvider.operations)
      assert.equal(
        registry.resolve(
          op.name,
          {
            contractMajor: 1,
            enabled: true,
            options: { workspace: "team", repository: "reporting" },
          },
          { ...v.definition, version: 1, generation: 1 } as ConnectionDefinition,
        ).ready,
        true,
      );
    if (preset.endsWith("oauth")) {
      assert.deepEqual(t.definition.scopes, []);
      assert.equal(t.definition.authentication.clientAuthentication.method, "client_secret_basic");
      assert.equal(
        t.definition.authentication.tokenEndpoint,
        "https://bitbucket.org/site/oauth2/access_token",
      );
    } else assert.equal(t.definition.credentialPlacement.kind, "basic");
  }
});

test("Bitbucket branch pipeline reports exclude same-named tags and retain continuation filters", async () => {
  for (const branch of ["v1.0", "feature/a"]) {
    const branchRun = { uuid, target: { ref_type: "branch", ref_name: branch } };
    const tagRun = { uuid: "tag-run", target: { ref_type: "tag", ref_name: branch } };
    const provider = (path: string) => {
      const query = new URL(`https://api.bitbucket.org/2.0${path}`).searchParams;
      return {
        values: [branchRun, tagRun].filter(
          (row) =>
            (!query.has("target.ref_name") ||
              row.target.ref_name === query.get("target.ref_name")) &&
            (!query.has("target.ref_type") ||
              row.target.ref_type.toUpperCase() === query.get("target.ref_type")),
        ),
      };
    };
    const input = { branch, status: "PASSED" };
    const first = await run("pipelines.list", provider, input);
    assert.deepEqual(first.result.result.values, [branchRun]);
    const base = new URL(`https://api.bitbucket.org/2.0${first.requestPath}`);
    assert.equal(base.searchParams.get("target.ref_type"), "BRANCH");
    assert.equal(base.searchParams.get("target.ref_name"), branch);
    assert.equal(base.searchParams.get("status"), "PASSED");
    base.searchParams.set("page", "2");
    const nextPage = base.href;
    assert.equal(
      (await run("pipelines.list", { values: [branchRun], next: nextPage }, input)).result.nextPage,
      nextPage,
    );
    assert.deepEqual(
      (await run("pipelines.list", provider, { ...input, nextPage })).result.result.values,
      [branchRun],
    );
    for (const key of ["target.ref_type", "target.ref_name", "status"]) {
      for (const value of [null, "changed"]) {
        const changed = new URL(nextPage);
        if (value === null) changed.searchParams.delete(key);
        else changed.searchParams.set(key, value);
        const captures: string[] = [];
        await assert.rejects(
          run("pipelines.list", provider, { ...input, nextPage: changed.href }, 200, captures),
          { code: "bitbucket-invalid-continuation" },
        );
        assert.deepEqual(captures, []);
        await assert.rejects(run("pipelines.list", { values: [], next: changed.href }, input), {
          code: "bitbucket-invalid-continuation",
        });
      }
    }
    const unfiltered = await run("pipelines.list", provider);
    assert.deepEqual(unfiltered.result.result.values, [branchRun, tagRun]);
    const query = new URL(`https://api.bitbucket.org/2.0${unfiltered.requestPath}`).searchParams;
    assert.equal(query.has("target.ref_name"), false);
    assert.equal(query.has("target.ref_type"), false);
  }
});
