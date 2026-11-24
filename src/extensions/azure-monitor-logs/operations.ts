import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const options = z.strictObject({ workspaceId: z.uuid() });
const input = z
  .strictObject({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }) })
  .refine(
    (v) =>
      Date.parse(v.from) < Date.parse(v.to) &&
      Date.parse(v.to) - Date.parse(v.from) <= 7 * 86400000,
    "Use an increasing window of at most seven days",
  );
const cell = z.union([z.string().max(4096), z.number().finite(), z.boolean(), z.null()]);
const table = z.object({
  name: z.string(),
  columns: z.array(z.object({ name: z.string(), type: z.string() })).max(10),
  rows: z.array(z.array(cell).max(10)).max(100),
});
const wire = z.object({
  tables: z.array(table).max(1).optional(),
  error: z
    .object({ code: z.string(), details: z.array(z.unknown()).max(100).optional() })
    .optional(),
});
const reports = {
  "activity.summary": {
    query:
      "AzureActivity | summarize Events=count() by CategoryValue, ActivityStatusValue | top 100 by Events desc | project CategoryValue, ActivityStatusValue, Events",
    columns: [
      ["CategoryValue", "string"],
      ["ActivityStatusValue", "string"],
      ["Events", "long"],
    ],
  },
  "heartbeat.summary": {
    query:
      "Heartbeat | summarize Samples=count(), Hosts=dcount(Computer) by OSType | top 100 by Samples desc | project OSType, Samples, Hosts",
    columns: [
      ["OSType", "string"],
      ["Samples", "long"],
      ["Hosts", "long"],
    ],
  },
  "usage.summary": {
    query:
      "Usage | summarize Quantity=sum(Quantity) by DataType, QuantityUnit | top 100 by Quantity desc | project DataType, QuantityUnit, Quantity",
    columns: [
      ["DataType", "string"],
      ["QuantityUnit", "string"],
      ["Quantity", "real"],
    ],
  },
} as const;
function operation(name: keyof typeof reports) {
  const report = reports[name];
  return defineOperation({
    name: `azure-monitor-logs.${name}`,
    contractMajor: 1,
    description:
      "Evaluate one fixed aggregate KQL report in one operator-bound Log Analytics workspace and seven-day maximum time range; no raw logs or arbitrary query input.",
    requirements: {
      apiHosts: ["https://api.loganalytics.azure.com/v1"],
      authentication: ["client_credentials"],
      credentialPlacements: ["bearer"],
      ownership: ["shared"],
      connection: true,
    },
    input,
    options,
    output: z.object({
      httpStatus: z.number().int(),
      outcome: z.enum(["success", "partial", "error", "no-data"]),
      tables: z.array(table).max(1),
      errorCode: z.enum(["PartialError", "UNKNOWN"]).nullable(),
      detailCount: z.number().int(),
      possiblyLimited: z.boolean(),
      timespan: z.string(),
    }),
    example: { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" },
    async run({ input, options, upstream }) {
      const timespan = `${input.from}/${input.to}`;
      const response = await upstream.request({
        host: "https://api.loganalytics.azure.com/v1",
        path: `/workspaces/${options.workspaceId}/query`,
        method: "POST",
        headers: [
          ["accept", "application/json"],
          ["content-type", "application/json"],
          ["prefer", "wait=30"],
        ],
        body: JSON.stringify({ query: report.query, timespan }),
      });
      if (response.status === 204) {
        response.body.destroy();
        return {
          httpStatus: 204,
          outcome: "no-data" as const,
          tables: [],
          errorCode: null,
          detailCount: 0,
          possiblyLimited: false,
          timespan,
        };
      }
      const parsed = wire.safeParse(await readProviderJson(response, "AzureMonitorLogs"));
      if (!parsed.success || (!parsed.data.tables && !parsed.data.error))
        throw new ServiceError(
          502,
          "azure-monitor-logs-invalid-response",
          "Azure Monitor returned unexpected bounded report data",
          { upstream: "may-have-been-sent" },
        );
      const r = parsed.data;
      for (const t of r.tables ?? []) {
        if (
          t.name !== "PrimaryResult" ||
          t.columns.length !== report.columns.length ||
          t.columns.some(
            (c, i) => c.name !== report.columns[i]?.[0] || c.type !== report.columns[i]?.[1],
          ) ||
          t.rows.some(
            (row) =>
              row.length !== t.columns.length ||
              row.some(
                (value, i) =>
                  value !== null &&
                  (t.columns[i]?.type === "string"
                    ? typeof value !== "string"
                    : typeof value !== "number" ||
                      (t.columns[i]?.type === "long" && !Number.isSafeInteger(value))),
              ),
          )
        )
          throw new ServiceError(
            502,
            "azure-monitor-logs-invalid-response",
            "Azure Monitor changed a fixed report's table/column contract",
            { upstream: "may-have-been-sent" },
          );
      }
      if (!r.error && r.tables?.length !== 1)
        throw new ServiceError(
          502,
          "azure-monitor-logs-invalid-response",
          "Azure Monitor omitted the fixed report table",
          { upstream: "may-have-been-sent" },
        );
      return {
        httpStatus: response.status,
        outcome: r.error
          ? r.tables?.length
            ? ("partial" as const)
            : ("error" as const)
          : ("success" as const),
        tables: r.tables ?? [],
        errorCode: r.error
          ? r.error.code === "PartialError"
            ? ("PartialError" as const)
            : ("UNKNOWN" as const)
          : null,
        detailCount: r.error?.details?.length ?? 0,
        possiblyLimited: (r.tables ?? []).some((t) => t.rows.length === 100),
        timespan,
      };
    },
  });
}
export const azureMonitorLogsProvider: ProviderPackage = {
  id: "azure-monitor-logs",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation("activity.summary"),
    operation("heartbeat.summary"),
    operation("usage.summary"),
  ],
};
