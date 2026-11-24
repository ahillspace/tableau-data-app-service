import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import type { ConnectionDefinition } from "../src/connections/types.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { linkedinMarketingProvider } from "../src/extensions/linkedin-marketing/operations.ts";
import { destination } from "../src/router/router.ts";

const template = JSON.parse(
  readFileSync(
    new URL("../src/catalog/templates/linkedin-marketing-oauth.json", import.meta.url),
    "utf8",
  ),
);
const checked = validateDefinition(
  { ...template.definition, id: "linkedin-fixture" },
  { siteIds: new Set() },
);
assert.deepEqual(checked.errors, []);
const definition = { ...checked.definition, version: 1, generation: 1 } as ConnectionDefinition;
const registry = new Extensions({ providerPackages: [linkedinMarketingProvider] });
const options = { accountUrn: "urn:li:sponsoredAccount:123" };
const range = { start: { year: 2026, month: 10, day: 1 }, end: { year: 2026, month: 10, day: 31 } };
const row = {
  pivotValues: [options.accountUrn],
  dateRange: range,
  impressions: 100,
  clicks: 10,
  costInLocalCurrency: "123456789.123456789",
};
const response = (body: unknown, status = 200) => ({
  status,
  headers: [] as [string, string][],
  body: Readable.from([JSON.stringify(body)]),
});
for (const descriptor of linkedinMarketingProvider.operations)
  test(`${descriptor.name} real registered template wire`, async () => {
    const resolved = registry.resolve(
      descriptor.name,
      { contractMajor: 1, enabled: true, options },
      definition,
    );
    assert.ok(resolved.ready);
    const op = resolved.installed.operation;
    const pivot = descriptor.name.includes("accounts")
      ? "Account"
      : descriptor.name.includes("campaigns")
        ? "Campaign"
        : "Creative";
    const value = await op.run({
      input: op.input.parse(op.example),
      options: op.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(req) {
          assert.equal(req.host, "https://api.linkedin.com/rest");
          assert.equal(req.method, "GET");
          assert.ok(req.path.includes("accounts=List(urn%3Ali%3AsponsoredAccount%3A123)"));
          assert.ok(
            req.path.includes(
              "dateRange=(start:(year:2026,month:10,day:1),end:(year:2026,month:10,day:31))",
            ),
          );
          assert.equal(
            destination(definition, req.path, req.host).url.pathname,
            "/rest/adAnalytics",
          );
          assert.equal(req.headers?.find(([k]) => k === "Linkedin-Version")?.[1], "202611");
          assert.equal(req.headers?.find(([k]) => k === "X-Restli-Protocol-Version")?.[1], "2.0.0");
          return response({
            elements: [
              { ...row, pivotValues: [`urn:li:sponsored${pivot}:123`], member: "private" },
            ],
            paging: { links: [{ href: "https://evil.invalid" }] },
          });
        },
      },
    });
    op.output.parse(value);
    assert.ok(!JSON.stringify(value).includes("private"));
    assert.ok(!JSON.stringify(value).includes("evil"));
  });
const op = linkedinMarketingProvider.operations[0]!;
const run = (body: unknown, status = 200) =>
  op.run({
    input: op.input.parse(op.example),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request() {
        return response(body, status);
      },
    },
  });
test("empty reporting is ambiguous and provider cap is explicit", async () => {
  const empty = op.output.parse(await run({ elements: [] })) as { warnings: string[] };
  assert.deepEqual(empty.warnings, ["empty-no-activity-or-no-access"]);
  const full = op.output.parse(await run({ elements: Array(15000).fill(row) })) as {
    outcome: string;
    warnings: string[];
  };
  assert.equal(full.outcome, "possibly-truncated");
  assert.deepEqual(full.warnings, ["provider-element-cap-reached"]);
});
test("wrong account, error envelopes, malformed counts and excess rows fail", async () => {
  for (const body of [
    { elements: [{ ...row, pivotValues: ["urn:li:sponsoredAccount:999"] }] },
    { error: "secret" },
    { elements: [{ ...row, impressions: 9007199254740992 }] },
    { elements: Array(15001).fill(row) },
  ])
    await assert.rejects(() => run(body));
  await assert.rejects(() => run({ message: "secret" }, 403));
  await assert.rejects(() => run({}, 429));
});
test("no account override, arbitrary pivot or fake cursor; OAuth authority fixed", () => {
  for (const input of [
    { ...(op.example as object), accountUrn: "urn:li:sponsoredAccount:999" },
    { ...(op.example as object), pivot: "MEMBER_COUNTRY" },
    { ...(op.example as object), start: 10 },
  ])
    assert.equal(op.input.safeParse(input).success, false);
  assert.equal(op.options.safeParse({}).success, false);
  assert.equal(op.options.safeParse({ ...options, accessToken: "secret" }).success, false);
  assert.deepEqual(template.definition.scopes, ["r_ads_reporting"]);
  assert.equal(template.definition.authentication.pkce, "none");
  assert.equal(
    template.definition.authentication.clientAuthentication.method,
    "client_secret_post",
  );
});
