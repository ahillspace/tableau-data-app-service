import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/xero.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { xeroProvider } from "../src/extensions/xero/operations.ts";
import type { Outbound } from "../src/platform/outbound.ts";

const tenantId = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const operation = (name: string) => {
  const op = xeroProvider.operations.find((o) => o.name === `xero.${name}`);
  assert.ok(op);
  return op;
};
async function run(
  name: string,
  input: unknown,
  body: unknown,
  inspect?: (r: ProviderRequest) => void,
  status = 200,
  headers: [string, string][] = [],
) {
  const op = operation(name);
  let calls = 0;
  const options = op.options.parse(name === "connections.list" ? {} : { tenantId });
  const result = await op.run({
    input: op.input.parse(input),
    options,
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(request) {
        calls++;
        inspect?.(request);
        return { status, headers, body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  assert.equal(calls, 1);
  return result;
}
const reports = {
  Status: "OK",
  Reports: [
    {
      ReportID: "BalanceSheet",
      ReportName: "Balance Sheet",
      ReportTitles: ["Balance Sheet", "Example Company", "As at 31 October 2026"],
      Rows: [
        { RowType: "Header", Cells: [{ Value: "" }, { Value: "31 Oct 2026" }] },
        {
          RowType: "Section",
          Title: "Assets",
          Rows: [
            {
              RowType: "Row",
              Cells: [
                { Value: "Cash", Attributes: [{ Id: "account", Value: other }] },
                { Value: "-125.30" },
              ],
            },
            { RowType: "SummaryRow", Cells: [{ Value: "Total Assets" }, { Value: "-125.30" }] },
          ],
        },
      ],
    },
  ],
};
test("Xero installs granular report scopes and tenant-bound reporting schemas", () => {
  assert.equal(loadCatalog([template]).length, 1);
  assert.doesNotThrow(() => new Extensions({ providerPackages: [xeroProvider] }));
  assert.equal(xeroProvider.operations.length, 10);
  assert.deepEqual(template.definition.scopes, [
    "offline_access",
    "accounting.reports.balancesheet.read",
    "accounting.reports.profitandloss.read",
  ]);
  for (const op of xeroProvider.operations) assert.ok(op.input.safeParse(op.example).success);
  assert.equal(operation("reports.balance-sheet").options.safeParse({}).success, false);
  assert.equal(
    operation("reports.balance-sheet").input.safeParse({ date: "2026-10-31", tenantId: other })
      .success,
    false,
  );
  assert.equal(
    operation("reports.balance-sheet").input.safeParse({ date: "2026-10-31", periods: 12 }).success,
    false,
  );
});
test("Xero web OAuth and rotating refresh use Basic form exchange with mapped replacement and expiry", async () => {
  const definition = { id: "xero", ...template.definition } as unknown as ConnectionDefinition;
  assert.equal(definition.authentication.method, "authorization_code");
  if (definition.authentication.method !== "authorization_code") throw new Error("Expected OAuth");
  for (const refresh of [false, true]) {
    let calls = 0;
    const outbound = {
      async request(url: URL, request: { body: string; headers: [string, string][] }) {
        calls++;
        assert.equal(url.href, "https://identity.xero.com/connect/token");
        assert.equal(
          request.headers.find(([k]) => k === "authorization")?.[1],
          `Basic ${Buffer.from("YOUR_CLIENT_ID:synthetic-secret").toString("base64")}`,
        );
        const body = Object.fromEntries(new URLSearchParams(request.body));
        assert.equal(body.grant_type, refresh ? "refresh_token" : "authorization_code");
        assert.equal(body.client_id, undefined);
        if (refresh) assert.equal(body.refresh_token, "synthetic-old");
        return {
          status: 200,
          headers: [],
          body: Readable.from([
            JSON.stringify({
              access_token: "synthetic-access",
              refresh_token: "synthetic-new",
              expires_in: 1800,
            }),
          ]),
        };
      },
    } as unknown as Outbound;
    const now = new Date("2026-11-24T00:00:00Z");
    const result = await tokenRequest(
      outbound,
      definition,
      { clientSecret: "synthetic-secret" },
      refresh
        ? { grant_type: "refresh_token", refresh_token: "synthetic-old" }
        : {
            grant_type: "authorization_code",
            code: "synthetic-code",
            redirect_uri: "https://service.example/v1/oauth/callback",
          },
      refresh,
      now,
      AbortSignal.timeout(1000),
    );
    assert.equal(calls, 1);
    const read = readTokens(definition.authentication.response, result, now);
    assert.equal(read.kind, "ok");
    if (read.kind === "ok") {
      assert.equal(read.credential.refreshToken, "synthetic-new");
      assert.equal(read.credential.expiresAt, "2026-11-24T00:30:00.000Z");
    }
  }
  assert.equal(
    readTokens(
      definition.authentication.response,
      { status: 200, body: { access_token: "synthetic", expires_in: 1800 } },
      new Date(),
    ).kind,
    "error",
  );
});
test("Xero connection discovery lists consented tenants without selecting a financial tenant", async () => {
  const result = await run(
    "connections.list",
    {},
    [
      { id: other, tenantId, tenantName: "First", tenantType: "ORGANISATION" },
      { id: tenantId, tenantId: other, tenantName: "Second", tenantType: "ORGANISATION" },
    ],
    (r) => {
      assert.equal(r.host, "https://api.xero.com");
      assert.equal(r.path, "/connections");
      assert.equal(
        r.headers?.some(([k]) => k === "Xero-Tenant-Id"),
        false,
      );
    },
  );
  assert.equal((result as any).data.length, 2);
  assert.equal((result as any).tenantId, undefined);
});
test("Xero balance sheet keeps ordered report hierarchy and decimal strings with fixed tenant header", async () => {
  const result = await run(
    "reports.balance-sheet",
    { date: "2026-10-31", paymentsOnly: false, standardLayout: true },
    reports,
    (r) => {
      assert.equal(r.host, "https://api.xero.com");
      assert.equal(r.method, "GET");
      assert.equal(r.headers?.find(([k]) => k === "Xero-Tenant-Id")?.[1], tenantId);
      const u = new URL(r.path, "https://api.xero.com");
      assert.equal(u.pathname, "/api.xro/2.0/Reports/BalanceSheet");
      assert.equal(u.searchParams.get("paymentsOnly"), "false");
      assert.equal(u.searchParams.get("standardLayout"), "true");
    },
  );
  assert.equal((result as any).tenantId, tenantId);
  assert.equal((result as any).data.Reports[0].Rows[1].Rows[0].Cells[1].Value, "-125.30");
  assert.deepEqual((result as any).data.Reports[0].ReportTitles, reports.Reports[0]?.ReportTitles);
});
test("Xero P&L date and tracking inputs map only to documented query parameters", async () => {
  await run(
    "reports.profit-and-loss",
    {
      fromDate: "2026-10-01",
      toDate: "2026-10-31",
      trackingCategoryID: other,
      trackingOptionID: tenantId,
      timeframe: "MONTH",
      periods: 2,
    },
    reports,
    (r) => {
      const u = new URL(r.path, "https://api.xero.com");
      assert.equal(u.pathname, "/api.xro/2.0/Reports/ProfitAndLoss");
      assert.equal(u.searchParams.get("trackingOptionID"), tenantId);
      assert.equal(u.searchParams.get("fromDate"), "2026-10-01");
    },
  );
  assert.equal(
    operation("reports.profit-and-loss").input.safeParse({
      fromDate: "2026-11-01",
      toDate: "2026-10-01",
    }).success,
    false,
  );
});
test("Xero bounded invoice pages preserve amounts/currency and metadata while hiding line/contact/payment details", async () => {
  const result = await run(
    "invoices.list",
    {
      page: 2,
      pageSize: 25,
      IDs: [tenantId, other],
      Statuses: ["AUTHORISED"],
      modifiedSince: "2026-11-01T00:00:00Z",
    },
    {
      Status: "OK",
      Invoices: [
        {
          InvoiceID: tenantId,
          CurrencyCode: "NZD",
          Total: 100.25,
          AmountDue: 0,
          Contact: { ContactID: other, Name: "Customer", EmailAddress: "hidden" },
          LineItems: [{ Description: "hidden" }],
          Payments: [{ BankAccountNumber: "hidden" }],
          Url: "hidden",
        },
      ],
      pagination: { page: 2, pageSize: 25, pageCount: 3, itemCount: 60 },
      Warnings: [{ Message: "hidden" }],
    },
    (r) => {
      const u = new URL(r.path, "https://api.xero.com");
      assert.equal(u.searchParams.get("IDs"), `${tenantId},${other}`);
      assert.equal(u.searchParams.get("summaryOnly"), "true");
      assert.equal(u.searchParams.get("order"), "UpdatedDateUTC ASC");
      assert.equal(
        r.headers?.find(([k]) => k === "If-Modified-Since")?.[1],
        "2026-11-01T00:00:00.000Z",
      );
    },
  );
  assert.equal((result as any).outcome, "partial");
  assert.equal((result as any).data.Invoices[0].AmountDue, 0);
  assert.equal((result as any).data.pagination.pageCount, 3);
  assert.deepEqual((result as any).warnings, { count: 1, detailsOmitted: true });
  assert.ok(!JSON.stringify(result).includes("hidden"));
});
test("Xero chart/organisation projections and permission/rate/malformed failures avoid credential exposure or replay", async () => {
  const organisation = await run(
    "organisation.get",
    {},
    {
      Organisations: [
        {
          OrganisationID: tenantId,
          Name: "Business",
          BaseCurrency: "NZD",
          APIKey: "hidden",
          TaxNumber: "hidden",
          BankAccountNumber: "hidden",
        },
      ],
    },
  );
  assert.ok(!JSON.stringify(organisation).includes("hidden"));
  const accounts = await run(
    "accounts.list",
    {},
    {
      Accounts: [{ AccountID: tenantId, Code: "200", Name: "Sales", BankAccountNumber: "hidden" }],
    },
  );
  assert.ok(!JSON.stringify(accounts).includes("hidden"));
  await assert.rejects(
    run("reports.balance-sheet", { date: "2026-10-31" }, { message: "hidden" }, undefined, 403),
    { code: "xero-http-error", upstreamStatus: 403 },
  );
  await assert.rejects(run("accounts.list", {}, {}, undefined, 429, [["Retry-After", "24"]]), {
    code: "xero-rate-limited",
    retryAfterSeconds: 24,
  });
  await assert.rejects(run("reports.balance-sheet", { date: "2026-10-31" }, { Reports: "bad" }), {
    code: "xero-invalid-response",
  });
});

test("Xero settings validate envelope status while preserving resource statuses and warnings", async () => {
  for (const [name, key, records] of [
    [
      "organisation.get",
      "Organisations",
      [{ OrganisationID: tenantId, OrganisationStatus: "ACTIVE" }],
    ],
    ["accounts.list", "Accounts", [{ AccountID: tenantId, Status: "ARCHIVED" }]],
    [
      "tracking-categories.list",
      "TrackingCategories",
      [
        {
          TrackingCategoryID: tenantId,
          Status: "ARCHIVED",
          Options: [{ TrackingOptionID: other, Status: "ACTIVE" }],
        },
      ],
    ],
  ] as const) {
    for (const status of [{}, { Status: "OK" }]) {
      for (const items of [[], records]) {
        const result = (await run(name, {}, { ...status, [key]: items })) as any;
        assert.equal(result.outcome, "success");
        assert.deepEqual(result.data, { [key]: items });
        assert.ok(operation(name).output.safeParse(result).success);
      }
      const partial = (await run(
        name,
        {},
        { ...status, [key]: records, Warnings: [{ Message: "private" }] },
      )) as any;
      assert.equal(partial.outcome, "partial");
      assert.deepEqual(partial.data, { [key]: records });
      assert.deepEqual(partial.warnings, { count: 1, detailsOmitted: true });
      assert.doesNotMatch(JSON.stringify(partial), /private/);
    }
    for (const Status of ["ERROR", "", "ok", null, 42]) {
      for (const items of [[], records]) {
        await assert.rejects(run(name, {}, { Status, [key]: items }), {
          code: "xero-invalid-response",
        });
      }
    }
  }
});
