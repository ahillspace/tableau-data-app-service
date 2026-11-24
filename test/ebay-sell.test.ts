import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { validateDefinition } from "../src/connections/validation.ts";
import { ebaySellProvider } from "../src/extensions/ebay-sell/operations.ts";

const item = {
  sku: "sku1",
  condition: "NEW",
  product: { title: "Report product", description: "private", imageUrls: ["private"] },
  availability: {
    shipToLocationAvailability: {
      quantity: 4,
      availabilityDistributions: [{ merchantLocationKey: "private" }],
    },
  },
};
const report = {
  header: {
    dimensionKeys: [{ key: "DAY" }],
    metrics: [
      { key: "TOTAL_IMPRESSION_TOTAL" },
      { key: "LISTING_VIEWS_TOTAL" },
      { key: "TRANSACTION" },
    ],
  },
  records: [
    {
      dimensionValues: [{ value: "20260101", applicable: true }],
      metricValues: [
        { value: 10, applicable: true },
        { value: 3, applicable: true },
        { value: 0, applicable: false },
      ],
    },
  ],
  warnings: [{ errorId: 1, message: "private" }],
};
async function run(
  kind: string,
  body: unknown = {
    inventoryItems: [item],
    total: 10,
    size: 10,
    next: "https://api.ebay.com/sell/inventory/v1/inventory_item?offset=1&limit=1",
  },
  input: object = {},
  sellerId = "seller1",
  status = 200,
) {
  const op = ebaySellProvider.operations.find((o) => o.name === `ebay-sell.${kind}`)!;
  const requests: any[] = [];
  const result = await op.run({
    input: op.input.parse({ ...(op.example as object), ...input }),
    options: op.options.parse({ sellerId: "seller1" }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return {
          status: requests.length === 1 ? 200 : status,
          headers: [],
          body: Readable.from([
            JSON.stringify(
              requests.length === 1
                ? { userId: sellerId, username: "private", individualAccount: { email: "private" } }
                : body,
            ),
          ]),
        };
      },
    },
  });
  return { result: result as any, requests };
}
test("eBay verifies immutable owner before inventory and projects private seller content", async () => {
  const r = await run("inventory.list", undefined, { limit: 1 });
  assert.equal(r.requests[0].host, "https://apiz.ebay.com/commerce/identity/v1/user");
  assert.equal(r.requests[0].path, "/");
  assert.equal(r.requests[1].path, "?limit=1&offset=0");
  assert.equal(r.result.nextOffset, 1);
  assert.equal(r.result.size, 10);
  assert.equal(r.result.items[0].availability.shipToLocationAvailability.quantity, 4);
  assert.doesNotMatch(JSON.stringify(r.result), /private|username|email|description|imageUrls/);
  await assert.rejects(run("inventory.list", undefined, {}, "other"));
  await assert.rejects(
    run(
      "inventory.list",
      { inventoryItems: [item], next: "https://evil.invalid/?offset=1&limit=1" },
      { limit: 1 },
    ),
  );
  await assert.rejects(run("inventory.list", {}, {}, "seller1", 429));
});
test("eBay inventory SKU is one encoded segment and traffic is fixed daily US metrics", async () => {
  const i = await run("inventory.get", item, { sku: "a/b ?" });
  assert.equal(i.requests[1].path, "/a%2Fb%20%3F");
  assert.equal(i.result.item.sku, "a/b ?");
  const r = await run("traffic.daily", report);
  const q = new URLSearchParams(r.requests[1].path.slice(1));
  assert.equal(q.get("dimension"), "DAY");
  assert.equal(q.get("filter"), "marketplace_ids:{EBAY_US},date_range:[20260101..20260107]");
  assert.equal(r.result.report.records[0].metricValues[2].applicable, false);
  assert.doesNotMatch(JSON.stringify(r.result), /private/);
  await assert.rejects(run("traffic.daily", report, { to: "2026-02-01" }));
});
test("eBay imported seller token preset has scoped consent and no application grant", () => {
  for (const name of ["ebay-sell", "ebay-sell-oauth"]) {
    const t = JSON.parse(
      readFileSync(new URL(`../src/catalog/templates/${name}.json`, import.meta.url), "utf8"),
    );
    assert.deepEqual(
      validateDefinition({ ...t.definition, id: t.id }, { siteIds: new Set() }).errors,
      [],
    );
    assert.equal(t.definition.ownership, "personal");
    assert.equal(t.definition.credentialPlacement.kind, "bearer");
    assert.ok(
      t.definition.scopes.includes(
        "https://api.ebay.com/oauth/api_scope/commerce.identity.readonly",
      ),
    );
    if (name.endsWith("oauth")) {
      assert.equal(t.definition.authentication.pkce, "none");
      assert.equal(t.definition.authentication.ebayRuName, "YOUR_REGISTERED_RUNAME");
      assert.equal(t.definition.authentication.clientAuthentication.method, "client_secret_basic");
    }
  }
});
