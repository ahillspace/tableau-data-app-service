import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import { openfemaProvider } from "../src/extensions/openfema/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const declaration = {
  id: "row",
  disasterNumber: 4853,
  state: "AK",
  declarationType: "DR",
  declarationDate: "2025-01-01",
  declarationTitle: "Storm",
  incidentType: "Severe Storm",
  incidentBeginDate: "2024-08-16",
  incidentEndDate: null,
  designatedArea: "Area",
  fipsStateCode: "02",
  fipsCountyCode: "000",
  ihProgramDeclared: false,
  iaProgramDeclared: false,
  paProgramDeclared: true,
  hmProgramDeclared: true,
};
const project = {
  disasterNumber: 4853,
  pwNumber: 13,
  gmProjectId: 824112,
  damageCategoryCode: "E",
  damageCategoryDescrip: "Buildings",
  projectStatus: "Eligible",
  projectProcessStep: "Obligated",
  projectSize: "Small",
  stateAbbreviation: "AK",
  county: "Statewide",
  projectAmount: 39285.92,
  federalShareObligated: 29464.44,
  totalObligated: 29464.44,
  mitigationAmount: 0,
  firstObligationDate: "2025-10-22",
  lastObligationDate: "2025-10-22",
  lastRefresh: "2026-07-23",
  applicationTitle: "omit source free text",
  applicantName: "omit contact",
};
async function call(n: number, body: unknown, status = 200) {
  const op = openfemaProvider.operations[n]!;
  let request: ProviderRequest | undefined;
  const output = await op.run({
    input: op.input.parse(op.example),
    options: {},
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
test("OpenFEMA anonymous template, two current v2 paths and bounded paging/count context", async () => {
  new Extensions({ providerPackages: [openfemaProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/openfema.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  for (let n = 0; n < 2; n++) {
    const entity = n ? "PublicAssistanceFundedProjectsDetails" : "DisasterDeclarationsSummaries";
    const { output, request } = await call(n, {
      metadata: {
        skip: 0,
        top: 1,
        count: 2,
        rundate: "time",
        entityname: entity,
        version: "v2",
        url: "https://untrusted.test",
      },
      [entity]: [n ? project : declaration],
    });
    const q = new URL(request!.path, request!.host).searchParams;
    assert.equal(q.get("$inlinecount"), "allpages");
    assert.equal(q.get("$top"), "1");
    assert.equal((output as { nextSkip: number }).nextSkip, 1);
    assert.ok(!JSON.stringify(output).includes("untrusted.test"));
    assert.ok(!JSON.stringify(output).includes("omit contact"));
    assert.ok(!q.get("$select")?.includes("applicantName"));
  }
});
test("OpenFEMA input/envelope context and rate errors remain visible", async () => {
  assert.throws(() =>
    openfemaProvider.operations[0]!.input.parse({
      fromDate: "2025-01-01",
      beforeDate: "2025-02-01",
      state: "AK' or x",
    }),
  );
  await assert.rejects(call(0, { metadata: {}, DisasterDeclarationsSummaries: [] }), {
    code: "provider-invalid-response",
  });
  await assert.rejects(call(0, {}, 429), { code: "provider-rate-limited" });
});
