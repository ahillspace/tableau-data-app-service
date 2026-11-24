import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { validateDefinition } from "../src/connections/validation.ts";
import { microsoftFabricProvider } from "../src/extensions/microsoft-fabric/operations.ts";

const workspaceId = "11111111-1111-4111-8111-111111111111",
  lakehouseId = "22222222-2222-4222-8222-222222222222";
async function run(name: string, body: unknown, input: unknown = {}, status = 200) {
  const op = microsoftFabricProvider.operations.find((o) => o.name === `microsoft-fabric.${name}`)!;
  let path = "";
  const result = await op.run({
    input: op.input.parse(input),
    options: op.options.parse({ workspaceId, lakehouseId, itemType: "Lakehouse" }),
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
