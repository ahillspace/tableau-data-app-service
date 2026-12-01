import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/salesforce-marketing-cloud.json" with {
  type: "json",
};
import { Extensions } from "../src/connections/extensions.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { salesforceMarketingCloudProvider } from "../src/extensions/salesforce-marketing-cloud/operations.ts";
import { ServiceError } from "../src/platform/errors.ts";

const id = "11111111-1111-4111-8111-111111111111",
  restOrigin = "https://example-tenant.rest.marketingcloudapis.com",
  customerKey = "weekly_report";
const metadata = {
  id,
  key: customerKey,
  name: "Weekly report",
  isSendable: false,
  rowCount: 4,
  fieldCount: 2,
  ownerName: "private",
  createdByName: "private",
};
const op = (name: string) =>
  salesforceMarketingCloudProvider.operations.find(
    (operation) => operation.name === `salesforce-marketing-cloud.${name}`,
  )!;
async function run(
  name: string,
  bodies: unknown[],
  input: unknown = {},
  extra: object = {},
  captures: ProviderRequest[] = [],
  status = 200,
) {
  const operation = op(name);
  let calls = 0;
  const options = operation.options.parse(
    name === "data-extensions.search"
      ? { restOrigin }
      : { restOrigin, dataExtensionId: id, customerKey, ...extra },
  );
  const result = await operation.run({
    input: operation.input.parse(input),
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        captures.push(request);
        const body = bodies[calls++];
        return {
          status,
          headers: [["retry-after", "6"]],
          body: Readable.from([JSON.stringify(body)]),
        };
      },
    },
  });
  assert.equal(calls, bodies.length);
  return result;
}
test("Marketing Cloud four contracts bind tenant/key/id and do not accept caller business units or fields", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [salesforceMarketingCloudProvider] });
  assert.equal(salesforceMarketingCloudProvider.operations.length, 4);
  for (const operation of salesforceMarketingCloudProvider.operations) {
    operation.input.parse(operation.example);
    assert.equal(
      operation.input.safeParse({ ...(operation.example as object), account_id: 999 }).success,
      false,
    );
  }
  for (const value of [
    "https://evil.invalid",
    "https://example.auth.marketingcloudapis.com",
    restOrigin + "/data",
    "https://user:secret@example.rest.marketingcloudapis.com",
  ])
    assert.equal(
      op("data-extensions.search").options.safeParse({ restOrigin: value }).success,
      false,
    );
});
test("Marketing Cloud metadata search uses official search/page parameters and strips user metadata", async () => {
  const captures: ProviderRequest[] = [];
  const result = (await run(
    "data-extensions.search",
    [{ count: 3, page: 1, pageSize: 1, items: [metadata] }],
    { search: "Weekly", pageSize: 1 },
    {},
    captures,
  )) as { nextPage: number };
  assert.equal(result.nextPage, 2);
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.equal(captures[0]?.host, restOrigin);
  assert.equal(captures[0]?.method, "GET");
  const query = new URL(captures[0]!.path, restOrigin).searchParams;
  assert.equal(query.get("$search"), "Weekly");
  assert.equal(query.get("$pagesize"), "1");
});
test("Marketing Cloud field catalog validates fixed customer key before retrieving schema", async () => {
  const captures: ProviderRequest[] = [];
  const result = await run(
    "data-extension-fields.list",
    [
      metadata,
      {
        id,
        fields: [
          {
            name: "amount",
            type: "Decimal",
            scale: 2,
            isPrimaryKey: false,
            defaultValue: "private",
          },
        ],
        fieldCount: 1,
      },
    ],
    {},
    {},
    captures,
  );
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.equal(captures.length, 2);
  assert.equal(captures[1]?.path, `/data/v1/customobjects/${id}/fields`);
  await assert.rejects(run("data-extensions.get", [{ ...metadata, key: "another" }]));
});
test("Marketing Cloud native rows retain only selected keys/values and explicit missingness", async () => {
  const captures: ProviderRequest[] = [];
  const body = {
    customObjectId: id,
    customObjectKey: customerKey,
    page: 1,
    pageSize: 2,
    count: 4,
    requestToken: "private-token",
    links: { next: "https://evil.invalid" },
    items: [
      {
        keys: { reportId: "r1", SubscriberKey: "private" },
        values: { amount: "12.30", Email: "private" },
      },
      { keys: { reportId: "r2" }, values: {} },
    ],
  };
  const result = (await run(
    "data-extension-rows.list",
    [body],
    {},
    { fields: ["reportId", "amount"], pageSize: 2 },
    captures,
  )) as { partial: boolean; nextPage: number; items: unknown[] };
  assert.equal(result.partial, true);
  assert.equal(result.nextPage, 2);
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.deepEqual(result.items, [
    { keys: { reportId: "r1" }, values: { amount: "12.30" }, missingFields: [] },
    { keys: { reportId: "r2" }, values: {}, missingFields: ["amount"] },
  ]);
  const url = new URL(captures[0]!.path, restOrigin);
  assert.equal(url.pathname, `/data/v1/customobjectdata/key/${customerKey}/rowset`);
  assert.equal(url.searchParams.get("$fields"), "reportId,amount");
  assert.equal(url.searchParams.has("$orderBy"), false);
  await assert.rejects(
    run(
      "data-extension-rows.list",
      [{ ...body, customObjectKey: "other" }],
      {},
      { fields: ["reportId"], pageSize: 2 },
    ),
  );
});
test("Marketing Cloud rate and permission errors do not expose provider messages or replay", async () => {
  for (const status of [403, 429]) {
    const captures: ProviderRequest[] = [];
    await assert.rejects(
      run("data-extensions.get", [{ message: "private" }], {}, {}, captures, status),
      (error) =>
        error instanceof ServiceError &&
        error.upstreamStatus === status &&
        !error.message.includes("private") &&
        (status !== 429 || error.retryAfterSeconds === 6),
    );
    assert.equal(captures.length, 1);
  }
});

test("Marketing Cloud rejects unsafe numeric row identities and preserves string identities", async () => {
  const rowset = {
    customObjectId: id,
    customObjectKey: customerKey,
    page: 1,
    pageSize: 100,
    count: 1,
    items: [{ keys: { reportId: "9007199254740993" }, values: {} }],
  };
  const result = (await run(
    "data-extension-rows.list",
    [rowset],
    {},
    { fields: ["reportId"] },
  )) as {
    items: { keys: { reportId: string } }[];
  };
  assert.equal(result.items[0]?.keys.reportId, "9007199254740993");
  const operation = op("data-extension-rows.list");
  await assert.rejects(
    operation.run({
      input: operation.input.parse({}),
      options: operation.options.parse({
        restOrigin,
        dataExtensionId: id,
        customerKey,
        fields: ["reportId"],
      }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request() {
          return {
            status: 200,
            headers: [],
            body: Readable.from([
              JSON.stringify(rowset).replace('"9007199254740993"', "9007199254740993"),
            ]),
          };
        },
      },
    }),
    { code: "sfmc-invalid-response" },
  );
});
