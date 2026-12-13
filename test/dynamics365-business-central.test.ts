import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/dynamics365-business-central.json" with {
  type: "json",
};
import { Extensions } from "../src/connections/extensions.ts";
import { dynamics365BusinessCentralProvider } from "../src/extensions/dynamics365-business-central/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { ServiceError } from "../src/platform/errors.ts";

const id = "11111111-1111-4111-8111-111111111111";
const binding = { tenantId: id, environment: "Production", companyId: id };
const base = `https://api.businesscentral.dynamics.com/v2.0/${id}/Production/api/v2.0`;
const op = (name: string) =>
  dynamics365BusinessCentralProvider.operations.find(
    (o) => o.name === `dynamics365-business-central.${name}`,
  )!;
async function run(
  name: string,
  body: unknown,
  options: unknown = binding,
  input: unknown = {},
  captures: ProviderRequest[] = [],
  status = 200,
) {
  const operation = op(name);
  let calls = 0;
  try {
    return await operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          calls++;
          captures.push(request);
          return {
            status,
            headers: [["retry-after", "5"]],
            body: Readable.from([typeof body === "string" ? body : JSON.stringify(body)]),
          };
        },
      },
    });
  } finally {
    assert.equal(calls, 1);
  }
}
test("Business Central discovers six explicit reporting contracts and Entra preset", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [dynamics365BusinessCentralProvider] });
  assert.equal(dynamics365BusinessCentralProvider.operations.length, 6);
  assert.deepEqual(template.definition.scopes, [
    "https://api.businesscentral.dynamics.com/.default",
  ]);
  assert.equal(op("items.list").input.safeParse({ filter: "private" }).success, false);
  assert.equal(
    op("items.list").options.safeParse({ ...binding, environment: "../Other" }).success,
    false,
  );
});
test("Business Central exact company wire and safe inventory projection", async () => {
  const requests: ProviderRequest[] = [];
  assert.deepEqual(
    await run(
      "items.list",
      `{"value":[{"id":"${id}","number":"SKU-1","inventory":100.2500,"unitPrice":1234567890123456789.1200,"baseUnitOfMeasureCode":"PCS","vendorEmail":"private"}]}`,
      { ...binding, readOnlyReplica: true },
      { pageSize: 2 },
      requests,
    ),
    {
      value: [
        {
          id,
          number: "SKU-1",
          inventory: "100.2500",
          unitPrice: "1234567890123456789.1200",
          baseUnitOfMeasureCode: "PCS",
        },
      ],
      next: null,
    },
  );
  assert.equal(requests[0]?.host, base);
  assert.equal(requests[0]?.method, "GET");
  assert.ok(requests[0]?.path.startsWith(`/companies(${id})/items?`));
  assert.ok(requests[0]?.headers?.some(([k, v]) => k === "Data-Access-Intent" && v === "ReadOnly"));
  assert.ok(!requests[0]?.path.includes("vendorEmail"));
});
test("Business Central ledger dates and exact decimal/integer values", async () => {
  const requests: ProviderRequest[] = [];
  const input = { fromDate: "2026-01-01", toDate: "2026-01-31" };
  const result = (await run(
    "general-ledger-entries.list",
    `{"value":[{"id":"${id}","entryNumber":9007199254740993,"postingDate":"2026-01-05","accountId":"${id}","accountNumber":"4000","debitAmount":0.0000,"creditAmount":999999999999999.12345,"description":"private"}]}`,
    binding,
    input,
    requests,
  )) as { value: Record<string, unknown>[] };
  assert.equal(result.value[0]?.entryNumber, "9007199254740993");
  assert.equal(result.value[0]?.creditAmount, "999999999999999.12345");
  assert.equal(result.value[0]?.description, undefined);
  assert.equal(
    new URL(requests[0]!.path, base).searchParams.get("$filter"),
    "postingDate ge 2026-01-01 and postingDate le 2026-01-31",
  );
  assert.equal(
    op("general-ledger-entries.list").input.safeParse({
      fromDate: "2024-01-01",
      toDate: "2026-01-01",
    }).success,
    false,
  );
});
test("Business Central continuation preserves bytes and rejects scope/query drift", async () => {
  const requests: ProviderRequest[] = [];
  await run("accounts.list", { value: [] }, binding, {}, requests);
  const next = base + requests[0]!.path + "&$skiptoken=next%20token%2B";
  assert.deepEqual(await run("accounts.list", { value: [], "@odata.nextLink": next }), {
    value: [],
    next,
  });
  const continued: ProviderRequest[] = [];
  await run("accounts.list", { value: [] }, binding, { cursor: next }, continued);
  assert.ok(continued[0]?.path.endsWith("$skiptoken=next%20token%2B"));
  for (const cursor of [
    next.replace("/Production/", "/Sandbox/"),
    next.replace(`/companies(${id})`, "/companies(22222222-2222-4222-8222-222222222222)"),
    next + "&$expand=customer",
  ]) {
    await assert.rejects(
      op("accounts.list").run({
        input: op("accounts.list").input.parse({ cursor }),
        options: op("accounts.list").options.parse(binding),
        signal: AbortSignal.timeout(1000),
        upstream: {
          async request() {
            throw Error("must not send");
          },
        },
      }),
    );
  }
});
test("Business Central projection failure, page cap and upstream errors do not replay", async () => {
  await assert.rejects(
    run("company.get", { id: "22222222-2222-4222-8222-222222222222", name: "Other" }),
  );
  await assert.rejects(
    run(
      "items.list",
      {
        value: [
          { id, number: "1" },
          { id, number: "2" },
        ],
      },
      binding,
      { pageSize: 1 },
    ),
  );
  for (const status of [403, 429])
    await assert.rejects(
      run("accounts.list", { error: { message: "private" } }, binding, {}, [], status),
      (e) =>
        e instanceof ServiceError &&
        e.upstreamStatus === status &&
        !e.message.includes("private") &&
        (status !== 429 || e.retryAfterSeconds === 5),
    );
});

