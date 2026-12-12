import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/),
  uuid = z.uuid(),
  queryToken = z.string().min(1).max(16384),
  number = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const long = z
  .union([number, z.tuple([z.literal("Long"), number])])
  .transform((value) => (typeof value === "number" ? value : value[1]));
const options = z.strictObject({
  region: z.enum(["us", "gb"]).default("us"),
  accountId: id,
  folderId: id.optional(),
  processId: uuid.optional(),
  atomId: uuid.optional(),
});
const component = z.object({
  componentId: z.string(),
  name: z.string(),
  type: z.literal("process"),
  folderId: z.string(),
  folderName: z.string().optional(),
  version: number.optional(),
  currentVersion: z.literal(true),
  deleted: z.literal(false),
  createdDate: z.string().optional(),
  modifiedDate: z.string().optional(),
});
const execution = z.object({
  executionId: z.string(),
  processId: z.string(),
  processName: z.string().optional(),
  account: z.string().optional(),
  atomId: z.string().optional(),
  executionTime: z.iso.datetime({ offset: true }),
  recordedDate: z.string().nullable().optional(),
  status: z.string(),
  executionType: z.string().optional(),
  executionDuration: number.optional(),
  inboundDocumentCount: number.optional(),
  outboundDocumentCount: number.optional(),
  inboundErrorDocumentCount: number.optional(),
  inboundDocumentSize: number.optional(),
  outboundDocumentSize: number.optional(),
});
const summary = z.object({
  processID: z.string(),
  accountID: z.string().optional(),
  atomID: z.string().optional(),
  processName: z.string().optional(),
  timeBlock: z.iso.datetime({ offset: true }),
  status: z.string(),
  executionCount: number,
  elapsedTime: number.optional(),
  launchElapsedTime: number.optional(),
  maxElapsedTime: number.optional(),
  inboundDocCount: number.optional(),
  outboundDocCount: number.optional(),
  returnDocCount: number.optional(),
  inboundDocSize: number.optional(),
  outboundDocSize: number.optional(),
  returnDocSize: number.optional(),
});
const filter = (property: string, argument: string[], operator = "EQUALS") => ({
  property,
  operator,
  argument,
});
function operation(kind: "processes.query" | "executions.query" | "low-latency.summary") {
  const catalog = kind === "processes.query",
    aggregated = kind === "low-latency.summary",
    object = catalog
      ? "ComponentMetadata"
      : aggregated
        ? "ExecutionSummaryRecord"
        : "ExecutionRecord";
  const input = catalog
    ? z.strictObject({ queryToken: queryToken.optional() })
    : z
        .strictObject({
          from: z.iso.datetime({ offset: true }),
          to: z.iso.datetime({ offset: true }),
          status: (aggregated
            ? z.enum(["COMPLETE", "COMPLETE_WARN", "ERROR"])
            : z.enum([
                "ABORTED",
                "ABORTED_RECOVERING",
                "COMPLETE",
                "COMPLETE_WARN",
                "DISCARDED",
                "ENQUEUED",
                "ERROR",
                "INPROCESS",
                "STARTED",
              ])
          ).optional(),
          queryToken: queryToken.optional(),
        })
        .refine(
          (v) =>
            Date.parse(v.from) <= Date.parse(v.to) &&
            Date.parse(v.to) - Date.parse(v.from) <= 7 * 86400000,
          "Use an ordered execution window of at most seven days",
        );
  const row = catalog ? component : aggregated ? summary : execution;
  const result = z.object({
    numberOfResults: number.optional(),
    result: z.array(row).max(100).optional(),
    queryToken: queryToken.optional(),
  });
  const responseResult =
    catalog || aggregated
      ? result
      : result.extend({
          result: z
            .array(
              execution.extend({
                executionDuration: long.optional(),
                inboundDocumentSize: long.optional(),
                outboundDocumentSize: long.optional(),
              }),
            )
            .max(100)
            .optional(),
        });
  return defineOperation({
    name: `boomi.${kind}`,
    contractMajor: 1,
    description:
      "Query one Boomi account's approved process metadata/execution page or Low Latency native summary without component definitions, document payloads, report keys or mutations.",
    requirements: {
      authentication: ["static"],
      credentialPlacements: ["basic"],
      ownership: ["shared"],
      connection: true,
    },
    options: options.refine(
      (v) => (catalog ? !!v.folderId : !!v.processId),
      "Bind the process catalog folder or execution process ID",
    ),
    input,
    output: z.object({ httpStatus: z.number().int(), result }),
    example: catalog ? {} : { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" },
    async run({ input, options, upstream }) {
      const v = input as { from?: string; to?: string; status?: string; queryToken?: string };
      let body: string;
      if (v.queryToken) body = v.queryToken;
      else {
        const nestedExpression = catalog
          ? [
              filter("type", ["process"]),
              filter("folderId", [options.folderId!]),
              filter("currentVersion", ["true"]),
              filter("deleted", ["false"]),
            ]
          : [
              filter("processId", [options.processId!]),
              filter(aggregated ? "timeBlock" : "executionTime", [v.from!, v.to!], "BETWEEN"),
              ...(options.atomId ? [filter("atomId", [options.atomId])] : []),
              ...(v.status ? [filter("status", [v.status])] : []),
            ];
        body = JSON.stringify({
          QueryFilter: { expression: { operator: "and", nestedExpression } },
          ...(!catalog && !aggregated
            ? { QuerySort: { sortField: [{ fieldName: "executionTime", sortOrder: "DESC" }] } }
            : {}),
        });
      }
      const origin =
        options.region === "us" ? "https://api.boomi.com" : "https://api.platform.gb.boomi.com";
      const response = await upstream.request({
        host: `${origin}/api/rest/v1`,
        path: `/${options.accountId}/${object}/${v.queryToken ? "queryMore" : "query"}`,
        method: "POST",
        headers: [
          ["accept", "application/json"],
          ["content-type", v.queryToken ? "text/plain" : "application/json"],
        ],
        body,
      });
      const parsed = responseResult.safeParse(await readProviderJson(response, "Boomi"));
      if (
        !parsed.success ||
        (parsed.data.numberOfResults !== undefined &&
          (parsed.data.numberOfResults > 100 ||
            parsed.data.numberOfResults !== (parsed.data.result?.length ?? 0))) ||
        (parsed.data.queryToken && parsed.data.queryToken === v.queryToken)
      )
        throw new ServiceError(
          502,
          "boomi-invalid-response",
          "Boomi returned unexpected bounded query results",
          { upstream: "may-have-been-sent" },
        );
      for (const r of parsed.data.result ?? []) {
        let mismatch = false;
        if ("componentId" in r) mismatch = r.folderId !== options.folderId;
        else {
          const p = "processId" in r ? r.processId : r.processID,
            account = "account" in r ? r.account : "accountID" in r ? r.accountID : undefined,
            atom = "atomId" in r ? r.atomId : "atomID" in r ? r.atomID : undefined,
            time = "executionTime" in r ? r.executionTime : r.timeBlock;
          mismatch =
            p !== options.processId ||
            (account !== undefined && account !== options.accountId) ||
            (options.atomId !== undefined && atom !== options.atomId) ||
            Date.parse(time) < Date.parse(v.from!) ||
            Date.parse(time) > Date.parse(v.to!) ||
            (v.status !== undefined && r.status !== v.status);
        }
        if (mismatch)
          throw new ServiceError(
            502,
            "boomi-binding-mismatch",
            "Boomi query results exceeded the account/process/time binding",
            { upstream: "may-have-been-sent" },
          );
      }
      return { httpStatus: response.status, result: parsed.data };
    },
  });
}
export const boomiProvider: ProviderPackage = {
  id: "boomi",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation("processes.query"),
    operation("executions.query"),
    operation("low-latency.summary"),
  ],
};
