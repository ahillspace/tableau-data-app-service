import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionService } from "../src/connections/service.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { marketoProvider } from "../src/extensions/marketo/operations.ts";
import type { Principal } from "../src/identity/types.ts";
import { Log } from "../src/platform/log.ts";
import type { Outbound } from "../src/platform/outbound.ts";
import { NativeRouter } from "../src/router/router.ts";

async function run(name: string, input: unknown, body: unknown, status = 200) {
  const operationName = `marketo.${name}`;
  const template = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/marketo.json", import.meta.url), "utf8"),
  );
  const definition = {
    ...template.definition,
    id: "marketo",
    generation: 1,
    apiHosts: ["https://example-123.mktorest.com/rest"],
    operations: {
      [operationName]: {
        contractMajor: 1,
        enabled: true,
        options: {
          instanceOrigin: "https://example-123.mktorest.com",
          activityTypeIds: [1],
          leadIds: [7],
        },
      },
    },
  } as ConnectionDefinition;
  const connections = {
    definitions: { extensions: new Extensions({ providerPackages: [marketoProvider] }) },
    appDefinitions: async () => [{ definition, view: { status: "connected" } }],
    checkout: async () => ({ definition, connectionId: null, apply: () => {} }),
  } as unknown as ConnectionService;
  let path = "";
  let calls = 0;
  const router = new NativeRouter({
    connections,
    log: new Log(() => {}),
    outbound: {
      async request(url: URL, r: { method: string; rawTarget: string }) {
        calls++;
        assert.equal(url.origin, "https://example-123.mktorest.com");
        assert.equal(r.method, "GET");
        assert.doesNotMatch(r.rawTarget, /access_token|client_secret/);
        path = r.rawTarget.replace(/^\/rest/, "");
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    } as unknown as Outbound,
  });
  const result = await router.capability(
    {} as Principal,
    definition.id,
    operationName,
    input,
    AbortSignal.timeout(1000),
  );
  assert.equal(calls, 1);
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

test("Marketo optional request identifiers preserve token, rows and failure outcomes through the router", async () => {
  for (const request of [{}, { requestId: "request-123" }]) {
    for (const [name, input, envelope, expected] of [
      [
        "activities.token",
        { sinceDatetime: "2026-01-01T00:00:00Z" },
        { success: true, nextPageToken: "opaque+/=" },
        { outcome: "success", nextPageToken: "opaque+/=", result: [], errorCodes: [] },
      ],
      [
        "activities.token",
        { sinceDatetime: "2026-01-01T00:00:00Z" },
        { success: false, errors: [{ code: "606" }] },
        { outcome: "error", nextPageToken: null, result: [], errorCodes: ["606"] },
      ],
      [
        "programs.list",
        {},
        { success: true, result: [{ id: 8, name: "Launch" }] },
        {
          outcome: "success",
          nextPageToken: null,
          result: [{ id: 8, name: "Launch" }],
          errorCodes: [],
        },
      ],
      [
        "programs.list",
        {},
        { success: false, errors: [{ code: "606" }] },
        { outcome: "error", nextPageToken: null, result: [], errorCodes: ["606"] },
      ],
    ] as const) {
      const { result } = await run(name, input, { ...envelope, ...request });
      for (const [key, value] of Object.entries(expected)) assert.deepEqual(result[key], value);
      assert.equal(Object.hasOwn(result, "requestId"), "requestId" in request);
      assert.equal(result.requestId, "requestId" in request ? request.requestId : undefined);
    }
  }
});
