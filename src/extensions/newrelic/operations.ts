import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";
export const newrelicRegions = {
  us: "https://api.newrelic.com",
  eu: "https://api.eu.newrelic.com",
  jp: "https://api.jp.newrelic.com",
} as const;
const identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_.]{0,127}$/);
const options = z.strictObject({
  region: z.enum(["us", "eu", "jp"]).default("us"),
  accountId: z.number().int().positive().max(2147483647),
  eventTypes: z.array(identifier).max(50).default(["Transaction"]),
  attributes: z.array(identifier).max(100).default(["duration"]),
  facets: z.array(identifier).max(50).default([]),
});
const input = z
  .strictObject({
    eventType: identifier,
    aggregation: z.enum(["count", "average", "sum", "min", "max"]).default("count"),
    attribute: identifier.optional(),
    facet: identifier.optional(),
    since: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    until: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    limit: z.number().int().min(1).max(1000).default(100),
  })
  .refine(
    (v) => v.until > v.since && v.until - v.since <= 7 * 86400,
    "Use an ordered window of at most seven days",
  )
  .refine(
    (v) => (v.aggregation === "count" ? !v.attribute : !!v.attribute),
    "Count has no attribute; other aggregates require one",
  );
const envelope = z.object({
  data: z
    .object({
      actor: z
        .object({
          account: z
            .object({
              id: z.number().int(),
              name: z.string().optional(),
              nrql: z
                .object({ results: z.array(z.record(z.string(), z.json())).max(1000) })
                .nullable()
                .optional(),
            })
            .nullable(),
        })
        .nullable(),
    })
    .nullable()
    .optional(),
  errors: z
    .array(
      z.object({
        message: z.string(),
        path: z
          .array(z.union([z.string(), z.number().int()]))
          .max(20)
          .optional(),
      }),
    )
    .min(1)
    .max(100)
    .optional(),
});
const output = z.object({
  httpStatus: z.number().int(),
  outcome: z.enum(["success", "partial", "error"]),
  account: z.object({ id: z.number().int(), name: z.string().optional() }).nullable(),
  results: z.array(z.record(z.string(), z.json())).max(1000),
  errors: z.array(z.object({ message: z.string() })),
  limitReached: z.boolean(),
});
function operation(report: boolean) {
  return defineOperation({
    name: `newrelic.${report ? "nrql.aggregate" : "accounts.get"}`,
    contractMajor: 1,
    description: report
      ? "Generate an allowlisted NRQL aggregate over a fixed account and bounded time window."
      : "Read the fixed account identity without user keys or personal profile data.",
    requirements: { authentication: ["static"], connection: true },
    options,
    requiredApiHosts: (options) => [newrelicRegions[options.region]],
    input: report ? input : z.strictObject({}),
    output,
    example: report ? { eventType: "Transaction", since: 1767225600, until: 1767229200 } : {},
    async run({ input: raw, options, upstream }) {
      let nrql: string | undefined;
      let limit = 0;
      if (report) {
        const v = input.parse(raw);
        limit = v.limit;
        if (
          !options.eventTypes.includes(v.eventType) ||
          (v.attribute && !options.attributes.includes(v.attribute)) ||
          (v.facet && !options.facets.includes(v.facet))
        )
          throw new ServiceError(
            400,
            "newrelic-field-not-allowed",
            "Select an operator-allowlisted event type, attribute and facet",
          );
        nrql = `SELECT ${v.aggregation}(${v.attribute ? `\`${v.attribute}\`` : "*"}) AS measurement FROM \`${v.eventType}\` SINCE ${v.since * 1000} UNTIL ${v.until * 1000}${v.facet ? ` FACET \`${v.facet}\`` : ""} LIMIT ${v.limit}`;
      }
      const response = await upstream.request({
        host: newrelicRegions[options.region],
        path: "/graphql",
        method: "POST",
        headers: [
          ["content-type", "application/json"],
          ["accept", "application/json"],
        ],
        body: JSON.stringify({
          query: report
            ? `query Report($account: Int!) { actor { account(id: $account) { id name nrql(query: ${JSON.stringify(nrql)}, timeout: 5) { results } } } }`
            : "query Account($account: Int!) { actor { account(id: $account) { id name } } }",
          variables: { account: options.accountId },
        }),
      });
      const parsed = envelope.safeParse(
        response.status === 400
          ? await readProviderJsonBody(response, "NewRelic")
          : await readProviderJson(response, "NewRelic"),
      );
      if (!parsed.success)
        throw new ServiceError(
          502,
          "newrelic-invalid-response",
          "New Relic returned an invalid GraphQL envelope",
          { upstream: "may-have-been-sent" },
        );
      const account = parsed.data.data?.actor?.account ?? null;
      const errors = (parsed.data.errors ?? []).map(() => ({
        message: "New Relic GraphQL request failed",
      }));
      if (account && account.id !== options.accountId)
        throw new ServiceError(
          502,
          "newrelic-account-mismatch",
          "New Relic returned a different account",
          { upstream: "may-have-been-sent" },
        );
      const rows = account?.nrql?.results ?? [];
      const complete = !!account && (!report || account.nrql != null);
      if (!complete && !errors.length)
        throw new ServiceError(
          502,
          "newrelic-missing-data",
          "New Relic did not return the requested account/report",
          { upstream: "may-have-been-sent" },
        );
      if (report && rows.length > limit)
        throw new ServiceError(
          502,
          "newrelic-invalid-response",
          "New Relic exceeded the requested row bound",
          { upstream: "may-have-been-sent" },
        );
      return {
        httpStatus: response.status,
        outcome: errors.length
          ? complete
            ? ("partial" as const)
            : ("error" as const)
          : ("success" as const),
        account: account
          ? { id: account.id, ...(account.name ? { name: account.name } : {}) }
          : null,
        results: rows,
        errors,
        limitReached: report && rows.length === limit,
      };
    },
  });
}
export const newrelicProvider: ProviderPackage = {
  id: "newrelic",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [operation(false), operation(true)],
};
