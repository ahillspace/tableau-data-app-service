import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { datahubProvider as provider } from "../src/extensions/datahub/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const urn = "urn:li:dataset:(urn:li:dataPlatform:snowflake,analytics.reporting,PROD)";
const options = {
  origin: "https://catalog.example.invalid",
  platformUrn: "urn:li:dataPlatform:snowflake",
  environment: "PROD",
  datasetUrns: [urn],
  maxSchemaFields: 1000,
};
const dataset = {
  urn,
  type: "DATASET",
  name: "analytics.reporting",
  platform: { urn: options.platformUrn, name: "snowflake" },
};
async function call(
  n: number,
  body: unknown,
  input: unknown = provider.operations[n]!.example,
  status = 200,
) {
  const op = provider.operations[n]!;
  let request: ProviderRequest | undefined;
  const out = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return { request, raw: out, output: op.output.parse(out) as Record<string, unknown> };
}
test("DataHub Bearer template/discovery and platform/environment-filtered GraphQL search use controlled variables/selection", async () => {
  new Extensions({ providerPackages: [provider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/datahub.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.credentialPlacement.kind, "bearer");
  const p = await call(
    0,
    {
      data: {
        searchAcrossEntities: {
          start: 0,
          count: 1,
          total: 26,
          searchResults: [{ entity: dataset }],
        },
      },
    },
    { start: 0, count: 25, text: 'a" OR *' },
  );
  assert.equal(p.request?.path, "/api/graphql");
  assert.equal(p.request?.method, "POST");
  const body = JSON.parse(p.request!.body as string);
  assert.deepEqual(body.variables.input.types, ["DATASET"]);
  assert.deepEqual(body.variables.input.orFilters, [
    {
      and: [
        { field: "platform", values: [options.platformUrn], condition: "EQUAL" },
        { field: "origin", values: ["PROD"], condition: "EQUAL" },
      ],
    },
  ]);
  assert.equal(body.variables.input.query, '"a\\" OR *"');
  assert.ok(!body.query.includes("ownership"));
  assert.ok(!body.query.includes("description"));
  assert.equal(p.output.nextStart, 1);
});
test("DataHub local schema page preserves typed nullable fields but no original schema/owners/descriptions or unpaged spill", async () => {
  const schema = {
    name: "Report",
    platformUrn: options.platformUrn,
    version: 1,
    fields: [
      {
        fieldPath: "amount",
        nullable: true,
        type: "NUMBER",
        nativeDataType: "decimal(20,4)",
        description: "omit-this",
      },
      { fieldPath: "id", nullable: false, type: "STRING" },
    ],
    platformSchema: { rawSchema: "omit-this" },
  };
  const p = await call(
    1,
    {
      data: {
        dataset: { ...dataset, schemaMetadata: schema, ownership: { owners: ["omit-this"] } },
      },
    },
    { datasetUrn: urn, fieldOffset: 0, fieldLimit: 1 },
  );
  assert.equal((p.output.schema as { nextFieldOffset: number }).nextFieldOffset, 1);
  assert.equal((p.output.schema as { fields: unknown[] }).fields.length, 1);
  assert.ok(!JSON.stringify(p.raw).includes("omit-this"));
  assert.ok(!JSON.stringify(p.raw).includes("schemaMetadata"));
  assert.equal(
    (await call(1, { data: { dataset: { ...dataset, schemaMetadata: null } } })).output.schema,
    null,
  );
  await assert.rejects(call(1, { data: { dataset: null } }), { code: "datahub-not-found" });
});
test("DataHub one-hop lineage page excludes other platform/types, keeps source filtered counts and never recursively traverses", async () => {
  const other = {
    urn: "urn:li:dataset:(urn:li:dataPlatform:kafka,other,PROD)",
    type: "DATASET",
    name: "Other",
    platform: { urn: "urn:li:dataPlatform:kafka", name: "kafka" },
  };
  const body = {
    data: {
      dataset: {
        ...dataset,
        lineage: {
          start: 0,
          count: 3,
          total: 30,
          filtered: 1,
          relationships: [
            { degree: 1, entity: dataset },
            { degree: 1, entity: other },
            { degree: 1, entity: null },
          ],
        },
      },
    },
  };
  const p = await call(2, body);
  assert.equal((p.output.neighbors as unknown[]).length, 1);
  assert.equal(p.output.excludedScopeCount, 2);
  assert.equal(p.output.filteredByServer, 1);
  assert.equal(p.output.nextStart, 3);
  const request = JSON.parse(p.request!.body as string);
  assert.deepEqual(request.variables.input, {
    direction: "UPSTREAM",
    start: 0,
    count: 25,
    separateSiblings: true,
    includeGhostEntities: false,
  });
  assert.ok(!JSON.stringify(p.raw).includes("Other"));
  await assert.rejects(
    call(2, {
      data: {
        dataset: {
          ...dataset,
          lineage: {
            ...body.data.dataset.lineage,
            relationships: [{ degree: 2, entity: dataset }],
          },
        },
      },
    }),
    { code: "provider-invalid-response" },
  );
});
test("DataHub partial GraphQL errors, scope mismatch, unauthorized URN, bad pages and HTTP limits fail explicitly", async () => {
  await assert.rejects(
    call(0, {
      data: { searchAcrossEntities: { start: 0, count: 0, total: 0, searchResults: [] } },
      errors: [{ message: "omit-this" }],
    }),
    { code: "datahub-graphql-error" },
  );
  await assert.rejects(
    call(0, {
      data: {
        searchAcrossEntities: {
          start: 0,
          count: 1,
          total: 1,
          searchResults: [{ entity: { ...dataset, urn: urn.replace("PROD)", "DEV)") } }],
        },
      },
    }),
    { code: "datahub-scope-mismatch" },
  );
  await assert.rejects(
    call(1, {}, { datasetUrn: "urn:li:dataset:(urn:li:dataPlatform:snowflake,not-approved,PROD)" }),
    { code: "invalid-input" },
  );
  await assert.rejects(call(0, {}, undefined, 429), { code: "provider-rate-limited" });
  await assert.rejects(call(0, {}, undefined, 401), { code: "provider-http-error" });
  assert.throws(() => provider.operations[0]!.input.parse({ start: 10000 }));
  assert.throws(() =>
    provider.operations[0]!.options.parse({
      ...options,
      origin: "https://user:secret@catalog.example.invalid",
    }),
  );
});

test("DataHub emitted pagination stays valid through partial final 10k-window page and preserves unknown filtered count", async () => {
  const body = (start: number, count: number, total: number) => ({
    data: { searchAcrossEntities: { start, count, total, searchResults: [{ entity: dataset }] } },
  });
  const first = await call(0, body(9900, 25, 10050), { start: 9900, count: 25 });
  assert.equal(first.output.nextStart, 9925);
  assert.doesNotThrow(() =>
    provider.operations[0]!.input.parse({
      start: first.output.nextStart,
      count: first.output.nextCount,
    }),
  );
  const near = await call(0, body(9970, 25, 10050), { start: 9970, count: 25 });
  assert.equal(near.output.nextStart, 9995);
  assert.equal(near.output.nextCount, 5);
  assert.doesNotThrow(() =>
    provider.operations[0]!.input.parse({
      start: near.output.nextStart,
      count: near.output.nextCount,
    }),
  );
  const final = await call(0, body(9995, 5, 10050), { start: 9995, count: 5 });
  assert.equal(final.output.nextStart, null);
  assert.equal(final.output.pageLimitReached, true);
  assert.throws(() => provider.operations[0]!.input.parse({ start: 9995, count: 25 }));
  assert.throws(() =>
    provider.operations[2]!.input.parse({
      datasetUrn: urn,
      direction: "UPSTREAM",
      start: 9995,
      count: 25,
    }),
  );
  const lineage = await call(2, {
    data: { dataset: { ...dataset, lineage: { start: 0, count: 0, total: 0, relationships: [] } } },
  });
  assert.equal(lineage.output.filteredByServer, null);
});

test("DataHub advances by backend page size through clamping and authorization gaps, rejecting zero progress/inconsistent counts", async () => {
  const response = (count: number, entities: unknown[]) => ({
    data: {
      searchAcrossEntities: {
        start: 0,
        count,
        total: 26,
        searchResults: entities.map((entity) => ({ entity })),
      },
    },
  });
  const clamped = await call(0, response(5, [dataset]), { start: 0, count: 25 });
  assert.equal(clamped.output.nextStart, 5);
  assert.equal(clamped.output.nextCount, 25);
  const filtered = await call(0, response(25, []), { start: 0, count: 25 });
  assert.equal(filtered.output.nextStart, 25);
  assert.equal(filtered.output.hasMorePossible, true);
  await assert.rejects(call(0, response(0, [])), { code: "provider-invalid-response" });
  await assert.rejects(call(0, response(0, [dataset])), { code: "provider-invalid-response" });
  await assert.rejects(call(0, response(26, [dataset])), { code: "provider-invalid-response" });
  const line = await call(2, {
    data: {
      dataset: {
        ...dataset,
        lineage: { start: 0, count: 5, total: 26, filtered: 5, relationships: [] },
      },
    },
  });
  assert.equal(line.output.nextStart, 5);
  assert.equal(line.output.filteredByServer, 5);
});
