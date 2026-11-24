import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/aws-cost-explorer.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { costExplorerProvider } from "../src/extensions/aws-cost-explorer/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const linkedAccountId = "123456789012";
const timePeriod = { Start: "2026-10-01", End: "2026-11-01" };
const op = (name: string) =>
  costExplorerProvider.operations.find((o) => o.name === `aws-cost-explorer.${name}`)!;
async function run(
  name: string,
  input: unknown,
  body: unknown,
  inspect?: (r: ProviderRequest) => void,
  status = 200,
  headers: [string, string][] = [],
) {
  const operation = op(name);
  let calls = 0;
  try {
    return await operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse({ linkedAccountId }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(r) {
          calls++;
          inspect?.(r);
          return { status, headers, body: Readable.from([JSON.stringify(body)]) };
        },
      },
    });
  } finally {
    assert.equal(calls, 1);
  }
}
const costInput = { timePeriod, granularity: "MONTHLY", metrics: ["UnblendedCost"] };
test("Cost Explorer fixed endpoint/signing scope and three schemas discover", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [costExplorerProvider] });
  assert.equal(costExplorerProvider.operations.length, 3);
  for (const o of costExplorerProvider.operations) o.input.parse(o.example);
  assert.deepEqual(template.definition.apiHosts, ["https://ce.us-east-1.amazonaws.com"]);
  assert.deepEqual(template.definition.credentialPlacement, {
    kind: "aws-sigv4",
    service: "ce",
    region: "us-east-1",
  });
});
test("cost query enforces account AND typed filters, preserving decimal amounts/units/estimated pages", async () => {
  const body = {
    ResultsByTime: [
      {
        TimePeriod: timePeriod,
        Total: { UnblendedCost: { Amount: "1234567890.123456789", Unit: "USD" } },
        Groups: [{ Keys: ["EC2"], Metrics: { UsageQuantity: { Amount: "1.500", Unit: "Hrs" } } }],
        Estimated: true,
      },
    ],
    GroupDefinitions: [{ Type: "DIMENSION", Key: "SERVICE" }],
    NextPageToken: "opaque+next",
    DimensionValueAttributes: [{ Value: "private", Attributes: { email: "private" } }],
  };
  const result = await run(
    "cost-and-usage",
    {
      ...costInput,
      services: ["Amazon EC2"],
      regions: ["us-west-2"],
      groupBy: ["SERVICE"],
      nextPageToken: "previous",
    },
    body,
    (r) => {
      assert.equal(r.host, "https://ce.us-east-1.amazonaws.com");
      assert.equal(r.method, "POST");
      assert.equal(r.path, "/");
      assert.deepEqual(r.headers, [
        ["content-type", "application/x-amz-json-1.1"],
        ["x-amz-target", "AWSInsightsIndexService.GetCostAndUsage"],
      ]);
      const q = JSON.parse(String(r.body));
      assert.deepEqual(q.Filter, {
        And: [
          {
            Dimensions: {
              Key: "LINKED_ACCOUNT",
              Values: [linkedAccountId],
              MatchOptions: ["EQUALS"],
            },
          },
          { Dimensions: { Key: "SERVICE", Values: ["Amazon EC2"], MatchOptions: ["EQUALS"] } },
          { Dimensions: { Key: "REGION", Values: ["us-west-2"], MatchOptions: ["EQUALS"] } },
        ],
      });
      assert.deepEqual(q.GroupBy, [{ Type: "DIMENSION", Key: "SERVICE" }]);
      assert.equal(q.NextPageToken, "previous");
    },
  );
  const { DimensionValueAttributes: _, ...expected } = body;
  assert.deepEqual(result, expected);
});
test("dimension values keep token protocol and account filter without ineffective MaxResults/SortBy", async () => {
  assert.deepEqual(
    await run(
      "dimensions.list",
      { timePeriod, dimension: "USAGE_TYPE", search: "Box", nextPageToken: "prior" },
      {
        DimensionValues: [{ Value: "BoxUsage", Attributes: { unit: "Hrs", description: "omit" } }],
        ReturnSize: 1,
        TotalSize: 2,
        NextPageToken: "next",
      },
      (r) => {
        const q = JSON.parse(String(r.body));
        assert.deepEqual(q.Filter, {
          Dimensions: {
            Key: "LINKED_ACCOUNT",
            Values: [linkedAccountId],
            MatchOptions: ["EQUALS"],
          },
        });
        assert.equal(q.Context, "COST_AND_USAGE");
        assert.equal(q.MaxResults, undefined);
        assert.equal(q.SortBy, undefined);
        assert.equal(q.NextPageToken, "prior");
        assert.equal(q.SearchString, "Box");
      },
    ),
    {
      DimensionValues: [{ Value: "BoxUsage", Attributes: { unit: "Hrs" } }],
      ReturnSize: 1,
      TotalSize: 2,
      NextPageToken: "next",
    },
  );
});
test("forecasts preserve unit and prediction intervals and always carry fixed account scope", async () => {
  const result = {
    Total: { Amount: "10.125", Unit: "USD" },
    ForecastResultsByTime: [
      {
        TimePeriod: timePeriod,
        MeanValue: "10.125",
        PredictionIntervalLowerBound: "9.125",
        PredictionIntervalUpperBound: "12.200",
      },
    ],
  };
  assert.deepEqual(
    await run(
      "forecast.get",
      { timePeriod, granularity: "MONTHLY", metric: "UNBLENDED_COST" },
      result,
      (r) => {
        const q = JSON.parse(String(r.body));
        assert.equal(q.Metric, "UNBLENDED_COST");
        assert.equal(q.PredictionIntervalLevel, 80);
        assert.equal(q.Filter.Dimensions.Values[0], linkedAccountId);
      },
    ),
    result,
  );
});
test("caller cannot broaden account, billing view, endpoint or request shape", () => {
  for (const extra of [
    { linkedAccountId: "999999999999" },
    { billingViewArn: "other" },
    { Filter: {} },
    { region: "us-west-2" },
    { groupBy: ["REGION"] },
    { metrics: ["Unknown"] },
  ])
    assert.equal(op("cost-and-usage").input.safeParse({ ...costInput, ...extra }).success, false);
  assert.equal(
    op("dimensions.list").input.safeParse({ timePeriod, dimension: "SERVICE", maxResults: 10 })
      .success,
    false,
  );
  assert.equal(
    op("cost-and-usage").input.safeParse({
      ...costInput,
      timePeriod: { Start: "2026-11-01", End: "2026-10-01" },
    }).success,
    false,
  );
});
test("AWS 400 limit errors and HTTP429 return explicit no-replay throttles; malformed pages reject", async () => {
  await assert.rejects(
    run(
      "cost-and-usage",
      costInput,
      { __type: "AWS#LimitExceededException", Message: "secret" },
      undefined,
      400,
    ),
    { code: "aws-cost-explorer-rate-limited", upstreamStatus: 400 },
  );
  await assert.rejects(
    run("cost-and-usage", costInput, "ignored", undefined, 429, [["Retry-After", "7"]]),
    { code: "aws-cost-explorer-rate-limited", retryAfterSeconds: 7 },
  );
  await assert.rejects(
    run(
      "cost-and-usage",
      costInput,
      { __type: "DataUnavailableException", Message: "secret" },
      undefined,
      400,
    ),
    { code: "aws-cost-explorer-http-error", upstreamStatus: 400 },
  );
  await assert.rejects(run("cost-and-usage", costInput, {}), {
    code: "aws-cost-explorer-invalid-response",
  });
  await assert.rejects(
    run(
      "dimensions.list",
      { timePeriod, dimension: "SERVICE", nextPageToken: "same" },
      { DimensionValues: [], ReturnSize: 0, TotalSize: 0, NextPageToken: "same" },
    ),
    { code: "aws-cost-explorer-invalid-response" },
  );
});
