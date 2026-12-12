import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { pineconeProvider, pineconeVersion } from "../src/extensions/pinecone/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const options = {
  indexOrigin: "https://reports-abc.svc.region.pinecone.io",
  namespace: "reports",
  dimension: 2,
};
const op = (name: string) => {
  const o = pineconeProvider.operations.find((x) => x.name === name);
  assert.ok(o);
  return o;
};
async function invoke(
  name: string,
  input: unknown,
  v: unknown,
  capture?: (r: ProviderRequest) => void,
  write = false,
  status = 200,
) {
  const o = op(name);
  return o.run({
    input: o.input.parse(input),
    options: o.options.parse(
      name === "pinecone.indexes.list" || name === "pinecone.indexes.get"
        ? {}
        : name.endsWith("upsert")
          ? { ...options, allowWrites: write }
          : options,
    ),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return { status, headers: [], body: Readable.from([JSON.stringify(v)]) };
      },
    },
  });
}
test("Pinecone control/index definitions use Api-Key with explicit stable date and exact data-plane binding", () => {
  new Extensions({ providerPackages: [pineconeProvider] });
  for (const id of ["pinecone-control", "pinecone-index"]) {
    const t = JSON.parse(
      readFileSync(new URL(`../src/catalog/templates/${id}.json`, import.meta.url), "utf8"),
    );
    assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
    const r = { target: "/", headers: [] as [string, string][] };
    placeCredential(r, t.definition.credentialPlacement, {
      input: { kind: "token", value: "fixture" },
    });
    assert.deepEqual(r.headers, [["Api-Key", "fixture"]]);
  }
  assert.equal(pineconeVersion, "2026-07");
  for (const bad of [
    "https://api.pinecone.io",
    "https://evil.example",
    "https://pinecone.io.evil.example",
  ]) {
    assert.equal(
      op("pinecone.vectors.query").options.safeParse({ ...options, indexOrigin: bad }).success,
      false,
    );
  }
});
test("Pinecone seven wire contracts keep control returned hosts inert and namespace tokens opaque", async () => {
  const requests: ProviderRequest[] = [];
  const capture = (r: ProviderRequest) => requests.push(r);
  await invoke(
    "pinecone.indexes.list",
    {},
    { indexes: [{ name: "reports", host: "not-automatically-trusted.example", dimension: 2 }] },
    capture,
  );
  await invoke(
    "pinecone.indexes.get",
    { name: "reports" },
    { name: "reports", dimension: 2 },
    capture,
  );
  await invoke(
    "pinecone.namespaces.list",
    { paginationToken: "opaque+/=" },
    { namespaces: [{ name: "reports", record_count: "2" }], pagination: { next: "next" } },
    capture,
  );
  await invoke(
    "pinecone.indexes.stats",
    {},
    { dimension: 2, namespaces: { reports: { vectorCount: 2 } }, totalVectorCount: 2 },
    capture,
  );
  await invoke(
    "pinecone.vectors.query",
    { values: [0.1, 0.2], filter: { category: { $eq: "finance" } } },
    {
      matches: [{ id: "one", score: 0.9, metadata: { category: "finance" } }],
      namespace: "reports",
      usage: { readUnits: 1 },
    },
    capture,
  );
  await invoke(
    "pinecone.vectors.fetch",
    { ids: ["one", "missing"] },
    { vectors: { one: { id: "one", values: [0.1, 0.2] } }, namespace: "reports" },
    capture,
  );
  const written = await invoke(
    "pinecone.vectors.upsert",
    { vectors: [{ id: "one", values: [0.1, 0.2] }] },
    { upsertedCount: 1 },
    capture,
    true,
  );
  assert.deepEqual(written, { outcome: "acknowledged", submittedIds: ["one"], upsertedCount: 1 });
  assert.equal(requests.length, 7);
  assert.equal(requests[0]!.host, "https://api.pinecone.io");
  assert.equal(requests[2]!.host, options.indexOrigin);
  assert.ok(
    requests.every((r) =>
      r.headers?.some(([k, v]) => k === "X-Pinecone-Api-Version" && v === pineconeVersion),
    ),
  );
  assert.equal(
    new URL(requests[2]!.path, "https://unit.invalid").searchParams.get("paginationToken"),
    "opaque+/=",
  );
  assert.deepEqual(JSON.parse(String(requests[4]!.body)), {
    namespace: "reports",
    vector: [0.1, 0.2],
    topK: 10,
    includeValues: false,
    includeMetadata: true,
    filter: { category: { $eq: "finance" } },
  });
  assert.deepEqual(new URL(requests[5]!.path, "https://unit.invalid").searchParams.getAll("ids"), [
    "one",
    "missing",
  ]);
});
test("Pinecone dimension and opt-in guards prevent upstream writes and keep count mismatch evidence", async () => {
  let calls = 0;
  await assert.rejects(
    invoke(
      "pinecone.vectors.upsert",
      { vectors: [{ id: "one", values: [0.1, 0.2] }] },
      {},
      () => calls++,
    ),
    { code: "operation-disabled" },
  );
  await assert.rejects(
    invoke("pinecone.vectors.query", { values: [1] }, {}, () => calls++),
    { code: "invalid-input" },
  );
  assert.equal(calls, 0);
  const mismatch = await invoke(
    "pinecone.vectors.upsert",
    {
      vectors: [
        { id: "one", values: [1, 2] },
        { id: "two", values: [3, 4] },
      ],
    },
    { upsertedCount: 1 },
    undefined,
    true,
  );
  assert.deepEqual(mismatch, {
    outcome: "count-mismatch",
    submittedIds: ["one", "two"],
    upsertedCount: 1,
  });
});
test("Pinecone discovery describes fetch records within the output schema", () => {
  const registry = new Extensions({ providerPackages: [pineconeProvider] });
  const contract = registry.operationContract("pinecone", "pinecone.vectors.fetch");
  assert.ok(contract);
  const properties = contract.output.properties as {
    vectors: { type: string; additionalProperties: Record<string, unknown> };
  };
  assert.equal(properties.vectors.type, "object");
  const row = properties.vectors.additionalProperties;
  assert.equal(Object.hasOwn(row, "$schema"), false);
  assert.deepEqual(row.required, ["id"]);
  assert.equal(row.additionalProperties, false);
});

