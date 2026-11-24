import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { validateDefinition } from "../src/connections/validation.ts";
import { marketoProvider } from "../src/extensions/marketo/operations.ts";

async function run(name: string, input: unknown, body: unknown, status = 200) {
  const op = marketoProvider.operations.find((o) => o.name === `marketo.${name}`)!;
  let path = "";
  const result = await op.run({
    input: op.input.parse(input),
    options: op.options.parse({
      instanceOrigin: "https://example-123.mktorest.com",
      activityTypeIds: [1],
      leadIds: [7],
    }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        assert.equal(r.host, "https://example-123.mktorest.com/rest");
        assert.equal(r.method, "GET");
        assert.doesNotMatch(r.path, /access_token|client_secret/);
        path = r.path;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return { result: result as any, path };
}
test("Marketo token and activity pages preserve cursor and omit identifying values", async () => {
  assert.equal(
    (
      await run(
        "activities.token",
        { sinceDatetime: "2026-01-01T00:00:00Z" },
        { success: true, nextPageToken: "opaque" },
      )
    ).result.nextPageToken,
    "opaque",
  );
  const { result, path } = await run(
    "activities.list",
    { nextPageToken: "opaque+/=" },
    {
      success: true,
      moreResult: true,
      nextPageToken: "next",
      result: [
        {
          id: 1,
          leadId: 7,
          activityDate: "2026-01-01T00:00:00Z",
          activityTypeId: 1,
          primaryAttributeValue: "private",
          attributes: [{ name: "email", value: "private" }],
        },
      ],
    },
  );
  assert.match(path, /activityTypeIds=1/);
  assert.match(path, /leadIds=7/);
  assert.doesNotMatch(JSON.stringify(result), /private|attributes/);
  assert.equal(result.moreResult, true);
});
test("Marketo program page preserves durable metadata and explicit offset candidate", async () => {
  const { result, path } = await run(
    "programs.list",
    { maxReturn: 1, offset: 4 },
    {
      success: true,
      result: [
        {
          id: 8,
          name: "Launch",
          type: "Email",
          costs: [{ private: true }],
          tags: [{ private: true }],
          description: "private",
        },
      ],
    },
  );
  assert.match(path, /asset\/v1\/programs.json/);
  assert.equal(result.nextOffset, 5);
  assert.doesNotMatch(JSON.stringify(result), /private|costs|tags/);
});
test("Marketo HTTP200 errors and warnings remain explicit, malformed pages fail", async () => {
  const r = (
    await run(
      "programs.list",
      {},
      { success: false, errors: [{ code: "606", message: "private" }] },
    )
  ).result;
  assert.equal(r.outcome, "error");
  assert.deepEqual(r.errorCodes, ["606"]);
  assert.doesNotMatch(JSON.stringify(r), /private/);
  assert.equal(
    (await run("programs.list", {}, { success: true, result: [], warnings: ["private"] })).result
      .outcome,
    "partial",
  );
  await assert.rejects(
    run("activities.list", { nextPageToken: "x" }, { success: true, result: [], moreResult: true }),
  );
  await assert.rejects(
    run(
      "activities.list",
      { nextPageToken: "x", batchSize: 1 },
      { success: true, result: [{ id: 1, leadId: 7, activityDate: "x", activityTypeId: 2 }] },
    ),
  );
  await assert.rejects(run("programs.list", {}, { message: "private" }, 429));
});
test("Marketo template uses sealed preissued Bearer and exact reserved destination", () => {
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/marketo.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    validateDefinition({ ...t.definition, id: "marketo" }, { siteIds: new Set() }).errors,
    [],
  );
  assert.equal(t.definition.authentication.method, "static");

  assert.equal(t.definition.credentialPlacement.kind, "bearer");
  for (const op of marketoProvider.operations)
    assert.equal(
      op.options.safeParse({ instanceOrigin: "https://evil.invalid", activityTypeIds: [1] })
        .success,
      false,
    );
});

test("Marketo activity metadata and program detail use their explicit route and identity", async () => {
  const types = await run(
    "activities.types",
    {},
    { success: true, result: [{ id: 1, name: "Visit", attributes: [{ name: "private" }] }] },
  );
  assert.match(types.path, /activities\/types.json$/);
  assert.doesNotMatch(JSON.stringify(types.result), /private/);
  assert.match(
    (await run("programs.get", { id: 8 }, { success: true, result: [{ id: 8, name: "Launch" }] }))
      .path,
    /program\/8.json$/,
  );
  await assert.rejects(
    run("programs.get", { id: 8 }, { success: true, result: [{ id: 9, name: "Wrong" }] }),
  );
  await assert.rejects(
    run(
      "activities.list",
      { nextPageToken: "opaque" },
      { success: true, result: [{ id: 1, leadId: 99, activityDate: "x", activityTypeId: 1 }] },
    ),
  );
});
