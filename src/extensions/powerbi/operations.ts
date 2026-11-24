import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";

const host = "https://api.powerbi.com/v1.0/myorg";
const empty = z.strictObject({});
const workspace = z.strictObject({ workspaceId: z.uuid() });
const uuid = z.uuid();
const record = z.record(z.string(), z.json());
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
];
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Power BI returned an unexpected response envelope",
    { upstream: "may-have-been-sent" },
  );
}
async function request(context: ProviderContext, path: string, body?: unknown) {
  return context.upstream.request({
    host,
    path,
    method: body === undefined ? "GET" : "POST",
    headers: [
      ["accept", "application/json"],
      ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
    ],
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
function metadata<I extends z.ZodType, O extends z.ZodType, W extends z.ZodType>(config: {
  name: string;
  description: string;
  input: I;
  output: O;
  options: W;
  path(input: z.output<I>, options: z.output<W>): string;
  example: z.JSONType;
}) {
  return defineOperation({
    name: config.name,
    description: config.description,
    contractMajor: 1,
    requirements: { apiHosts: [host], authentication: ["authorization_code"], connection: true },
    options: config.options,
    input: config.input,
    output: config.output,
    example: config.example,
    errors,
    async run(context) {
      const parsed = config.output.safeParse(
        await readProviderJson(await request(context, config.path(context.input, context.options))),
      );
      if (!parsed.success) throw invalid();
      return parsed.data as z.input<O>;
    },
  });
}
const group = (id: string) => `/groups/${id}`;
const wireError = z
  .object({ code: z.string().optional(), message: z.string().optional() })
  .refine((value) => value.code !== undefined || value.message !== undefined);
const wire = z
  .object({
    error: wireError.optional(),
    results: z
      .array(
        z.object({
          error: wireError.optional(),
          tables: z
            .array(z.object({ error: wireError.optional(), rows: z.array(record).optional() }))
            .optional(),
        }),
      )
      .optional(),
    informationProtectionLabel: z
      .object({ id: z.string().optional(), name: z.string().optional() })
      .optional(),
  })
  .refine((value) => value.error !== undefined || value.results !== undefined);
const queryError = z.strictObject({
  code: z.string(),
  scope: z.enum(["response", "result", "table", "local-limit"]),
  resultIndex: z.int().optional(),
  tableIndex: z.int().optional(),
});
const queryOutput = z.strictObject({
  outcome: z.enum(["success", "partial", "error"]),
  httpStatus: z.int(),
  datasetId: uuid,
  results: z.array(z.strictObject({ tables: z.array(z.strictObject({ rows: z.array(record) })) })),
  informationProtectionLabel: z
    .object({ id: z.string().optional(), name: z.string().optional() })
    .optional(),
  errors: z.array(queryError),
  limits: z.strictObject({
    rowLimit: z.int(),
    valueLimit: z.int(),
    returnedRows: z.int(),
    returnedValues: z.int(),
    truncated: z.boolean(),
  }),
});
const code = (value: { code?: string | undefined }) =>
  value.code && /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(value.code)
    ? value.code
    : "POWERBI_QUERY_ERROR";

export const powerbiProvider: ProviderPackage = {
  id: "powerbi",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    metadata({
      name: "powerbi.workspaces.list",
      description: "List one offset-bounded page of workspaces available to the delegated caller",
      options: empty,
      input: z.strictObject({
        top: z.int().min(1).max(1000).default(100),
        skip: z.int().nonnegative().max(2147483647).default(0),
      }),
      output: z.object({
        value: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            isReadOnly: z.boolean().optional(),
            isOnDedicatedCapacity: z.boolean().optional(),
            capacityId: z.string().optional(),
          }),
        ),
      }),
      example: { top: 100, skip: 0 },
      path: (input) =>
        `/groups?${new URLSearchParams({ $top: String(input.top), $skip: String(input.skip) })}`,
    }),
    metadata({
      name: "powerbi.reports.list",
      description:
        "List report metadata in the binding's fixed workspace without embed URLs or tokens",
      options: workspace,
      input: empty,
      output: z.object({
        value: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            datasetId: z.string().optional(),
            reportType: z.string().optional(),
          }),
        ),
      }),
      example: {},
      path: (_input, options) => `${group(options.workspaceId)}/reports`,
    }),
    metadata({
      name: "powerbi.dashboards.list",
      description: "List dashboard metadata in the binding's fixed workspace",
      options: workspace,
      input: empty,
      output: z.object({
        value: z.array(
          z.object({ id: z.string(), displayName: z.string(), isReadOnly: z.boolean().optional() }),
        ),
      }),
      example: {},
      path: (_input, options) => `${group(options.workspaceId)}/dashboards`,
    }),
    metadata({
      name: "powerbi.dashboards.tiles",
      description: "List tiles in one dashboard without embed/signed URLs",
      options: workspace,
      input: z.strictObject({ dashboardId: uuid }),
      output: z.object({
        value: z.array(
          z.object({
            id: z.string(),
            title: z.string().optional(),
            reportId: z.string().optional(),
            datasetId: z.string().optional(),
            rowSpan: z.int().optional(),
            colSpan: z.int().optional(),
          }),
        ),
      }),
      example: { dashboardId: "12345678-1234-4234-8234-123456789abc" },
      path: (input, options) =>
        `${group(options.workspaceId)}/dashboards/${input.dashboardId}/tiles`,
    }),
    metadata({
      name: "powerbi.datasets.list",
      description:
        "List semantic-model API dataset identities and reporting metadata in one fixed workspace",
      options: workspace,
      input: empty,
      output: z.object({
        value: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            isRefreshable: z.boolean().optional(),
            isOnPremGatewayRequired: z.boolean().optional(),
            addRowsAPIEnabled: z.boolean().optional(),
          }),
        ),
      }),
      example: {},
      path: (_input, options) => `${group(options.workspaceId)}/datasets`,
    }),
    metadata({
      name: "powerbi.datasets.refresh-history",
      description:
        "Read a bounded refresh history; caller needs dataset Write permission even with a read scope",
      options: workspace,
      input: z.strictObject({ datasetId: uuid, top: z.int().min(1).max(60).default(20) }),
      output: z.object({
        value: z.array(
          z.object({
            id: z.union([z.string(), z.int()]).optional(),
            requestId: z.string().optional(),
            refreshType: z.string().optional(),
            status: z.string(),
            startTime: z.string().optional(),
            endTime: z.string().nullable().optional(),
          }),
        ),
      }),
      example: { datasetId: "12345678-1234-4234-8234-123456789abc", top: 20 },
      path: (input, options) =>
        `${group(options.workspaceId)}/datasets/${input.datasetId}/refreshes?${new URLSearchParams({ $top: String(input.top) })}`,
    }),
    defineOperation({
      name: "powerbi.datasets.execute-queries",
      description:
        "Execute one DAX query in a fixed workspace, retaining partial rows and explicit response errors within caller-selected projection limits",
      contractMajor: 1,
      requirements: { apiHosts: [host], authentication: ["authorization_code"], connection: true },
      options: workspace,
      input: z.strictObject({
        datasetId: uuid,
        dax: z.string().min(1).max(65536),
        includeNulls: z.boolean().default(true),
        rowLimit: z.int().min(1).max(100000).default(1000),
        valueLimit: z.int().min(1).max(1000000).default(10000),
      }),
      output: queryOutput,
      example: {
        datasetId: "12345678-1234-4234-8234-123456789abc",
        dax: 'EVALUATE ROW("Metric", 1)',
        rowLimit: 1000,
        valueLimit: 10000,
      },
      errors,
      async run(context) {
        const response = await request(
          context,
          `${group(context.options.workspaceId)}/datasets/${context.input.datasetId}/executeQueries`,
          {
            queries: [{ query: context.input.dax }],
            serializerSettings: { includeNulls: context.input.includeNulls },
          },
        );
        const value = await (response.status === 400
          ? readProviderJsonBody(response)
          : readProviderJson(response));
        const parsed = wire.safeParse(value);
        if (!parsed.success) throw invalid();
        const issues: z.input<typeof queryError>[] = [];
        if (parsed.data.error) issues.push({ scope: "response", code: code(parsed.data.error) });
        let returnedRows = 0,
          returnedValues = 0,
          truncated = false,
          hasTable = false;
        const results = (parsed.data.results ?? []).map((result, resultIndex) => {
          if (result.error) issues.push({ scope: "result", resultIndex, code: code(result.error) });
          return {
            tables: (result.tables ?? []).map((table, tableIndex) => {
              if (table.error)
                issues.push({ scope: "table", resultIndex, tableIndex, code: code(table.error) });
              if (table.rows !== undefined) hasTable = true;
              const rows: z.input<typeof record>[] = [];
              for (const row of table.rows ?? []) {
                const values = Object.keys(row).length;
                if (
                  truncated ||
                  returnedRows >= context.input.rowLimit ||
                  returnedValues + values > context.input.valueLimit
                ) {
                  truncated = true;
                  continue;
                }
                rows.push(row);
                returnedRows++;
                returnedValues += values;
              }
              return { rows };
            }),
          };
        });
        if (truncated) issues.push({ scope: "local-limit", code: "TDAS_RESULT_LIMIT" });
        if (!issues.length && !hasTable) throw invalid();
        if (response.status === 400 && !issues.length) throw invalid();
        return {
          outcome: issues.length
            ? returnedRows
              ? ("partial" as const)
              : ("error" as const)
            : ("success" as const),
          httpStatus: response.status,
          datasetId: context.input.datasetId,
          results,
          ...(parsed.data.informationProtectionLabel
            ? { informationProtectionLabel: parsed.data.informationProtectionLabel }
            : {}),
          errors: issues,
          limits: {
            rowLimit: context.input.rowLimit,
            valueLimit: context.input.valueLimit,
            returnedRows,
            returnedValues,
            truncated,
          },
        };
      },
    }),
  ],
};