test("Pinecone fetch reconciles missing IDs without trusting unrelated records", async () => {
  const name = "pinecone.vectors.fetch";
  const id = "__proto__";
  const vectors = { [id]: { id, extra: true } };
  const result = await invoke(name, { ids: [id] }, { vectors });
  const parsed = op(name).output.safeParse(result);
  assert.ok(parsed.success);
  assert.deepEqual(parsed.data, { vectors: { [id]: { id } }, requestedIds: [id], missingIds: [] });
  await assert.rejects(invoke(name, { ids: ["one"] }, { vectors }), {
    code: "provider-invalid-response",
  });
  const fetched = await invoke(
    "pinecone.vectors.fetch",
    { ids: ["one", "two", "constructor", "toString", id] },
    { vectors: { one: { id: "one", values: [1, 2] } } },
  );
  assert.deepEqual((fetched as { missingIds: string[] }).missingIds, [
    "two",
    "constructor",
    "toString",
    id,
  ]);
  await assert.rejects(
    invoke("pinecone.vectors.fetch", { ids: ["one"] }, { vectors: { other: { id: "other" } } }),
    { code: "provider-invalid-response" },
  );
});
test("Pinecone HTTP429 and malformed responses never retry or imply successful upserts", async () => {
  let calls = 0;
  await assert.rejects(
    invoke(
      "pinecone.vectors.upsert",
      { vectors: [{ id: "one", values: [1, 2] }] },
      { error: "private" },
      () => calls++,
      true,
      429,
    ),
    { code: "provider-rate-limited" },
  );
  assert.equal(calls, 1);
  await assert.rejects(
    invoke("pinecone.vectors.query", { values: [1, 2] }, { error: "not matches" }),
    { code: "provider-invalid-response" },
  );
});

test("Pinecone dense queries omit values while preserving empty-value matches and rank", async () => {
  const name = "pinecone.vectors.query";
  const matches = [
    { id: "one", score: 0.9, values: [], metadata: { category: "finance" } },
    { id: "two", score: 0.8 },
    { id: "three", score: 0.7, values: [1, 2] },
  ];
  let calls = 0;
  const output = await invoke(
    name,
    { values: [1, 2] },
    { matches, namespace: "reports" },
    (request) => {
      calls++;
      assert.equal(JSON.parse(String(request.body)).includeValues, false);
    },
  );
  assert.equal(calls, 1);
  assert.deepEqual(output, {
    matches: [
      { id: "one", score: 0.9, metadata: { category: "finance" } },
      { id: "two", score: 0.8 },
      { id: "three", score: 0.7 },
    ],
    namespace: "reports",
  });
  op(name).output.parse(output);
  assert.equal(op(name).input.safeParse({ values: [] }).success, false);
  assert.equal(
    op("pinecone.vectors.upsert").input.safeParse({ vectors: [{ id: "one", values: [] }] }).success,
    false,
  );
  const fetched = await invoke(
    "pinecone.vectors.fetch",
    { ids: ["one"] },
    { vectors: { one: { id: "one", values: [1, 2] } } },
  );
  assert.deepEqual(fetched, {
    vectors: { one: { id: "one", values: [1, 2] } },
    requestedIds: ["one"],
    missingIds: [],
  });
});
