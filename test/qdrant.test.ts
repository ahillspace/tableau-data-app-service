import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { qdrantProvider } from "../src/extensions/qdrant/operations.ts";

const options = {
  clusterOrigin: "https://cluster.example:6333",
  collection: "reports",
  dimension: 2,
  vectorName: "text",
};
const op = (name: string) => {
  const o = qdrantProvider.operations.find((x) => x.name === name);
  assert.ok(o);
  return o;
};
const envelope = (result: unknown) => ({ result, status: "ok", time: 0.001, usage: { cpu: 1 } });
async function invoke(
  name: string,
  input: unknown,
  result: unknown,
  capture?: (r: ProviderRequest) => void,
  write = false,
  status = 200,
) {
  const o = op(name);
  return o.run({
    input: o.input.parse(input),
    options: o.options.parse(
      name === "qdrant.collections.list"
        ? { clusterOrigin: options.clusterOrigin }
        : name.endsWith("upsert")
          ? { ...options, allowWrites: write }
          : options,
    ),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return { status, headers: [], body: Readable.from([JSON.stringify(envelope(result))]) };
      },
    },
  });
}
test("Qdrant seals cluster database api-key, fixes collection and rejects browser inference documents", () => {
  new Extensions({ providerPackages: [qdrantProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/qdrant.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const r = { target: "/collections", headers: [] as [string, string][] };
  placeCredential(r, t.definition.credentialPlacement, {
    input: { kind: "token", value: "fixture" },
  });
  assert.deepEqual(r.headers, [["api-key", "fixture"]]);
  assert.equal(
    op("qdrant.points.query").input.safeParse({ values: { text: "infer this", model: "model" } })
      .success,
    false,
  );
  assert.equal(
    op("qdrant.points.query").options.safeParse({ ...options, collection: "../other" }).success,
    false,
  );
  assert.equal(
    op("qdrant.points.get").input.safeParse({ ids: [Number.MAX_SAFE_INTEGER + 1] }).success,
    false,
  );
});
test("Qdrant six wire routes preserve cluster/collection and named-vector query semantics", async () => {
  const requests: ProviderRequest[] = [];
  const capture = (r: ProviderRequest) => requests.push(r);
  await invoke("qdrant.collections.list", {}, { collections: [{ name: "reports" }] }, capture);
  await invoke(
    "qdrant.collections.get",
    {},
    {
      status: "green",
      points_count: 3,
      config: { params: { vectors: { text: { size: 2, distance: "Cosine" } } } },
    },
    capture,
  );
  await invoke(
    "qdrant.points.count",
    { filter: { must: [{ key: "category", match: { value: "finance" } }] } },
    { count: 3 },
    capture,
  );
  await invoke(
    "qdrant.points.query",
    {
      values: [0.1, 0.2],
      payloadFields: ["label"],
      filter: { must: [{ key: "category", match: { value: "finance" } }] },
    },
    { points: [{ id: 1, score: 0.9, payload: { label: "Metric" } }] },
    capture,
  );
  await invoke(
    "qdrant.points.get",
    { ids: [1], withVector: true },
    [{ id: 1, vector: { text: [0.1, 0.2] } }],
    capture,
  );
  const written = await invoke(
    "qdrant.points.upsert",
    { points: [{ id: 1, values: [0.1, 0.2], payload: { label: "Metric" } }] },
    { operation_id: 4, status: "completed" },
    capture,
    true,
  );
  assert.equal(requests.length, 6);
  assert.ok(requests.every((r) => r.host === options.clusterOrigin));
  assert.deepEqual(
    requests.map((r) => [r.method, r.path]),
    [
      ["GET", "/collections"],
      ["GET", "/collections/reports"],
      ["POST", "/collections/reports/points/count?timeout=30"],
      ["POST", "/collections/reports/points/query?timeout=30"],
      ["POST", "/collections/reports/points?timeout=30"],
      ["PUT", "/collections/reports/points?wait=true&timeout=30"],
    ],
  );
  assert.equal(JSON.parse(String(requests[3]!.body)).using, "text");
  assert.deepEqual(JSON.parse(String(requests[4]!.body)).with_vector, ["text"]);
  assert.deepEqual(JSON.parse(String(requests[5]!.body)), {
    points: [{ id: 1, vector: { text: [0.1, 0.2] }, payload: { label: "Metric" } }],
  });
  assert.deepEqual((written as { submittedIds: number[] }).submittedIds, [1]);
});
test("Qdrant write opt-in and dimension guards run before upstream; acknowledged is not completed", async () => {
  let calls = 0;
  await assert.rejects(
    invoke("qdrant.points.upsert", { points: [{ id: 1, values: [1, 2] }] }, {}, () => calls++),
    { code: "operation-disabled" },
  );
  await assert.rejects(
    invoke("qdrant.points.query", { values: [1] }, {}, () => calls++),
    { code: "invalid-input" },
  );
  assert.equal(calls, 0);
  const pending = await invoke(
    "qdrant.points.upsert",
    { points: [{ id: 1, values: [1, 2] }] },
    { operation_id: 4, status: "acknowledged" },
    undefined,
    true,
  );
  assert.equal((pending as { result: { status: string } }).result.status, "acknowledged");
  const timed = await invoke(
    "qdrant.points.upsert",
    { points: [{ id: 1, values: [1, 2] }] },
    { operation_id: 4, status: "wait_timeout" },
    undefined,
    true,
  );
  assert.equal((timed as { result: { status: string } }).result.status, "wait_timeout");
});
test("Qdrant fetch reconciles missing IDs and rejects unrelated or duplicate IDs", async () => {
  const result = await invoke("qdrant.points.get", { ids: [1, 2] }, [
    { id: 1, payload: { label: "One" } },
  ]);
  assert.deepEqual((result as { missingIds: number[] }).missingIds, [2]);
  await assert.rejects(invoke("qdrant.points.get", { ids: [1] }, [{ id: 2 }]), {
    code: "provider-invalid-response",
  });
  await assert.rejects(invoke("qdrant.points.get", { ids: [1] }, [{ id: 1 }, { id: 1 }]), {
    code: "provider-invalid-response",
  });
});
test("Qdrant errors/HTTP429 never retry or silently change protocol", async () => {
  let calls = 0;
  await assert.rejects(
    invoke(
      "qdrant.points.query",
      { values: [1, 2] },
      { error: "private" },
      () => calls++,
      false,
      429,
    ),
    { code: "provider-rate-limited" },
  );
  assert.equal(calls, 1);
  await assert.rejects(invoke("qdrant.points.query", { values: [1, 2] }, { notPoints: [] }), {
    code: "provider-invalid-response",
  });
});

test("Qdrant rejects repeated UUID identities before sending either read or write batches", async () => {
  const lower = "550e8400-e29b-41d4-a716-446655440000";
  const upper = lower.toUpperCase();
  let calls = 0;
  for (const ids of [
    [upper, lower],
    [lower, upper],
    [lower, lower],
    [1, 1],
  ]) {
    await assert.rejects(invoke("qdrant.points.get", { ids }, [], () => calls++));
    await assert.rejects(
      invoke(
        "qdrant.points.upsert",
        {
          points: ids.map((id) => ({ id, values: [0.1, 0.2] })),
        },
        { operation_id: 1, status: "completed" },
        () => calls++,
        true,
      ),
    );
  }
  assert.equal(calls, 0);
});

test("Qdrant reconciles UUID identity across case while retaining caller and provider spellings", async () => {
  const lower = "550e8400-e29b-41d4-a716-446655440000";
  const other = "cfafbeb1-8037-4d0c-896e-a46fb27ff229";
  for (const upperCaller of [true, false]) {
    const requested = upperCaller ? lower.toUpperCase() : lower;
    const returned = upperCaller ? lower : lower.toUpperCase();
    const missing = upperCaller ? other.toUpperCase() : other;
    const ids = [requested, missing, 0, Number.MAX_SAFE_INTEGER];
    const requests: ProviderRequest[] = [];
    const result = await invoke(
      "qdrant.points.get",
      { ids },
      [{ id: returned }, { id: Number.MAX_SAFE_INTEGER }, { id: 0 }],
      (r) => requests.push(r),
    );
    assert.deepEqual(result, {
      ...envelope([{ id: returned }, { id: Number.MAX_SAFE_INTEGER }, { id: 0 }]),
      requestedIds: ids,
      missingIds: [missing],
    });
    assert.deepEqual(JSON.parse(String(requests[0]?.body)).ids, ids);
    const submitted = await invoke(
      "qdrant.points.upsert",
      {
        points: [
          { id: requested, values: [0.1, 0.2] },
          { id: 0, values: [0.2, 0.3] },
        ],
      },
      { operation_id: 1, status: "completed" },
      (r) => requests.push(r),
      true,
    );
    assert.deepEqual((submitted as { submittedIds: (number | string)[] }).submittedIds, [
      requested,
      0,
    ]);
    assert.deepEqual(
      JSON.parse(String(requests[1]?.body)).points.map((p: { id: number | string }) => p.id),
      [requested, 0],
    );
    for (const result of [
      [{ id: lower }, { id: lower.toUpperCase() }],
      [{ id: other }],
      [{ id: "not-a-uuid" }],
    ]) {
      await assert.rejects(invoke("qdrant.points.get", { ids: [requested] }, result), {
        code: "provider-invalid-response",
      });
    }
  }
});
