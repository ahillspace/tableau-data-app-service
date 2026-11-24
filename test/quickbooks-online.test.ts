import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import prod from "../src/catalog/templates/quickbooks-online.json" with { type: "json" };
import sandbox from "../src/catalog/templates/quickbooks-online-sandbox.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { readTokens, tokenRequest } from "../src/connections/protocol.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { quickBooksOnlineProvider } from "../src/extensions/quickbooks-online/operations.ts";
import type { Outbound } from "../src/platform/outbound.ts";

const realmId = "1234567890123456789";
const operation = (name: string) => {
  const op = quickBooksOnlineProvider.operations.find(
    (o) => o.name === `quickbooks-online.${name}`,
  );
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
  const result = await op.run({
    input: op.input.parse(input),
    options: op.options.parse({ realmId, environment: "sandbox" }),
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
const report = {
  Header: {
    Time: "2026-11-24T00:00:00-08:00",
    ReportName: "ProfitAndLoss",
    ReportBasis: "Accrual",
    StartPeriod: "2026-10-01",
    EndPeriod: "2026-10-31",
    Currency: "USD",
    Option: [{ Name: "NoReportData", Value: "false" }],
  },
  Columns: {
    Column: [
      { ColTitle: "", ColType: "Account" },
      { ColTitle: "Oct 2026", ColType: "Money", MetaData: [{ Name: "ColKey", Value: "total" }] },
    ],
  },
  Rows: {
    Row: [
      {
        type: "Section",
        group: "Income",
        Header: { ColData: [{ value: "Income" }, { value: "" }] },
        Rows: {
          Row: [{ type: "Data", ColData: [{ value: "Services", id: "12" }, { value: "-125.30" }] }],
        },
        Summary: { ColData: [{ value: "Total Income" }, { value: "-125.30" }] },
      },
    ],
  },
};
test("QuickBooks Online installs distinct sandbox/production OAuth templates and fixed-realm read options", () => {
  assert.equal(loadCatalog([prod, sandbox]).length, 2);
  assert.doesNotThrow(() => new Extensions({ providerPackages: [quickBooksOnlineProvider] }));
  assert.equal(quickBooksOnlineProvider.operations.length, 10);
  assert.deepEqual(prod.definition.scopes, ["com.intuit.quickbooks.accounting"]);
  for (const op of quickBooksOnlineProvider.operations) {
    assert.ok(op.input.safeParse(op.example).success);
    assert.equal(op.options.safeParse({}).success, false);
    assert.equal(
      op.input.safeParse({ ...(op.example as object), realmId: "other" }).success,
      false,
    );
  }
  assert.equal(
    operation("accounts.list").input.safeParse({ query: "SELECT * FROM Customer" }).success,
    false,
  );
  assert.equal(
    operation("reports.profit-and-loss").input.safeParse({
      start_date: "2026-10-01",
      end_date: "2026-10-31",
      accounting_method: "Other",
    }).success,
    false,
  );
});
test("QuickBooks OAuth/refresh Basic form requests map newest token pair and one-hour access expiry", async () => {
  const definition = { id: "qbo", ...prod.definition } as unknown as ConnectionDefinition;
  assert.equal(definition.authentication.method, "authorization_code");
  if (definition.authentication.method !== "authorization_code") throw new Error("Expected OAuth");
  for (const refresh of [false, true]) {
    let calls = 0;
    const outbound = {
      async request(url: URL, request: { body: string; headers: [string, string][] }) {
        calls++;
        assert.equal(url.href, "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer");
        assert.equal(
          request.headers.find(([k]) => k === "authorization")?.[1],
          `Basic ${Buffer.from("YOUR_CLIENT_ID:synthetic-secret").toString("base64")}`,
        );
        const body = Object.fromEntries(new URLSearchParams(request.body));
        assert.equal(body.grant_type, refresh ? "refresh_token" : "authorization_code");
        assert.equal(body.realmId, undefined);
        return {
          status: 200,
          headers: [],
          body: Readable.from([
            JSON.stringify({
              access_token: "synthetic-access",
              refresh_token: "synthetic-latest",
              expires_in: 3600,
              x_refresh_token_expires_in: 8726400,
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
      assert.equal(read.credential.refreshToken, "synthetic-latest");
      assert.equal(read.credential.expiresAt, "2026-11-24T01:00:00.000Z");
    }
  }
});
test("QuickBooks profit/loss pins sandbox company/minor version and keeps ordered numeric-text report hierarchy", async () => {
  const result = await run(
    "reports.profit-and-loss",
    {
      start_date: "2026-10-01",
      end_date: "2026-10-31",
      accounting_method: "Accrual",
      summarize_column_by: "Month",
    },
    report,
    (r) => {
      assert.equal(r.host, "https://sandbox-quickbooks.api.intuit.com");
      assert.equal(r.method, "GET");
      const u = new URL(r.path, "https://example.com");
      assert.equal(u.pathname, `/v3/company/${realmId}/reports/ProfitAndLoss`);
      assert.equal(u.searchParams.get("minorversion"), "75");
      assert.equal(u.searchParams.get("accounting_method"), "Accrual");
      assert.equal(u.searchParams.get("summarize_column_by"), "Month");
      assert.equal(r.headers?.find(([k]) => k === "accept")?.[1], "application/json");
    },
  );
  assert.equal((result as any).realmId, realmId);
  assert.equal((result as any).data.Header.Currency, "USD");
  assert.equal((result as any).data.Rows.Row[0].Rows.Row[0].ColData[1].value, "-125.30");
});
test("QuickBooks balance sheet and explicit no-data report remain distinct from provider faults", async () => {
  const empty = {
    Header: {
      ReportName: "BalanceSheet",
      Currency: "USD",
      Option: [{ Name: "NoReportData", Value: "true" }],
    },
    Columns: { Column: [] },
  };
  const result = await run(
    "reports.balance-sheet",
    { end_date: "2026-10-31", accounting_method: "Cash" },
    empty,
    (r) =>
      assert.match(
        r.path,
        /\/reports\/BalanceSheet\?minorversion=75&end_date=2026-10-31&accounting_method=Cash$/,
      ),
  );
  assert.equal((result as any).data.Rows, undefined);
  assert.equal((result as any).data.Header.Option[0].Value, "true");
  await assert.rejects(
    run("reports.balance-sheet", { end_date: "2026-10-31", accounting_method: "Cash" }, report),
    { code: "quickbooks-online-invalid-response" },
  );
  await assert.rejects(
    run(
      "reports.balance-sheet",
      { end_date: "2026-10-31", accounting_method: "Cash" },
      { Fault: { Error: [{ Message: "hidden" }] } },
    ),
    { code: "quickbooks-online-fault" },
  );
});
test("QuickBooks entity paging generates only bounded SQL and preserves returned versus requested counts", async () => {
  const result = await run(
    "accounts.list",
    { active: "all", startPosition: 101, maxResults: 100, updatedSince: "2026-11-01T00:00:00Z" },
    {
      QueryResponse: {
        Account: [
          {
            Id: "12",
            Name: "Sales",
            AccountType: "Income",
            CurrencyRef: { value: "USD" },
            CurrentBalance: 125.3,
            AcctNum: "hidden",
            BankAccountNum: "hidden",
          },
        ],
        startPosition: 101,
        maxResults: 1,
      },
      time: "2026-11-24T00:00:00Z",
    },
    (r) => {
      const u = new URL(r.path, "https://example.com");
      assert.equal(u.pathname, `/v3/company/${realmId}/query`);
      assert.equal(
        u.searchParams.get("query"),
        "SELECT * FROM Account WHERE Active IN (true, false) AND Metadata.LastUpdatedTime >= '2026-11-01T00:00:00Z' STARTPOSITION 101 MAXRESULTS 100",
      );
    },
  );
  assert.deepEqual((result as any).data.pagination, {
    startPosition: 101,
    requestedMaxResults: 100,
    maxResults: 1,
    returnedCount: 1,
  });
  assert.equal((result as any).data.records[0].CurrencyRef.value, "USD");
  assert.ok(!JSON.stringify(result).includes("hidden"));
  assert.equal(
    operation("accounts.list").input.safeParse({ updatedSince: "2026-11-01' OR 1=1" }).success,
    false,
  );
  assert.equal(operation("accounts.list").input.safeParse({ maxResults: 1001 }).success, false);
});
test("QuickBooks invoice/bill metadata queries and reads keep identities/amounts without payment links or lines", async () => {
  for (const resource of ["invoices", "bills"]) {
    const entity = resource === "invoices" ? "Invoice" : "Bill";
    const row = {
      Id: "20",
      DocNumber: "INV-20",
      TotalAmt: 100.25,
      Balance: 0,
      CurrencyRef: { value: "USD" },
      CustomerRef: { value: "2", name: "Customer" },
      Line: [{ Description: "hidden" }],
      InvoiceLink: "hidden",
      BillEmail: { Address: "hidden" },
      PaymentMethodRef: { value: "hidden" },
    };
    const listed = await run(
      `${resource}.list`,
      { txnDateFrom: "2026-10-01", txnDateTo: "2026-10-31" },
      { QueryResponse: { [entity]: [row] } },
      (r) => {
        const u = new URL(r.path, "https://example.com");
        assert.equal(
          u.searchParams.get("query"),
          `SELECT * FROM ${entity} WHERE TxnDate >= '2026-10-01' AND TxnDate <= '2026-10-31' STARTPOSITION 1 MAXRESULTS 100`,
        );
      },
    );
    assert.equal((listed as any).data.records[0].Balance, 0);
    assert.ok(!JSON.stringify(listed).includes("hidden"));
    const got = await run(`${resource}.get`, { id: "20" }, { [entity]: row });
    assert.ok(!JSON.stringify(got).includes("hidden"));
  }
});
test("QuickBooks company/party metadata excludes tax identifiers, contact details and arbitrary returned fields", async () => {
  const company = await run(
    "company.get",
    {},
    {
      CompanyInfo: {
        Id: realmId,
        CompanyName: "Business",
        DefaultTimeZone: "America/Los_Angeles",
        EmployerId: "hidden",
        CompanyAddr: { Line1: "hidden" },
      },
      time: "2026-11-24T00:00:00Z",
    },
    (r) => assert.equal(r.path, `/v3/company/${realmId}/companyinfo/${realmId}?minorversion=75`),
  );
  assert.ok(!JSON.stringify(company).includes("hidden"));
  for (const name of ["customers.list", "vendors.list"]) {
    const entity = name.startsWith("customers") ? "Customer" : "Vendor";
    const result = await run(
      name,
      {},
      {
        QueryResponse: {
          [entity]: [
            {
              Id: "1",
              DisplayName: "Business",
              Balance: 5,
              PrimaryEmailAddr: { Address: "hidden" },
              TaxIdentifier: "hidden",
            },
          ],
        },
      },
    );
    assert.ok(!JSON.stringify(result).includes("hidden"));
  }
});
test("QuickBooks empty query, nested faults, permission and rate outcomes never fabricate or replay results", async () => {
  assert.deepEqual(
    ((await run("invoices.list", {}, { QueryResponse: {} })) as any).data.records,
    [],
  );
  await assert.rejects(
    run("invoices.list", {}, { QueryResponse: { Fault: { Error: [{ Detail: "hidden" }] } } }),
    { code: "quickbooks-online-fault" },
  );
  await assert.rejects(run("accounts.list", {}, { QueryResponse: { Customer: [] } }), {
    code: "quickbooks-online-invalid-response",
  });
  await assert.rejects(
    run("company.get", {}, { Fault: { Error: [{ Detail: "hidden" }] } }, undefined, 403),
    { code: "quickbooks-online-http-error", upstreamStatus: 403 },
  );
  await assert.rejects(run("company.get", {}, {}, undefined, 429), {
    code: "quickbooks-online-rate-limited",
    retryAfterSeconds: 60,
  });
  await assert.rejects(run("company.get", {}, {}, undefined, 429, [["Retry-After", "120"]]), {
    code: "quickbooks-online-rate-limited",
    retryAfterSeconds: 120,
  });
});
