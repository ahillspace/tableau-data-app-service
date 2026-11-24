import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { validateDefinition } from "../src/connections/validation.ts";
import { workatoProvider, workatoRegions } from "../src/extensions/workato/operations.ts";

async function run(
  name: string,
  body: unknown,
  input: unknown = {},
  region: keyof typeof workatoRegions = "us",
  status = 200,
) {
  const op = workatoProvider.operations.find((o) => o.name === `workato.${name}`)!;
  let path = "";
  const result = await op.run({
    input: op.input.parse(input),
    options: op.options.parse({ region, folderId: 2, recipeIds: [1] }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        assert.equal(r.host, `https://${workatoRegions[region]}/api/recipes`);
        assert.equal(r.method, "GET");
        path = r.path;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return { result: result as any, path };
}
test("Workato catalog excludes code upstream and projects configuration/identities out", async () => {
  const { result, path } = await run(
    "recipes.list",
    {
      items: [
        {
          id: 1,
          name: "Sync",
          folder_id: 2,
          running: true,
          code: "private",
          config: [{ token: "private" }],
          parameters: { password: "private" },
          webhook_url: "private",
        },
      ],
    },
    { per_page: 1 },
  );
  assert.match(path, /exclude_code=true/);
  assert.match(path, /folder_id=2/);
  assert.equal(result.nextPage, 2);
  assert.doesNotMatch(JSON.stringify(result), /private|config|parameters|webhook/);
});
test("Workato job metadata and native ninety-day counts use approved IDs and regional hosts", async () => {
  for (const region of Object.keys(workatoRegions) as (keyof typeof workatoRegions)[]) {
    const { result, path } = await run(
      "jobs.list",
      {
        items: [
          {
            id: "j-1",
            recipe_id: 1,
            status: "failed",
            error: "private",
            title: "private",
            error_parts: { input: "private" },
            job_correlation_id: "private",
          },
        ],
        job_failed_count: 1,
      },
      { recipeId: 1, offset_job_id: "j-before", status: "failed" },
      region,
    );
    assert.match(path, /^\/1\/jobs/);
    assert.match(path, /offset_job_id=j-before/);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  const c = await run("jobs.counts", {
    result: { items: [{ recipe_id: 1, job_succeeded_count: 10, job_failed_count: 2 }] },
  });
  assert.match(c.path, /recipe_ids%5B%5D=1/);
  assert.equal(c.result.result.result.items[0].job_failed_count, 2);
});
test("Workato rejects recipe/folder escapes and error/malformed pages", async () => {
  await assert.rejects(run("jobs.list", { items: [] }, { recipeId: 99 }));
  await assert.rejects(
    run("recipes.list", { items: [{ id: 1, name: "Wrong", folder_id: 3, running: true }] }),
  );
  await assert.rejects(
    run("jobs.counts", {
      result: { items: [{ recipe_id: 99, job_succeeded_count: 1, job_failed_count: 0 }] },
    }),
  );
  await assert.rejects(run("jobs.list", { error: "private" }, { recipeId: 1 }, "us", 429));
});
test("Workato preset uses current client Bearer and recipe-only API base", () => {
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/workato.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    validateDefinition({ ...t.definition, id: t.id }, { siteIds: new Set() }).errors,
    [],
  );
  assert.equal(t.definition.credentialPlacement.kind, "bearer");
  assert.deepEqual(t.definition.apiHosts, ["https://app.workato.com/api/recipes"]);
});
