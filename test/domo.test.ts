import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/domo.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { domoProvider } from "../src/extensions/domo/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { ServiceError } from "../src/platform/errors.ts";

const id = "11111111-1111-4111-8111-111111111111";
const dataset = {
  id,
  name: "Report",
  rows: 2,
  columns: 2,
  schema: {
    columns: [
      { name: "department", type: "STRING" },
      { name: "amount", type: "DECIMAL" },
    ],
  },
  owner: { name: "private", email: "private" },
};
const op = (name: string) =>
  domoProvider.operations.find((o) => o.name === `domo.datasets.${name}`)!;
async function run(
  name: string,
  body: unknown,
  input: unknown = {},
  extra: object = {},
  captures: ProviderRequest[] = [],
  status = 200,
) {
  const operation = op(name);
  let calls = 0;
  try {
    return await operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse(name === "list" ? {} : { datasetId: id, ...extra }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          calls++;
          captures.push(request);
          return {
            status,
            headers: [
              ["content-type", name === "read-report" ? "text/csv" : "application/json"],
              ["retry-after", "7"],
            ],
            body: Readable.from([typeof body === "string" ? body : JSON.stringify(body)]),
          };
        },
      },
    });
  } finally {
    assert.equal(calls, 1);
  }
}
test("Domo four operations are discoverable and fix dataset report identity in binding", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [domoProvider] });
  assert.equal(domoProvider.operations.length, 4);
  assert.equal(op("read-report").options.safeParse({ datasetId: id }).success, false);
  for (const operation of domoProvider.operations) {
    operation.input.parse(operation.example);
    assert.deepEqual(operation.requirements?.apiHosts, ["https://api.domo.com/v1/datasets"]);
    assert.equal(operation.input.safeParse({ datasetId: id }).success, false);
  }
});
test("Domo schema and metadata strip owner details and validate bound identities", async () => {
  const captures: ProviderRequest[] = [];
  const result = await run("get", dataset, {}, {}, captures);
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.equal(captures[0]?.path, `/${id}`);
  assert.deepEqual(await run("schema", dataset), { id, schema: dataset.schema });
  await assert.rejects(run("get", { ...dataset, id: "22222222-2222-4222-8222-222222222222" }));
  await assert.rejects(run("schema", { ...dataset, deleted: true }));
});
test("Domo metadata offset pagination is bounded and honestly requires another full-page probe", async () => {
  const captures: ProviderRequest[] = [];
  const result = (await run("list", [dataset], { limit: 1, offset: 5 }, {}, captures)) as {
    nextOffset: number;
  };
  assert.equal(result.nextOffset, 6);
  assert.equal(captures[0]?.path, "?limit=1&offset=5");
  assert.equal(((await run("list", [])) as { nextOffset: null }).nextOffset, null);
});
test("Domo complete CSV report projects selected quoted fields and rejects excess rows/bytes", async () => {
  const options = { columns: ["department", "amount"], maxRows: 2, maxBytes: 1000 };
  const captures: ProviderRequest[] = [];
  const result = await run(
    "read-report",
    'department,amount,private\n"Sales, East",12.30,hidden\nEngineering,4.00,hidden\n',
    {},
    options,
    captures,
  );
  assert.deepEqual(result, {
    columns: ["department", "amount"],
    rows: [
      ["Sales, East", "12.30"],
      ["Engineering", "4.00"],
    ],
    rowCount: 2,
  });
  assert.equal(captures[0]?.path, `/${id}/data?includeHeader=true`);
  await assert.rejects(run("read-report", "department,amount\nA,1\nB,2\nC,3\n", {}, options));
  await assert.rejects(
    run("read-report", "department,amount\nA,1\n", {}, { ...options, maxBytes: 4 }),
  );
});
test("Domo permission and throttling errors never replay report exports or expose raw bodies", async () => {
  for (const status of [403, 429])
    await assert.rejects(
      run("read-report", "private", {}, { columns: ["department"] }, [], status),
      (e) =>
        e instanceof ServiceError &&
        e.upstreamStatus === status &&
        !e.message.includes("private") &&
        (status !== 429 || e.retryAfterSeconds === 7),
    );
});