test("Business Central accepts native GUID company and record identifiers", async () => {
  const companyId = "824820a2-508c-ed11-aada-000d3a298ab3";
  const itemId = "fca5738a-44e3-ea11-bb43-000d3a2feca1";
  const nativeBinding = { ...binding, companyId };
  assert.deepEqual(
    await run(
      "companies.list",
      { value: [{ id: companyId, name: "Reporting" }] },
      { tenantId: id, environment: "Production" },
    ),
    { value: [{ id: companyId, name: "Reporting" }], next: null },
  );
  for (const name of [
    "company.get",
    "accounts.list",
    "general-ledger-entries.list",
    "currencies.list",
    "items.list",
  ]) {
    assert.equal(op(name).options.safeParse(nativeBinding).success, true);
    assert.equal(
      op(name).options.safeParse({ ...binding, companyId: "not-a-guid" }).success,
      false,
    );
  }
  assert.deepEqual(await run("company.get", { id: companyId, name: "Reporting" }, nativeBinding), {
    id: companyId,
    name: "Reporting",
  });
  assert.deepEqual(
    await run(
      "items.list",
      {
        value: [
          { id: itemId, number: "SKU-1", itemCategoryId: itemId, baseUnitOfMeasureId: itemId },
        ],
      },
      nativeBinding,
    ),
    {
      value: [{ id: itemId, number: "SKU-1", itemCategoryId: itemId, baseUnitOfMeasureId: itemId }],
      next: null,
    },
  );
  await assert.rejects(
    run("items.list", { value: [{ id: "not-a-guid", number: "SKU-1" }] }, nativeBinding),
  );
});

test("Business Central company identity ignores GUID case without changing returned IDs or paths", async () => {
  const lower = "824820a2-508c-ed11-aada-000d3a298ab3";
  for (const upperBinding of [true, false]) {
    const companyId = upperBinding ? lower.toUpperCase() : lower;
    const returnedId = upperBinding ? lower : lower.toUpperCase();
    const options = { ...binding, companyId };
    const requests: ProviderRequest[] = [];
    assert.deepEqual(
      await run("company.get", { id: returnedId, name: "Reporting" }, options, {}, requests),
      { id: returnedId, name: "Reporting" },
    );
    assert.equal(requests[0]?.path, `/companies(${companyId})?$select=id,name,displayName`);
    assert.equal(requests[0]?.host, base);
    for (const wrongId of [lower.slice(0, -1) + "4", "not-a-guid", lower.replace("-", "")]) {
      await assert.rejects(run("company.get", { id: wrongId, name: "Other" }, options), {
        code: "businesscentral-invalid-response",
      });
    }
    const first: ProviderRequest[] = [];
    await run("accounts.list", { value: [] }, options, {}, first);
    const next = base + first[0]!.path + "&$skiptoken=MiXeD%20token%2B";
    assert.deepEqual(await run("accounts.list", { value: [], "@odata.nextLink": next }, options), {
      value: [],
      next,
    });
    await assert.rejects(
      run(
        "accounts.list",
        {
          value: [],
          "@odata.nextLink": next.replace(`/companies(${companyId})`, `/companies(${returnedId})`),
        },
        options,
      ),
      { code: "businesscentral-invalid-response" },
    );
  }
});
