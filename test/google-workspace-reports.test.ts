import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { validateDefinition } from "../src/connections/validation.ts";
import { googleWorkspaceReportsProvider } from "../src/extensions/google-workspace-reports/operations.ts";

async function run(audit: boolean, body: unknown, status = 200) {
  const op = googleWorkspaceReportsProvider.operations[audit ? 1 : 0]!;
  return op.run({
    input: op.input.parse(op.example),
    options: op.options.parse({ customerId: "C12345" }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        assert.equal(r.method, "GET");
        assert.match(r.host!, /^https:\/\/admin.googleapis.com\/admin\/reports\/v1\//);
        const u = new URL(r.host! + r.path);
        assert.equal(u.searchParams.get("customerId"), "C12345");
        if (audit) assert.equal(u.searchParams.get("eventName"), "login_success");
        else assert.match(u.searchParams.get("parameters")!, /accounts:num_users/);
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  }) as Promise<any>;
}
test("Workspace customer usage preserves exact integer strings and warning partial state", async () => {
  const r = await run(false, {
    usageReports: [
      {
        date: "2026-01-01",
        entity: { customerId: "C12345", userEmail: "private" },
        parameters: [
          { name: "accounts:num_users", intValue: "9007199254740993" },
          { name: "accounts:num_30day_logins", intValue: "22" },
        ],
      },
    ],
    warnings: [
      { code: "PARTIAL_DATA_AVAILABLE", message: "private", data: [{ value: "private" }] },
    ],
    nextPageToken: "opaque",
  });
  assert.equal(r.result.usageReports[0].parameters[0].intValue, "9007199254740993");
  assert.equal(r.result.usageReports[0].parameters.length, 1);
  assert.equal(r.outcome, "partial");
  assert.doesNotMatch(JSON.stringify(r), /private/);
});
test("Workspace fixed app/event reporting strips actor/IP/event payload metadata", async () => {
  const r = await run(true, {
    items: [
      {
        id: {
          time: "2026-01-01T12:00:00Z",
          uniqueQualifier: "1",
          customerId: "C12345",
          applicationName: "login",
        },
        actor: { email: "private" },
        ipAddress: "private",
        events: [{ name: "login_success", type: "login", parameters: [{ value: "private" }] }],
      },
    ],
    nextPageToken: "opaque",
  });
  assert.equal(r.result.items[0].events[0].name, "login_success");
  assert.doesNotMatch(JSON.stringify(r), /private|ipAddress|actor|parameters/);
});
test("Workspace binding, date/window and upstream errors fail explicitly", async () => {
  await assert.rejects(
    run(false, {
      usageReports: [{ date: "2026-01-01", entity: { customerId: "Cother" }, parameters: [] }],
    }),
  );
  await assert.rejects(run(true, { message: "private" }, 429));
  assert.equal(
    googleWorkspaceReportsProvider.operations[1]!.input.safeParse({
      startTime: "2026-01-01T00:00:00Z",
      endTime: "2026-02-01T00:00:00Z",
    }).success,
    false,
  );
  assert.equal(
    googleWorkspaceReportsProvider.operations[0]!.options.safeParse({ customerId: "my_customer" })
      .success,
    false,
  );
});
test("Workspace preset uses existing personal admin OAuth and narrow reporting paths", () => {
  const t = JSON.parse(
    readFileSync(
      new URL("../src/catalog/templates/google-workspace-reports.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(
    validateDefinition({ ...t.definition, id: t.id }, { siteIds: new Set() }).errors,
    [],
  );
  assert.equal(t.definition.authentication.method, "authorization_code");
  assert.equal(t.definition.authentication.pkce, "S256");
  assert.equal(t.definition.scopes.length, 2);
  assert.ok(t.definition.apiHosts[0].endsWith("/usage/dates"));
});
