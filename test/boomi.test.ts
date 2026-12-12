import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { validateDefinition } from "../src/connections/validation.ts";
import { boomiProvider } from "../src/extensions/boomi/operations.ts";

const processId = "11111111-1111-4111-8111-111111111111",
  atomId = "22222222-2222-4222-8222-222222222222";
const component = {
  componentId: processId,
  name: "Sync",
  type: "process",
  folderId: "folder1",
  currentVersion: true,
  deleted: false,
  version: 3,
  createdBy: "private",
  modifiedBy: "private",
};
const execution = {
  executionId: "run1",
  processId,
  account: "account1",
  atomId,
  executionTime: "2026-01-01T12:00:00Z",
  status: "ERROR",
  executionDuration: 50,
  reportKey: "private",
  message: "private",
  document: "private",
};
const summary = {
  processID: processId,
  accountID: "account1",
  atomID: atomId,
  timeBlock: "2026-01-01T12:00:00Z",
  status: "COMPLETE",
  executionCount: 3,
  elapsedTime: 150,
  reportKey: "private",
};
async function run(
  name: string,
  row: unknown,
  input: Record<string, unknown> = {},
  region = "us",
  status = 200,
  omitCount = false,
) {
  const op = boomiProvider.operations.find((o) => o.name === `boomi.${name}`)!;
  let reqBody = "",
    path = "";
  const result = await op.run({
    input: op.input.parse({ ...(op.example as object), ...input }),
    options: op.options.parse({
      region,
      accountId: "account1",
      folderId: "folder1",
      processId,
      atomId,
    }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        assert.equal(
          r.host,
          `${region === "gb" ? "https://api.platform.gb.boomi.com" : "https://api.boomi.com"}/api/rest/v1`,
        );
        assert.equal(r.method, "POST");
        path = r.path;
        reqBody = String(r.body);
        assert.equal(
          r.headers?.find(([k]) => k === "content-type")?.[1],
          input.queryToken ? "text/plain" : "application/json",
        );
        return {
          status,
          headers: [],
          body: Readable.from([
            JSON.stringify({
              ...(omitCount ? {} : { numberOfResults: 1 }),
              result: [row],
              queryToken: "next",
            }),
          ]),
        };
      },
    },
  });
  return { result: result as any, reqBody, path };
}
test("Boomi process catalog uses current nondeleted process/folder filter and privacy projection", async () => {
  const r = await run("processes.query", component);
  const f = JSON.parse(r.reqBody).QueryFilter.expression.nestedExpression;
  assert.deepEqual(
    f.map((x: any) => x.property),
    ["type", "folderId", "currentVersion", "deleted"],
  );
  assert.doesNotMatch(JSON.stringify(r.result), /private|createdBy|modifiedBy/);
  assert.match(r.path, /ComponentMetadata\/query$/);
});
test("Boomi execution and Low Latency native summary keep distinct property casing and units", async () => {
  const e = await run("executions.query", execution);
  assert.match(e.path, /ExecutionRecord\/query$/);
  const f = JSON.parse(e.reqBody);
  assert.equal(f.QuerySort.sortField[0].fieldName, "executionTime");
  assert.equal(f.QueryFilter.expression.nestedExpression[1].property, "executionTime");
  assert.equal(e.result.result.result[0].executionDuration, 50);
  assert.doesNotMatch(JSON.stringify(e.result), /private|reportKey|message|document/);
  const s = await run("low-latency.summary", summary);
  assert.equal(
    JSON.parse(s.reqBody).QueryFilter.expression.nestedExpression[1].property,
    "timeBlock",
  );
  assert.equal(s.result.result.result[0].executionCount, 3);
});
test("Boomi regional queryMore sends raw token in text body and retains bound row validation", async () => {
  const r = await run("executions.query", execution, { queryToken: "opaque+/= token" }, "gb");
  assert.equal(r.reqBody, "opaque+/= token");
  const withoutCount = await run(
    "executions.query",
    execution,
    { queryToken: "opaque" },
    "us",
    200,
    true,
  );
  assert.equal(withoutCount.result.result.result[0].executionId, "run1");
  await assert.rejects(run("executions.query", execution, {}, "us", 503));
  assert.match(r.path, /ExecutionRecord\/queryMore$/);
  await assert.rejects(
    run("executions.query", { ...execution, processId: atomId }, { queryToken: "opaque" }),
  );
  await assert.rejects(
    run(
      "low-latency.summary",
      { ...summary, timeBlock: "2025-01-01T00:00:00Z" },
      { queryToken: "opaque" },
    ),
  );
  await assert.rejects(run("processes.query", { ...component, currentVersion: false }));
});
test("Boomi static token Basic preset and bounded windows reject unsafe inputs", () => {
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/boomi.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    validateDefinition({ ...t.definition, id: t.id }, { siteIds: new Set() }).errors,
    [],
  );
  assert.equal(t.definition.credentialPlacement.kind, "basic");
  assert.equal(t.definition.ownership, "shared");
  assert.equal(
    boomiProvider.operations[1]!.input.safeParse({
      from: "2026-01-01T00:00:00Z",
      to: "2026-02-01T00:00:00Z",
    }).success,
    false,
  );
  assert.equal(
    boomiProvider.operations[0]!.options.safeParse({ accountId: "../other", folderId: "folder1" })
      .success,
    false,
  );
});

test("Boomi query and queryMore normalize native Long pairs without losing safe integer validation", async () => {
  const row = {
    ...execution,
    executionDuration: ["Long", 3832],
    inboundDocumentSize: ["Long", 0],
    outboundDocumentSize: ["Long", 512],
  };
  for (const input of [{}, { queryToken: "opaque" }]) {
    const result = await run("executions.query", row, input);
    assert.equal(result.result.result.result[0].executionDuration, 3832);
    assert.equal(result.result.result.result[0].inboundDocumentSize, 0);
    assert.equal(result.result.result.result[0].outboundDocumentSize, 512);
    boomiProvider.operations[1]!.output.parse(result.result);
  }
  for (const field of ["executionDuration", "inboundDocumentSize", "outboundDocumentSize"]) {
    for (const invalid of [
      ["Long", Number.MAX_SAFE_INTEGER + 1],
      ["Long", -1],
      ["Long", 0.5],
      ["Integer", 1],
      ["Long", 1, 2],
    ]) {
      await assert.rejects(run("executions.query", { ...row, [field]: invalid }), {
        code: "boomi-invalid-response",
      });
    }
  }
});
