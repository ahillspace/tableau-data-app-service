import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { templates } from "../src/catalog/index.ts";
import { censusProvider } from "../src/extensions/census/operations.ts";
import { testOutbound } from "./support/identity.ts";
import { intakeFixture } from "./support/intake.ts";

test("Census metadata discovery follows personal setup while the public metadata definition stays callable", async (t) => {
  const f = await intakeFixture(false, [censusProvider]);
  t.after(() => f.close());
  const metadata = censusProvider.operations.filter(
    (operation) => operation.name !== "census.observations.query",
  );
  assert.equal(metadata.length, 5);
  const outbound = testOutbound();
  t.after(() => outbound.close());
  const calls: string[] = [];
  outbound.request = async (_url, request) => {
    assert.ok(request.rawTarget);
    calls.push(request.rawTarget);
    const path = request.rawTarget.split("?", 1)[0]!;
    const value = new Map<string, object>([
      ["/data/2023.json", { dataset: [] }],
      ["/data/2023/acs/acs5/geography.json", { fips: [] }],
      ["/data/2023/acs/acs5/groups.json", { groups: [] }],
      ["/data/2023/acs/acs5/groups/B01003.json", { variables: {} }],
      ["/data/2023/acs/acs5/variables/B01003_001E.json", { name: "B01003_001E" }],
    ]).get(path);
    assert.ok(value, path);
    return { status: 200, headers: [], body: Readable.from([JSON.stringify(value)]) };
  };
  const replica = await f.replica(outbound);
  const call = (path: string, body?: unknown) =>
    f.call(path, {
      origin: replica.origin,
      bearer: f.app.bearer,
      ...(body === undefined ? {} : { body }),
    });
  for (const id of ["census-data", "census-metadata"]) {
    const template = templates.find((template) => template.id === id);
    assert.ok(template);
    await f.c.definitions.create("test", {
      ...template.definition,
      id,
      audience: [f.siteId],
      operations: Object.fromEntries(
        metadata.map((operation) => [
          operation.name,
          {
            enabled: true,
            contractMajor: operation.contractMajor,
            options: {},
          },
        ]),
      ),
    });
  }
  const discover = async (id: string) => {
    const response = await call("/v1/discovery");
    assert.equal(response.status, 200);
    return (await response.json()).providers.find((provider: { id: string }) => provider.id === id);
  };
  const invoke = async (id: string, state: string, status: number) => {
    const discovery = await discover(id);
    assert.equal(discovery.operations.length, 5);
    const states: string[] = [];
    for (const operation of metadata) {
      const advertised = discovery.operations.find(
        (entry: { name: string }) => entry.name === operation.name,
      );
      states.push(advertised.state);
      const response = await call(advertised.href, { input: operation.example });
      const body = await response.json();
      assert.equal(response.status, status, JSON.stringify(body));
      if (status === 403) assert.equal(body.error.code, "not-connected");
    }
    if (status === 403) assert.equal(calls.length, 0);
    assert.deepEqual(
      states,
      metadata.map(() => state),
    );
  };
  await invoke("census-metadata", "available", 200);
  assert.equal(calls.length, 5);
  assert.ok(
    calls.every((target) => !new URL(target, "https://api.census.gov").searchParams.has("key")),
  );
  calls.length = 0;
  await invoke("census-data", "connect_required", 403);
  assert.equal(calls.length, 0);
  const connected = await f.call("/v1/definitions/census-data/credential", {
    method: "PUT",
    bearer: f.app.bearer,
    body: { credential: { kind: "token", value: "synthetic-census-key" } },
  });
  assert.equal(connected.status, 200, await connected.text());
  await invoke("census-data", "available", 200);
  assert.equal(calls.length, 5);
  assert.ok(
    calls.every(
      (target) =>
        new URL(target, "https://api.census.gov").searchParams.get("key") ===
        "synthetic-census-key",
    ),
  );
});
