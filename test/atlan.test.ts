import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { atlanProvider as provider } from "../src/extensions/atlan/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const guid = "00000000-0000-4000-8000-000000000001";
const options = {
  origin: "https://fixture.atlan.com",
  connectionQualifiedName: "default/snowflake/fixture",
  glossaryQualifiedName: "glossary_fixture",
  assetTypes: ["Table"],
  lineageStartGuids: [guid],
};
const entity = {
  guid,
  typeName: "Table",
  status: "ACTIVE",
  attributes: {
    name: "Report",
    connectionQualifiedName: options.connectionQualifiedName,
    sql: "omit-this",
    owners: ["omit-this"],
  },
  classificationNames: ["omit-this"],
  createdBy: "omit-this",
};
async function call(
  n: number,
  bodies: unknown[],
  input: unknown = provider.operations[n]!.example,
  status = 200,
) {
  const op = provider.operations[n]!;
  const requests: ProviderRequest[] = [];
  const out = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return {
          status,
          headers: [],
          body: Readable.from([JSON.stringify(bodies[requests.length - 1])]),
        };
      },
    },
  });
  return { requests, output: op.output.parse(out) as Record<string, unknown> };
}
test("Atlan Bearer template/discovery and fixed connection/type prefix search send controlled DSL, no full attributes", async () => {
  new Extensions({ providerPackages: [provider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/atlan.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.credentialPlacement.kind, "bearer");
  const p = await call(0, [{ entities: [entity], approximateCount: 26 }], {
    offset: 0,
    limit: 25,
    namePrefix: "Rev",
  });
  assert.equal(p.requests[0]!.path, "/api/meta/search/indexsearch");
  const body = JSON.parse(p.requests[0]!.body as string);
  assert.deepEqual(body.attributes, ["name", "connectionQualifiedName"]);
  assert.equal(body.dsl.track_total_hits, true);
  assert.ok(JSON.stringify(body.dsl.query).includes(options.connectionQualifiedName));
  assert.ok(JSON.stringify(body.dsl.query).includes("name.keyword"));
  assert.equal(p.output.nextOffset, 25);
  assert.ok(!JSON.stringify(p.output).includes("omit-this"));
});
test("Atlan glossary scope uses actual __glossary filter/anchor qualified name and strips term definitions", async () => {
  const term = {
    guid,
    typeName: "AtlasGlossaryTerm",
    attributes: {
      name: "Revenue",
      anchor: { guid, uniqueAttributes: { qualifiedName: "glossary_fixture" } },
      userDescription: "omit-this",
    },
  };
  const p = await call(1, [{ entities: [term], approximateCount: 1 }]);
  const body = JSON.parse(p.requests[0]!.body as string);
  assert.ok(JSON.stringify(body.dsl.query).includes("__glossary"));
  assert.deepEqual(body.attributes, ["name", "anchor"]);
  assert.equal(p.output.nextOffset, null);
  assert.ok(!JSON.stringify(p.output).includes("omit-this"));
  await assert.rejects(
    call(1, [
      {
        entities: [
          {
            ...term,
            attributes: {
              ...term.attributes,
              anchor: { uniqueAttributes: { qualifiedName: "other" } },
            },
          },
        ],
      },
    ]),
    { code: "atlan-scope-mismatch" },
  );
});
test("Atlan current lineage list is depth1/approved-seed preflight, bounded page with explicit excluded scope", async () => {
  const p = await call(2, [
    { entities: [entity], approximateCount: 1 },
    {
      entities: [
        entity,
        {
          ...entity,
          guid: "00000000-0000-4000-8000-000000000002",
          attributes: { name: "Outside", connectionQualifiedName: "other" },
        },
      ],
      hasMore: true,
    },
  ]);
  assert.equal(p.requests.length, 2);
  assert.equal(p.requests[1]!.path, "/api/meta/lineage/list");
  const body = JSON.parse(p.requests[1]!.body as string);
  assert.equal(body.depth, 1);
  assert.equal(body.direction, "INPUT");
  assert.equal(body.size, 25);
  assert.equal(body.from, 0);
  assert.equal(p.output.excludedScopeCount, 1);
  assert.equal(p.output.nextOffset, 25);
  assert.equal((p.output.entities as unknown[]).length, 1);
  assert.ok(!JSON.stringify(p.output).includes("Outside"));
});
test("Atlan malformed/identity/scope/page-budget/HTTP failures do not fan out or accept arbitrary queries", async () => {
  await assert.rejects(call(0, [{}]), { code: "provider-invalid-response" });
  await assert.rejects(
    call(0, [{ entities: [{ ...entity, attributes: { connectionQualifiedName: "other" } }] }]),
    { code: "atlan-scope-mismatch" },
  );
  await assert.rejects(
    call(2, [], {
      ...(provider.operations[2]!.example as Record<string, unknown>),
      seedGuid: "00000000-0000-4000-8000-000000000002",
    }),
    { code: "invalid-input" },
  );
  await assert.rejects(call(0, [{}], undefined, 429), { code: "provider-rate-limited" });
  assert.throws(() => provider.operations[0]!.input.parse({ query: { match_all: {} } }));
  assert.throws(() => provider.operations[0]!.input.parse({ offset: 10000 }));
});
