import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { azureMonitorLogsProvider } from "../src/extensions/azure-monitor-logs/operations.ts";

const workspaceId = "11111111-1111-4111-8111-111111111111",
  dates = { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" };
const fixtures: Record<
  string,
  { columns: { name: string; type: string }[]; rows: (string | number)[][] }
> = {
  "activity.summary": {
    columns: [
      { name: "CategoryValue", type: "string" },
      { name: "ActivityStatusValue", type: "string" },
      { name: "Events", type: "long" },
    ],
    rows: [["Administrative", "Succeeded", 4]],
  },
  "heartbeat.summary": {
    columns: [
      { name: "OSType", type: "string" },
      { name: "Samples", type: "long" },
      { name: "Hosts", type: "long" },
    ],
    rows: [["Linux", 30, 2]],
  },
  "usage.summary": {
    columns: [
      { name: "DataType", type: "string" },
      { name: "QuantityUnit", type: "string" },
      { name: "Quantity", type: "real" },
    ],
    rows: [["Heartbeat", "Mbytes", 1.5]],
  },
};
async function run(name: string, body: unknown, status = 200) {
  const op = azureMonitorLogsProvider.operations.find(
    (o) => o.name === `azure-monitor-logs.${name}`,
  )!;
  let calls = 0;
  const result = await op.run({
    input: op.input.parse(dates),
    options: op.options.parse({ workspaceId }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        calls++;
        assert.equal(r.host, "https://api.loganalytics.azure.com/v1");
        assert.equal(r.path, `/workspaces/${workspaceId}/query`);
        assert.equal(r.method, "POST");
        assert.equal(r.headers?.find(([k]) => k === "prefer")?.[1], "wait=30");
        const b = JSON.parse(r.body as string);
        assert.equal(b.timespan, `${dates.from}/${dates.to}`);
        assert.match(b.query, /top 100/);
        assert.equal(b.workspaces, undefined);
        return {
          status,
          headers: [],
          body: Readable.from(status === 204 ? [] : [JSON.stringify(body)]),
        };
      },
    },
  });
  assert.equal(calls, 1);
  assert.equal(op.output.safeParse(result).success, true);
  return result as any;
}
test("Monitor fixed three reports preserve native typed columns and scalar cells", async () => {
  for (const [name, t] of Object.entries(fixtures)) {
    const r = await run(name, { tables: [{ name: "PrimaryResult", ...t }] });
    assert.equal(r.outcome, "success");
    assert.deepEqual(r.tables[0].columns, t.columns);
    assert.equal(r.possiblyLimited, false);
  }
});
test("Monitor PartialError preserves confirmed rows and never exposes raw details", async () => {
  const r = await run("activity.summary", {
    tables: [{ name: "PrimaryResult", ...fixtures["activity.summary"] }],
    error: {
      code: "PartialError",
      message: "private",
      details: [{ message: "private", code: "LimitsExceeded" }],
    },
  });
  assert.equal(r.outcome, "partial");
  assert.equal(r.errorCode, "PartialError");
  assert.equal(r.detailCount, 1);
  assert.doesNotMatch(JSON.stringify(r), /private|LimitsExceeded/);
  assert.equal(
    (await run("activity.summary", { error: { code: "PartialError" } })).outcome,
    "error",
  );
  assert.equal((await run("activity.summary", undefined, 204)).outcome, "no-data");
});
test("Monitor rejects arbitrary queries/time/resource overrides and malformed columns/rows", async () => {
  const op = azureMonitorLogsProvider.operations[0]!;
  assert.equal(op.input.safeParse({ ...dates, query: "private" }).success, false);
  assert.equal(op.input.safeParse({ ...dates, to: "2026-02-01T00:00:00Z" }).success, false);
  assert.equal(op.input.safeParse({ ...dates, workspaceId }).success, false);
  await assert.rejects(
    run("activity.summary", {
      tables: [
        {
          name: "PrimaryResult",
          columns: [{ name: "Caller", type: "string" }],
          rows: [["private"]],
        },
      ],
    }),
  );
  await assert.rejects(
    run("activity.summary", {
      tables: [
        {
          name: "PrimaryResult",
          ...fixtures["activity.summary"],
          rows: [["Administrative", "Succeeded", 9007199254740992]],
        },
      ],
    }),
  );
  await assert.rejects(run("activity.summary", { tables: [] }));
  await assert.rejects(run("activity.summary", { error: { message: "private" } }, 429));
});
test("Monitor shared machine preset validates and resolves with exact documented audience", () => {
  const t = JSON.parse(
    readFileSync(
      new URL("../src/catalog/templates/azure-monitor-logs.json", import.meta.url),
      "utf8",
    ),
  );
  const v = validateDefinition({ ...t.definition, id: t.id }, { siteIds: new Set() });
  assert.deepEqual(v.errors, []);
  assert.equal(t.definition.ownership, "shared");
  assert.deepEqual(t.definition.scopes, ["https://api.loganalytics.io/.default"]);
  const registry = new Extensions({ providerPackages: [azureMonitorLogsProvider] });
  for (const op of azureMonitorLogsProvider.operations)
    assert.equal(
      registry.resolve(op.name, { contractMajor: 1, enabled: true, options: { workspaceId } }, {
        ...v.definition,
        version: 1,
        generation: 1,
      } as ConnectionDefinition).ready,
      true,
    );
});
