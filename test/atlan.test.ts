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
  assert.equal(p.output.nextOffset, 1);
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
  assert.equal(p.output.nextOffset, 2);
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

test("Atlan every emitted boundary offset is accepted and final requests stay inside 10k", async () => {
  for (const n of [0, 2]) {
    const input = { offset: 9900, limit: 25, seedGuid: guid, direction: "INPUT" };
    const args = n === 0 ? { offset: input.offset, limit: input.limit } : input;
    const page =
      n === 0
        ? { entities: [entity], approximateCount: 12000 }
        : { entities: [entity], hasMore: true };
    const p = await call(n, n === 0 ? [page] : [{ entities: [entity] }, page], args);
    assert.equal(p.output.nextOffset, 9901);
    assert.ok(
      provider.operations[n]!.input.safeParse({ ...args, offset: p.output.nextOffset }).success,
    );
    const final = await call(n, n === 0 ? [page] : [{ entities: [entity] }, page], {
      ...args,
      offset: 9999,
    });
    assert.equal(final.output.nextOffset, null);
    assert.equal(final.output.pageLimitReached, true);
    const body = JSON.parse(final.requests[n === 0 ? 0 : 1]!.body as string);
    assert.equal(n === 0 ? body.dsl.size : body.size, 1);
  }
});

test("Atlan short/final partial pages advance by observed raw records, not requested size or projected count", async () => {
  const other = {
    ...entity,
    guid: "00000000-0000-4000-8000-000000000002",
    attributes: { connectionQualifiedName: "other" },
  };
  for (const n of [0, 2]) {
    const args = {
      offset: 9997,
      limit: 25,
      ...(n === 2 ? { seedGuid: guid, direction: "INPUT" } : {}),
    };
    const page =
      n === 0
        ? { entities: [entity, { ...entity, guid: other.guid }], approximateCount: 12000 }
        : { entities: [entity, other], hasMore: true };
    const p = await call(n, n === 0 ? [page] : [{ entities: [entity] }, page], args);
    assert.equal(p.output.nextOffset, 9999);
    assert.equal(p.output.pageLimitReached, false);
    if (n === 2) {
      assert.equal(p.output.excludedScopeCount, 1);
      assert.equal((p.output.entities as unknown[]).length, 1);
    }
    const next = await call(
      n,
      n === 0
        ? [{ entities: [entity], approximateCount: 12000 }]
        : [{ entities: [entity] }, { entities: [entity], hasMore: true }],
      { ...args, offset: p.output.nextOffset },
    );
    assert.equal(next.output.nextOffset, null);
    assert.equal(next.output.pageLimitReached, true);
    const sent = JSON.parse(p.requests[n === 0 ? 0 : 1]!.body as string);
    assert.equal(n === 0 ? sent.dsl.size : sent.size, 3);
    assert.equal(n === 0 ? sent.dsl.from : sent.from, 9997);
  }
});
test("Atlan valid empty/short pages and approximate totals differ from malformed responses", async () => {
  const empty = await call(0, [{ entities: [], approximateCount: 12000 }], {
    offset: 9900,
    limit: 25,
  });
  assert.equal(empty.output.nextOffset, null);
  assert.equal(empty.output.hasMorePossible, true);
  assert.equal(empty.output.pageLimitReached, false);
  const terminal = await call(0, [{ entities: [entity], approximateCount: 1 }], {
    offset: 0,
    limit: 25,
  });
  assert.equal(terminal.output.hasMorePossible, false);
  const underestimated = await call(0, [{ entities: [entity], approximateCount: 0 }], {
    offset: 0,
    limit: 1,
  });
  assert.equal(underestimated.output.nextOffset, 1);
  const noCount = await call(0, [{ entities: [entity] }], { offset: 0, limit: 25 });
  assert.equal(noCount.output.nextOffset, null);
  const emptyLineage = await call(2, [{ entities: [entity] }, { entities: [], hasMore: true }]);
  assert.equal(emptyLineage.output.hasMore, true);
  assert.equal(emptyLineage.output.nextOffset, null);
  assert.equal(emptyLineage.output.pageLimitReached, false);
  await assert.rejects(call(2, [{ entities: [entity] }, { hasMore: true }]), {
    code: "provider-invalid-response",
  });
  await assert.rejects(
    call(0, [{ entities: [entity, { ...entity, guid: "00000000-0000-4000-8000-000000000002" }] }], {
      offset: 9999,
      limit: 25,
    }),
    { code: "provider-invalid-response" },
  );
});
