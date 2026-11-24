import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import {
  parseObjectReport,
  reportBytes,
  reportOptions,
  reportTable,
  responseHeader,
} from "../object-report.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.domo.com/v1/datasets";
const datasetId = z.uuid();
const count = z.int().nonnegative();
const column = z.object({ name: z.string().optional(), type: z.string() });
const schema = z.object({ columns: z.array(column).max(10000) });
const dataset = z.object({
  id: datasetId,
  name: z.string(),
  description: z.string().optional(),
  rows: count.optional(),
  columns: count.optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  dataCurrentAt: z.string().optional(),
  deleted: z.boolean().optional(),
  schema: schema.optional(),
});
const options = z.strictObject({ datasetId });
const requirements = {
  apiHosts: [host],
  authentication: ["client_credentials"],
  credentialPlacements: ["bearer"],
  connection: true,
} as const;
const errors = [
  "domo-http-error",
  "domo-rate-limited",
  "domo-invalid-response",
  "domo-response-too-large",
  "domo-invalid-report",
];
function invalid() {
  return new ServiceError(502, "domo-invalid-response", "Domo returned invalid dataset metadata", {
    upstream: "may-have-been-sent",
  });
}
export const domoProvider: ProviderPackage = {
  id: "domo",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "domo.datasets.list",
      contractMajor: 1,
      description:
        "Read one page of Domo dataset metadata visible to the connected client; no data rows",
      requirements,
      options: z.strictObject({}),
      input: z.strictObject({
        limit: z.int().min(1).max(50).default(25),
        offset: z.int().nonnegative().max(1000000).default(0),
        nameLike: z.string().min(1).max(255).optional(),
      }),
      output: z.object({ data: z.array(dataset).max(50), nextOffset: count.nullable() }),
      example: { limit: 25, offset: 0 },
      errors,
      async run(context) {
        const query = new URLSearchParams({
          limit: String(context.input.limit),
          offset: String(context.input.offset),
        });
        if (context.input.nameLike) query.set("nameLike", context.input.nameLike);
        const response = await context.upstream.request({
          host,
          path: `?${query}`,
          method: "GET",
          headers: [["accept", "application/json"]],
        });
        const parsed = z
          .array(dataset)
          .max(context.input.limit)
          .safeParse(await readProviderJson(response, "Domo"));
        if (!parsed.success) throw invalid();
        return {
          data: parsed.data,
          nextOffset:
            parsed.data.length === context.input.limit
              ? context.input.offset + parsed.data.length
              : null,
        };
      },
    }),
    ...(["get", "schema"] as const).map((mode) =>
      defineOperation({
        name: `domo.datasets.${mode}`,
        contractMajor: 1,
        description:
          mode === "get"
            ? "Read metadata for one operator-bound Domo dataset"
            : "Read native column names and types for one operator-bound Domo dataset",
        requirements,
        options,
        input: z.strictObject({}),
        output: mode === "get" ? dataset : z.object({ id: datasetId, schema }),
        example: {},
        errors,
        async run(context) {
          const response = await context.upstream.request({
            host,
            path: `/${context.options.datasetId}`,
            method: "GET",
            headers: [["accept", "application/json"]],
          });
          const parsed = dataset.safeParse(await readProviderJson(response, "Domo"));
          if (!parsed.success || parsed.data.id !== context.options.datasetId) throw invalid();
          if (mode === "get") return parsed.data;
          if (!parsed.data.schema || parsed.data.deleted) throw invalid();
          return { id: parsed.data.id, schema: parsed.data.schema };
        },
      }),
    ),
    defineOperation({
      name: "domo.datasets.read-report",
      contractMajor: 1,
      description:
        "Read a complete bounded CSV export from an operator-bound dataset and project selected columns; fail rather than truncate",
      requirements,
      options: options.extend(reportOptions),
      input: z.strictObject({}),
      output: reportTable,
      example: {},
      errors,
      async run(context) {
        const response = await context.upstream.request({
          host,
          path: `/${context.options.datasetId}/data?includeHeader=true`,
          method: "GET",
          headers: [
            ["accept", "text/csv"],
            ["accept-encoding", "identity"],
          ],
        });
        if (
          response.status === 200 &&
          responseHeader(response, "content-type", "domo")?.split(";")[0]?.trim().toLowerCase() !==
            "text/csv"
        ) {
          response.body.destroy();
          throw invalid();
        }
        const bytes = await reportBytes(response, "domo", context.options.maxBytes);
        return parseObjectReport(bytes, "csv", context.options, "domo");
      },
    }),
  ],
};
