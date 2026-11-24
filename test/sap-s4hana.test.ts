import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { saps4hanaProvider } from "../src/extensions/sap-s4hana/operations.ts";

const partner = {
  BusinessPartner: "1000",
  BusinessPartnerCategory: "2",
  BusinessPartnerGrouping: "0001",
  BusinessPartnerIsBlocked: false,
  IsMarkedForArchiving: false,
  FirstName: "omit",
  BusinessPartnerFullName: "omit",
};
const sales = {
  SalesOrder: "100",
  SalesOrderType: "OR",
  SalesOrganization: "1010",
  DistributionChannel: "10",
  OrganizationDivision: "00",
  TotalNetAmount: "123456789.123456789",
  TransactionCurrency: "EUR",
  CreationDate: "/Date(1735689600000)/",
  LastChangeDateTime: null,
  OverallSDProcessStatus: "A",
  SoldToParty: "omit",
};
async function call(n: number, body: unknown, status = 200, skip = 0) {
  const op = saps4hanaProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse({ top: 2, skip }),
    options: op.options.parse({ tenantOrigin: "https://tenant.fixture.invalid" }),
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
test("SAP exact service placeholders, sealed Basic pair and two fixed projections with client paging", async () => {
  new Extensions({ providerPackages: [saps4hanaProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/sap-s4hana.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.apiHosts.length, 2);
  const r = { target: "/A_BusinessPartner", headers: [] as [string, string][] };
  placeCredential(r, t.definition.credentialPlacement, {
    input: { kind: "basic", username: "fixture-user", password: "fixture-pass" },
  });
  assert.equal(
    r.headers[0]?.[1],
    `Basic ${Buffer.from("fixture-user:fixture-pass").toString("base64")}`,
  );
  for (let n = 0; n < 2; n++) {
    const { output, request } = await call(n, {
      d: { results: [n ? sales : partner], __next: "https://untrusted.test/path", __count: "3" },
    });
    assert.equal(request?.method, "GET");
    assert.ok(request?.host?.startsWith("https://tenant.fixture.invalid/sap/opu/odata/sap/API_"));
    const q = new URL(request!.path, request!.host).searchParams;
    assert.equal(q.get("$skip"), "0");
    assert.equal(q.get("$top"), "2");
    assert.equal(q.has("$inlinecount"), false);
    assert.ok(!q.get("$select")?.includes("FirstName"));
    assert.equal((output as { nextSkip: number }).nextSkip, 1);
    assert.ok(!JSON.stringify(output).includes("untrusted.test"));
    assert.ok(!JSON.stringify(output).includes("omit"));
    if (n) assert.ok(JSON.stringify(output).includes("123456789.123456789"));
  }
  const end = await call(0, { d: { results: [] } }, 200, 3);
  assert.equal((end.output as { nextSkip: null }).nextSkip, null);
});
test("SAP malformed decimal, unsafe host/limits, HTTP errors stay visible", async () => {
  await assert.rejects(call(1, { d: { results: [{ ...sales, TotalNetAmount: 12.3 }] } }), {
    code: "provider-invalid-response",
  });
  assert.throws(() =>
    saps4hanaProvider.operations[0]!.options.parse({
      tenantOrigin: "https://tenant.fixture.invalid/path",
    }),
  );
  assert.throws(() => saps4hanaProvider.operations[0]!.input.parse({ top: 101 }));
  await assert.rejects(call(0, { error: { message: "failure" } }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call(0, {}, 429), { code: "provider-rate-limited" });
});
