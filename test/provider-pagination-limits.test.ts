import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { builtInProviders } from "../src/extensions/builtins.ts";

type Case = {
  name: string;
  position: string;
  maximum: number;
  cursor: string;
  input: object;
  options: object;
  body(position: number): unknown;
  headers?: [string, string][];
};
const id = "11111111-1111-4111-8111-111111111111";
const cases: Case[] = [
  {
    name: "sap-s4hana.business-partners.list",
    position: "skip",
    maximum: 1000000,
    cursor: "nextSkip",
    input: { top: 1 },
    options: { tenantOrigin: "https://tenant.fixture.invalid" },
    body: () => ({
      d: {
        results: [
          {
            BusinessPartner: "1",
            BusinessPartnerCategory: "2",
            BusinessPartnerGrouping: "1",
            BusinessPartnerIsBlocked: false,
            IsMarkedForArchiving: false,
          },
        ],
      },
    }),
  },
  {
    name: "oracle-fusion.payables-invoices.list",
    position: "offset",
    maximum: 1000000,
    cursor: "nextOffset",
    input: { limit: 1, fromDate: "2026-01-01", untilDate: "2026-01-02" },
    options: { apiBase: "https://tenant.fixture.invalid/fscmRestApi/resources/11.13.18.05" },
    body: (offset) => ({
      items: [
        {
          InvoiceId: 1,
          InvoiceNumber: "1",
          InvoiceDate: "2026-01-01",
          InvoiceCurrency: "USD",
          InvoiceAmount: 1,
          AmountPaid: null,
          PaidStatus: "Unpaid",
          ValidationStatus: "Validated",
          BusinessUnit: "Unit",
          LastUpdateDate: "2026-01-01T00:00:00Z",
        },
      ],
      count: 1,
      hasMore: true,
      limit: 1,
      offset,
    }),
  },
  {
    name: "adobe-analytics.reports.run",
    position: "page",
    maximum: 10000,
    cursor: "nextPage",
    input: { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z", limit: 1 },
    options: { companyId: "company", reportSuiteId: "suite" },
    body: (number) => ({
      number,
      firstPage: false,
      lastPage: false,
      totalPages: 10002,
      totalElements: 10002,
      numberOfElements: 1,
      columns: { dimension: { id: "variables/daterangeday" }, columnIds: ["0"] },
      rows: [{ itemId: "1", value: "2026-01-01", data: [1] }],
      summaryData: { totals: [10002] },
    }),
  },
  {
    name: "marketo.programs.list",
    position: "offset",
    maximum: 1000000,
    cursor: "nextOffset",
    input: { maxReturn: 1 },
    options: { instanceOrigin: "https://example-123.mktorest.com" },
    body: () => ({ success: true, result: [{ id: 1, name: "Program" }] }),
  },
  {
    name: "postgrest.rows.list",
    position: "offset",
    maximum: 1000000,
    cursor: "nextOffset",
    input: {
      schema: "public",
      table: "sales",
      columns: ["id"],
      order: [{ column: "id", direction: "asc" }],
      limit: 1,
    },
    options: {
      apiBase: "https://tenant.invalid/rest/v1",
      tables: [{ schema: "public", table: "sales", columns: ["id"] }],
    },
    body: () => [{ id: 1 }],
  },
  {
    name: "redash.queries.list",
    position: "page",
    maximum: 1000000,
    cursor: "nextPage",
    input: { page_size: 1 },
    options: { apiBase: "https://tenant.invalid/api", keyKind: "user" },
    body: (page) => ({ count: 1000002, page, page_size: 1, results: [{ id: 1, name: "Report" }] }),
  },
  {
    name: "bamboohr.dataset-data.list",
    position: "page",
    maximum: 10000,
    cursor: "nextPage",
    input: { pageSize: 1 },
    options: { companyDomain: "example", datasetName: "employee", fields: ["eeid"] },
    body: (page) => ({
      data: [{ fields: { eeid: "1" } }],
      meta: { page, pageSize: 1, totalPages: 10002, totalItems: 10002 },
    }),
  },
  {
    name: "workato.recipes.list",
    position: "page",
    maximum: 10000,
    cursor: "nextPage",
    input: { per_page: 1 },
    options: { folderId: 2 },
    body: () => ({ items: [{ id: 1, name: "Report", folder_id: 2, running: true }] }),
  },
  {
    name: "salesforce-marketing-cloud.data-extension-rows.list",
    position: "page",
    maximum: 10000,
    cursor: "nextPage",
    input: {},
    options: {
      restOrigin: "https://example.rest.marketingcloudapis.com",
      dataExtensionId: id,
      customerKey: "report",
      fields: ["id"],
      pageSize: 1,
    },
    body: (page) => ({
      customObjectId: id,
      customObjectKey: "report",
      page,
      pageSize: 1,
      count: 10002,
      items: [{ keys: { id: "1" }, values: {} }],
    }),
  },
  {
    name: "salesforce-marketing-cloud.data-extensions.search",
    position: "page",
    maximum: 10000,
    cursor: "nextPage",
    input: { search: "Report", pageSize: 1 },
    options: { restOrigin: "https://example.rest.marketingcloudapis.com" },
    body: (page) => ({
      page,
      pageSize: 1,
      count: 10002,
      items: [{ id, key: "report", name: "Report" }],
    }),
  },
];
for (const fixture of cases)
  test(`${fixture.name} exposes local truncation and only reusable continuations`, async () => {
    const op = builtInProviders
      .flatMap((provider) => provider.operations)
      .find((operation) => operation.name === fixture.name)!;
    for (const position of [fixture.maximum - 1, fixture.maximum]) {
      const result = op.output.parse(
        await op.run({
          input: op.input.parse({ ...fixture.input, [fixture.position]: position }),
          options: op.options.parse(fixture.options),
          signal: AbortSignal.timeout(1000),
          upstream: {
            async request() {
              return {
                status: 200,
                headers: fixture.name.startsWith("postgrest")
                  ? [
                      ["content-range", `${position}-${position}/1000002`],
                      ["preference-applied", "count=exact"],
                    ]
                  : [],
                body: Readable.from([JSON.stringify(fixture.body(position))]),
              };
            },
          },
        }),
      ) as Record<string, unknown>;
      assert.equal(result.limitReached, position === fixture.maximum);
      assert.equal(result[fixture.cursor], position === fixture.maximum ? null : position + 1);
      if (result[fixture.cursor] !== null)
        assert.ok(
          op.input.safeParse({ ...fixture.input, [fixture.position]: result[fixture.cursor] })
            .success,
        );
    }
  });
