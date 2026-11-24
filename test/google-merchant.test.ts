import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { validateDefinition } from "../src/connections/validation.ts";
import { googleMerchantProvider } from "../src/extensions/google-merchant/operations.ts";

const product = {
  name: "accounts/123/products/en~US~sku1",
  offerId: "sku1",
  contentLanguage: "en",
  feedLabel: "US",
  versionNumber: "9007199254740993",
  productAttributes: {
    title: "Report product",
    price: { amountMicros: "123456789012345678", currencyCode: "USD" },
    description: "private",
    imageLink: "private",
    displayAddress: { city: "private" },
  },
  productStatus: {
    itemLevelIssues: [
      {
        code: "missing_value",
        severity: "DISAPPROVED",
        attribute: "brand",
        description: "private",
        detail: "private",
        documentation: "private",
      },
    ],
    destinationStatuses: [{ reportingContext: "SHOPPING_ADS", disapprovedCountries: ["US"] }],
  },
};
const performance = {
  productPerformanceView: {
    date: { year: 2026, month: 1, day: 1 },
    marketingMethod: "ORGANIC",
    clicks: "9007199254740993",
    impressions: "10000000000000000",
    clickThroughRate: 0.5,
    offerId: "omit",
  },
};
async function run(kind: string, body: unknown, input: object = {}, status = 200) {
  const op = googleMerchantProvider.operations.find((o) => o.name === `google-merchant.${kind}`)!;
  const requests: any[] = [];
  const result = await op.run({
    input: op.input.parse({ ...(op.example as object), ...input }),
    options: op.options.parse({ accountId: "123" }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
  return { result: result as any, requests };
}
test("Merchant stable product list preserves diagnostics, paging and monetary strings with privacy projection", async () => {
  const r = await run(
    "products.list",
    { products: [product], nextPageToken: "opaque+/=" },
    { pageSize: 1 },
  );
  assert.equal(r.requests[0].host, "https://merchantapi.googleapis.com/products/v1/accounts");
  assert.equal(r.requests[0].path, "/123/products?pageSize=1");
  assert.equal(r.result.nextPageToken, "opaque+/=");
  assert.equal(r.result.products[0].productAttributes.price.amountMicros, "123456789012345678");
  assert.equal(r.result.products[0].productStatus.itemLevelIssues[0].code, "missing_value");
  assert.doesNotMatch(
    JSON.stringify(r.result),
    /private|description|imageLink|displayAddress|documentation/,
  );
  await assert.rejects(
    run("products.list", { products: [{ ...product, name: "accounts/999/products/wrong" }] }),
  );
  await assert.rejects(run("products.list", { nextPageToken: "same" }, { pageToken: "same" }));
  await assert.rejects(run("products.list", {}, {}, 429));
});
test("Merchant product get always base64url encodes language/feed/offer ID with slashes and tildes", async () => {
  const r = await run("products.get", { ...product, offerId: "sku/~%" }, { offerId: "sku/~%" });
  const segment = r.requests[0].path.split("/").at(-1)!;
  assert.equal(Buffer.from(segment, "base64url").toString(), "en~US~sku/~%");
  assert.doesNotMatch(segment, /[~/%=]/);
  assert.equal(r.result.product.offerId, "sku/~%");
  await assert.rejects(run("products.get", { ...product, offerId: "other" }));
});
test("Merchant fixed performance query is account/country/method bound and preserves int64 metrics", async () => {
  const r = await run(
    "performance.daily",
    { results: [performance], nextPageToken: "next" },
    { pageSize: 1, pageToken: "old" },
  );
  assert.equal(r.requests[0].path, "/123/reports:search");
  assert.equal(r.requests[0].method, "POST");
  const body = JSON.parse(r.requests[0].body);
  assert.equal(
    body.query,
    "SELECT date, marketing_method, clicks, impressions, click_through_rate FROM product_performance_view WHERE date BETWEEN '2026-01-01' AND '2026-01-07' AND marketing_method = 'ORGANIC' AND customer_country_code = 'US' ORDER BY date ASC",
  );
  assert.equal(body.pageToken, "old");
  assert.equal(r.result.results[0].productPerformanceView.clicks, "9007199254740993");
  assert.doesNotMatch(JSON.stringify(r.result), /offerId/);
  await assert.rejects(
    run("performance.daily", {
      results: [
        {
          productPerformanceView: { ...performance.productPerformanceView, marketingMethod: "ADS" },
        },
      ],
    }),
  );
  await assert.rejects(run("performance.daily", {}, { to: "2026-03-01" }));
});
test("Merchant OAuth and service account templates require content scope and only stable API bases", () => {
  for (const kind of ["oauth", "service-account"]) {
    const t = JSON.parse(
      readFileSync(
        new URL(`../src/catalog/templates/google-merchant-${kind}.json`, import.meta.url),
        "utf8",
      ),
    );
    assert.deepEqual(
      validateDefinition({ ...t.definition, id: t.id }, { siteIds: new Set() }).errors,
      [],
    );
    assert.deepEqual(t.definition.scopes, ["https://www.googleapis.com/auth/content"]);
    assert.equal(t.definition.apiHosts.length, 2);
    assert.equal(t.definition.credentialPlacement.kind, "bearer");
    assert.doesNotMatch(JSON.stringify(t.definition.apiHosts), /shoppingcontent|v1beta|v1alpha/);
  }
});
