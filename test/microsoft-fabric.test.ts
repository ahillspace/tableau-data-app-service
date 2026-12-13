import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { validateDefinition } from "../src/connections/validation.ts";
import { microsoftFabricProvider } from "../src/extensions/microsoft-fabric/operations.ts";

const workspaceId = "11111111-1111-4111-8111-111111111111",
  lakehouseId = "22222222-2222-4222-8222-222222222222";
async function run(
  name: string,
  body: unknown,
  input: unknown = {},
  status = 200,
  binding = { workspaceId, lakehouseId, itemType: "Lakehouse" },
) {
  const op = microsoftFabricProvider.operations.find((o) => o.name === `microsoft-fabric.${name}`)!;
  let path = "";
  const result = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(binding),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        assert.equal(r.host, "https://api.fabric.microsoft.com/v1");
        assert.equal(r.method, "GET");
        path = r.path;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  assert.equal(op.output.safeParse(result).success, true);
  return { result: result as any, path };
}
const workspace = {
  id: workspaceId,
  displayName: "Approved",
  oneLakeEndpoints: { blobEndpoint: "private" },
};
const lakehouse = {
  id: lakehouseId,
  displayName: "Lake",
  type: "Lakehouse",
  workspaceId,
  properties: {
    oneLakeTablesPath: "private",
    sqlEndpointProperties: {
      id: "sql-id",
      provisioningStatus: "Success",
      connectionString: "private",
    },
  },
};
test("Fabric five inventory operations preserve identifiers and safe provisioning metadata", async () => {
  for (const name of [
    "workspaces.list",
    "workspaces.get",
    "items.list",
    "lakehouses.list",
    "lakehouses.get",
  ]) {
    const row = name.startsWith("workspaces") ? workspace : lakehouse;
    const { result, path } = await run(
      name,
      name.endsWith("list")
        ? { value: [row], continuationToken: "opaque+/=", continuationUri: "https://evil.invalid" }
        : row,
    );
    assert.match(path, /^\/workspaces/);
    assert.doesNotMatch(JSON.stringify(result), /private|evil|connectionString/);
    if (name === "items.list") assert.match(path, /type=Lakehouse/);
    if (name.endsWith("list")) assert.equal(result.result.continuationToken, "opaque+/=");
  }
});
test("Fabric workspace listing filters the approved identity without claiming page completeness", async () => {
  const { result } = await run("workspaces.list", {
    value: [workspace, { id: lakehouseId, displayName: "Other" }],
    continuationToken: "next",
  });
  assert.equal(result.scannedCount, 2);
  assert.equal(result.result.value.length, 1);
  assert.equal(result.result.continuationToken, "next");
});
test("Fabric rejects changed workspace/type/identity and nonadvancing tokens", async () => {
  await assert.rejects(run("items.list", { value: [{ ...lakehouse, workspaceId: lakehouseId }] }));
  await assert.rejects(run("items.list", { value: [{ ...lakehouse, type: "Notebook" }] }));
  await assert.rejects(run("workspaces.get", { ...workspace, id: lakehouseId }));
  await assert.rejects(
    run("lakehouses.list", { value: [], continuationToken: "same" }, { continuationToken: "same" }),
  );
  await assert.rejects(run("items.list", { errorCode: "private" }, {}, 429));
});
test("Fabric template is shared-only Entra machine grant with exact resource audience", () => {
  const t = JSON.parse(
    readFileSync(
      new URL("../src/catalog/templates/microsoft-fabric.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(
    validateDefinition({ ...t.definition, id: t.id }, { siteIds: new Set() }).errors,
    [],
  );
  assert.equal(t.definition.ownership, "shared");
  assert.equal(t.definition.authentication.method, "client_credentials");
  assert.deepEqual(t.definition.scopes, ["https://api.fabric.microsoft.com/.default"]);
});

test("Fabric compares validated UUID identity without changing response spellings or page tokens", async () => {
  const workspaceUuid = "cfafbeb1-8037-4d0c-896e-a46fb27ff229";
  const lakehouseUuid = "550e8400-e29b-41d4-a716-446655440000";
  for (const upperBinding of [true, false]) {
    const boundWorkspace = upperBinding ? workspaceUuid.toUpperCase() : workspaceUuid;
    const boundLakehouse = upperBinding ? lakehouseUuid.toUpperCase() : lakehouseUuid;
    const returnedWorkspace = upperBinding ? workspaceUuid : workspaceUuid.toUpperCase();
    const returnedLakehouse = upperBinding ? lakehouseUuid : lakehouseUuid.toUpperCase();
    const binding = {
      workspaceId: boundWorkspace,
      lakehouseId: boundLakehouse,
      itemType: "Lakehouse",
    };
    for (const name of [
      "workspaces.list",
      "workspaces.get",
      "items.list",
      "lakehouses.list",
      "lakehouses.get",
    ]) {
      const row = name.startsWith("workspaces")
        ? { id: returnedWorkspace, displayName: "Approved" }
        : {
            id: returnedLakehouse,
            workspaceId: returnedWorkspace,
            type: "Lakehouse",
            displayName: "Lake",
          };
      const list = name.endsWith("list");
      const value = list
        ? {
            value: [
              row,
              ...(name === "workspaces.list" ? [{ id: lakehouseId, displayName: "Other" }] : []),
            ],
            continuationToken: "Next-MiXeD+/=",
          }
        : row;
      const { result, path } = await run(
        name,
        value,
        list ? { continuationToken: "Input-MiXeD+/=" } : {},
        200,
        binding,
      );
      assert.deepEqual(list ? result.result.value : result.result, list ? [row] : row);
      assert.equal(result.scannedCount, list ? (name === "workspaces.list" ? 2 : 1) : null);
      if (name !== "workspaces.list") assert.ok(path.startsWith(`/workspaces/${boundWorkspace}`));
      if (name === "lakehouses.get") assert.ok(path.includes(`/lakehouses/${boundLakehouse}`));
      if (list) {
        assert.equal(result.result.continuationToken, "Next-MiXeD+/=");
        assert.equal(
          new URL(path, "https://unit.invalid").searchParams.get("continuationToken"),
          "Input-MiXeD+/=",
        );
      }
    }
    await assert.rejects(
      run(
        "items.list",
        { value: [{ ...lakehouse, workspaceId: lakehouseUuid }] },
        {},
        200,
        binding,
      ),
      { code: "microsoft-fabric-binding-mismatch" },
    );
    await assert.rejects(
      run(
        "items.list",
        { value: [{ ...lakehouse, workspaceId: returnedWorkspace, type: "Notebook" }] },
        {},
        200,
        binding,
      ),
      { code: "microsoft-fabric-binding-mismatch" },
    );
    await assert.rejects(
      run(
        "lakehouses.get",
        { ...lakehouse, id: returnedLakehouse, workspaceId: lakehouseUuid },
        {},
        200,
        binding,
      ),
      { code: "microsoft-fabric-invalid-response" },
    );
    await assert.rejects(
      run("lakehouses.get", { ...lakehouse, workspaceId: returnedWorkspace }, {}, 200, binding),
      { code: "microsoft-fabric-invalid-response" },
    );
    await assert.rejects(
      run("workspaces.get", { id: lakehouseUuid, displayName: "Other" }, {}, 200, binding),
      { code: "microsoft-fabric-invalid-response" },
    );
  }
});
