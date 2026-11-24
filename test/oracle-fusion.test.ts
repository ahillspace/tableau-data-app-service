import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import {
  oracleFusionResourceVersion,
  oraclefusionProvider,
} from "../src/extensions/oracle-fusion/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const ap = {
  InvoiceId: 300100552587636,
  InvoiceNumber: "INV1",
  InvoiceDate: "2025-01-01",
  InvoiceCurrency: "USD",
  InvoiceAmount: 123.45,
  AmountPaid: null,
  PaidStatus: "Unpaid",
  ValidationStatus: "Validated",
  BusinessUnit: "Unit",
  LastUpdateDate: "2025-01-01T12:00:00Z",
  BankAccount: "omit",
  Supplier: "omit",
};
const ar = {
  CustomerTransactionId: 300100552587636,
  TransactionNumber: "AR1",
  TransactionDate: "2025-01-01",
  InvoiceCurrencyCode: "USD",
  EnteredAmount: 123.45,
  InvoiceBalanceAmount: 100.25,
  InvoiceStatus: "Complete",
  BusinessUnit: "Unit",
  LastUpdateDate: "2025-01-01T12:00:00Z",
  BillToCustomerName: "omit",
};
async function call(n: number, body: unknown, status = 200) {
  const op = oraclefusionProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(op.example),
    options: op.options.parse({
      apiBase: `https://tenant.fixture.invalid/fscmRestApi/resources/${oracleFusionResourceVersion}`,
    }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        request = r;
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  op.output.parse(output);
  return { output, request };
}
test("Oracle exact version placeholder/Basic pair and AP/AR fields/date filters/numeric paging", async () => {
  new Extensions({ providerPackages: [oraclefusionProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/oracle-fusion.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const r = { target: "/invoices", headers: [] as [string, string][] };
  placeCredential(r, t.definition.credentialPlacement, {
    input: { kind: "basic", username: "fixture-user", password: "fixture-pass" },
  });
  assert.equal(
    r.headers[0]?.[1],
    `Basic ${Buffer.from("fixture-user:fixture-pass").toString("base64")}`,
  );
  for (let n = 0; n < 2; n++) {
    const { output, request } = await call(n, {
      items: [n ? ar : ap],
      count: 1,
      limit: 20,
      offset: 0,
      hasMore: true,
      links: [{ href: "https://untrusted.test" }],
    });
    assert.equal(request?.method, "GET");
    assert.equal(request?.path.split("?")[0], n ? "/receivablesInvoices" : "/invoices");
    const q = new URL(request!.path, request!.host).searchParams;
    assert.equal(q.get("onlyData"), "true");
    assert.ok(q.get("q")?.includes(n ? "TransactionDate>=" : "InvoiceDate>="));
    assert.ok(!q.get("fields")?.includes("BankAccount"));
    assert.equal((output as { nextOffset: number }).nextOffset, 1);
    assert.ok(!JSON.stringify(output).includes("omit"));
    assert.ok(!JSON.stringify(output).includes("untrusted.test"));
    assert.ok(JSON.stringify(output).includes("123.45"));
  }
});
test("Oracle rejects inconsistent continuation, unsafe IDs, long windows and HTTP errors", async () => {
  await assert.rejects(call(0, { items: [], count: 0, limit: 20, offset: 0, hasMore: true }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(
    call(0, {
      items: [{ ...ap, InvoiceId: 9007199254740992 }],
      count: 1,
      limit: 20,
      offset: 0,
      hasMore: false,
    }),
    { code: "provider-invalid-response" },
  );
  assert.throws(() =>
    oraclefusionProvider.operations[0]!.input.parse({
      fromDate: "2020-01-01",
      untilDate: "2025-01-01",
    }),
  );
  await assert.rejects(call(0, {}, 429), { code: "provider-rate-limited" });
});
