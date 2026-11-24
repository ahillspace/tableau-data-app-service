import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const host = "https://ce.us-east-1.amazonaws.com";
const options = z.strictObject({
  linkedAccountId: z.string().regex(/^\d{12}$/),
  billingViewArn: z
    .string()
    .max(2048)
    .regex(/^arn:aws:billing::\d{12}:billingview\/[A-Za-z0-9/:_+=.@-]{1,43}$/)
    .optional(),
});
const token = z.string().min(1).max(8192);
const period = z
  .strictObject({ Start: z.iso.date(), End: z.iso.date() })
  .refine(
    (p) => p.Start < p.End && Date.parse(p.End) - Date.parse(p.Start) <= 366 * 86400000,
    "Time range must be ordered and no more than 366 days",
  );
const metric = z.enum([
  "AmortizedCost",
  "BlendedCost",
  "NetAmortizedCost",
  "NetUnblendedCost",
  "NormalizedUsageAmount",
  "UnblendedCost",
  "UsageQuantity",
  "BilledCost",
  "ContractedCost",
  "ListCost",
  "PublicEquivalentBilledCost",
  "PublicOnDemandCost",
]);
const dimension = z.enum([
  "AZ",
  "INSTANCE_TYPE",
  "OPERATION",
  "PURCHASE_TYPE",
  "REGION",
  "SERVICE",
  "USAGE_TYPE",
  "USAGE_TYPE_GROUP",
  "RECORD_TYPE",
  "PLATFORM",
  "TENANCY",
]);
const grouping = z.enum([
  "AZ",
  "INSTANCE_TYPE",
  "LEGAL_ENTITY_NAME",
  "INVOICING_ENTITY",
  "LINKED_ACCOUNT",
  "OPERATION",
  "PLATFORM",
  "PURCHASE_TYPE",
  "SERVICE",
  "TENANCY",
  "RECORD_TYPE",
  "USAGE_TYPE",
]);
const valueList = z.array(z.string().min(1).max(1024)).min(1).max(100);
const filters = {
  services: valueList.optional(),
  regions: valueList.optional(),
  usageTypes: valueList.optional(),
};
const amount = z.object({ Amount: z.string(), Unit: z.string() });
const metrics = z.record(z.string(), amount);
const timePeriod = z.object({ Start: z.string(), End: z.string() });
const output = z.object({
  ResultsByTime: z.array(
    z.object({
      TimePeriod: timePeriod,
      Total: metrics,
      Groups: z.array(z.object({ Keys: z.array(z.string()), Metrics: metrics })),
      Estimated: z.boolean(),
    }),
  ),
  GroupDefinitions: z
    .array(z.object({ Type: z.string().optional(), Key: z.string().optional() }))
    .optional(),
  NextPageToken: token.optional(),
});
const dimensionsOutput = z.object({
  DimensionValues: z.array(
    z.object({
      Value: z.string(),
      Attributes: z.object({ unit: z.string().optional() }).optional(),
    }),
  ),
  ReturnSize: z.number().int().nonnegative(),
  TotalSize: z.number().int().nonnegative(),
  NextPageToken: token.optional(),
});
const forecastOutput = z.object({
  Total: amount,
  ForecastResultsByTime: z.array(
    z.object({
      TimePeriod: timePeriod,
      MeanValue: z.string(),
      PredictionIntervalLowerBound: z.string().optional(),
      PredictionIntervalUpperBound: z.string().optional(),
    }),
  ),
});
function invalid() {
  return new ServiceError(
    502,
    "aws-cost-explorer-invalid-response",
    "Cost Explorer returned an unexpected response",
    { upstream: "may-have-been-sent" },
  );
}
async function request(context: ProviderContext, action: string, body: unknown) {
  const response = await context.upstream.request({
    host,
    path: "/",
    method: "POST",
    headers: [
      ["content-type", "application/x-amz-json-1.1"],
      ["x-amz-target", `AWSInsightsIndexService.${action}`],
    ],
    body: JSON.stringify(body),
  });
  if (response.status === 429) return readProviderJson(response, "AWS-Cost-Explorer");
  if (response.status < 200 || response.status >= 300) {
    const body = await readProviderJsonBody(response, "AWS-Cost-Explorer");
    const parsed = z
      .object({ __type: z.string().optional(), code: z.string().optional() })
      .safeParse(body);
    const code = parsed.success
      ? (parsed.data.__type ?? parsed.data.code ?? "").split("#").at(-1)
      : undefined;
    if (code === "LimitExceededException" || code === "ThrottlingException")
      throw new ServiceError(
        429,
        "aws-cost-explorer-rate-limited",
        "Cost Explorer throttled the request; it was not retried",
        { upstream: "may-have-been-sent", upstreamStatus: response.status },
      );
    throw new ServiceError(
      502,
      "aws-cost-explorer-http-error",
      "Cost Explorer rejected the reporting request",
      { upstream: "may-have-been-sent", upstreamStatus: response.status },
    );
  }
  return readProviderJson(response, "AWS-Cost-Explorer");
}
function scope(
  o: z.output<typeof options>,
  input: {
    services?: string[] | undefined;
    regions?: string[] | undefined;
    usageTypes?: string[] | undefined;
  },
) {
  const account = {
    Dimensions: { Key: "LINKED_ACCOUNT", Values: [o.linkedAccountId], MatchOptions: ["EQUALS"] },
  };
  const children = [account];
  for (const [key, values] of [
    ["SERVICE", input.services],
    ["REGION", input.regions],
    ["USAGE_TYPE", input.usageTypes],
  ] as const)
    if (values)
      children.push({ Dimensions: { Key: key, Values: values, MatchOptions: ["EQUALS"] } });
  return {
    Filter: children.length === 1 ? account : { And: children },
    ...(o.billingViewArn ? { BillingViewArn: o.billingViewArn } : {}),
  };
}
const requirements = {
  awsJsonService: "ce" as const,
  apiHosts: [host],
  authentication: ["static"] as const,
  credentialPlacements: ["aws-sigv4"] as const,
  connection: true,
};
const errors = [
  "aws-cost-explorer-http-error",
  "aws-cost-explorer-rate-limited",
  "aws-cost-explorer-invalid-response",
  "aws-cost-explorer-response-too-large",
];
const costInput = z.strictObject({
  timePeriod: period,
  granularity: z.enum(["DAILY", "MONTHLY"]),
  metrics: z
    .array(metric)
    .min(1)
    .max(12)
    .refine((v) => new Set(v).size === v.length, "Metrics must be unique"),
  groupBy: z
    .array(grouping)
    .max(2)
    .refine((v) => new Set(v).size === v.length, "Groups must be unique")
    .default([]),
  nextPageToken: token.optional(),
  ...filters,
});
export const costExplorerProvider: ProviderPackage = {
  id: "aws-cost-explorer",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "aws-cost-explorer.cost-and-usage",
      contractMajor: 1,
      description:
        "Read one billable Cost Explorer page constrained to an operator-fixed linked account",
      requirements,
      options,
      input: costInput,
      output,
      example: {
        timePeriod: { Start: "2026-10-01", End: "2026-11-01" },
        granularity: "MONTHLY",
        metrics: ["UnblendedCost"],
        groupBy: ["SERVICE"],
      },
      errors,
      async run(context) {
        const i = context.input;
        const parsed = output.safeParse(
          await request(context, "GetCostAndUsage", {
            ...scope(context.options, i),
            TimePeriod: i.timePeriod,
            Granularity: i.granularity,
            Metrics: i.metrics,
            ...(i.groupBy.length
              ? { GroupBy: i.groupBy.map((Key) => ({ Type: "DIMENSION", Key })) }
              : {}),
            ...(i.nextPageToken ? { NextPageToken: i.nextPageToken } : {}),
          }),
        );
        if (
          !parsed.success ||
          (parsed.data.NextPageToken !== undefined && parsed.data.NextPageToken === i.nextPageToken)
        )
          throw invalid();
        return parsed.data;
      },
    }),
    defineOperation({
      name: "aws-cost-explorer.dimensions.list",
      contractMajor: 1,
      description:
        "Read account-filtered dimension values in COST_AND_USAGE context without unsupported sort/page-size combinations",
      requirements,
      options,
      input: z.strictObject({
        timePeriod: period,
        dimension,
        search: z.string().min(1).max(1024).optional(),
        nextPageToken: token.optional(),
        ...filters,
      }),
      output: dimensionsOutput,
      example: { timePeriod: { Start: "2026-10-01", End: "2026-11-01" }, dimension: "SERVICE" },
      errors,
      async run(context) {
        const i = context.input;
        const parsed = dimensionsOutput.safeParse(
          await request(context, "GetDimensionValues", {
            ...scope(context.options, i),
            TimePeriod: i.timePeriod,
            Dimension: i.dimension,
            Context: "COST_AND_USAGE",
            ...(i.search ? { SearchString: i.search } : {}),
            ...(i.nextPageToken ? { NextPageToken: i.nextPageToken } : {}),
          }),
        );
        if (
          !parsed.success ||
          (parsed.data.NextPageToken !== undefined && parsed.data.NextPageToken === i.nextPageToken)
        )
          throw invalid();
        return parsed.data;
      },
    }),
    defineOperation({
      name: "aws-cost-explorer.forecast.get",
      contractMajor: 1,
      description:
        "Read an account-scoped cost forecast preserving decimal amounts and prediction bounds",
      requirements,
      options,
      input: z.strictObject({
        timePeriod: period,
        granularity: z.enum(["DAILY", "MONTHLY"]),
        metric: z.enum([
          "AMORTIZED_COST",
          "BLENDED_COST",
          "NET_AMORTIZED_COST",
          "NET_UNBLENDED_COST",
          "UNBLENDED_COST",
        ]),
        predictionIntervalLevel: z.number().int().min(51).max(99).default(80),
        ...filters,
      }),
      output: forecastOutput,
      example: {
        timePeriod: { Start: "2026-11-24", End: "2026-12-01" },
        granularity: "MONTHLY",
        metric: "UNBLENDED_COST",
      },
      errors,
      async run(context) {
        const i = context.input;
        const parsed = forecastOutput.safeParse(
          await request(context, "GetCostForecast", {
            ...scope(context.options, i),
            TimePeriod: i.timePeriod,
            Granularity: i.granularity,
            Metric: i.metric,
            PredictionIntervalLevel: i.predictionIntervalLevel,
          }),
        );
        if (!parsed.success) throw invalid();
        return parsed.data;
      },
    }),
  ],
};
