import { z } from "zod";
import { marketoInstanceOrigin } from "../../contracts/marketo.ts";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { numericContinuation } from "../numeric-continuation.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const offsetRange = z.number().int().min(0).max(1000000);
const id = z.number().int().positive().max(2147483647);
const token = z.string().min(1).max(6000);
const options = z.strictObject({
  instanceOrigin: marketoInstanceOrigin,
  activityTypeIds: z.array(id).max(10).default([]),
  leadIds: z.array(id).min(1).max(30).optional(),
});
const activity = z.object({
  id: z.union([z.number().int(), z.string()]),
  marketoGUID: z.string().optional(),
  leadId: id,
  activityDate: z.string(),
  activityTypeId: id,
  primaryAttributeValueId: z.union([z.number().int(), z.string()]).optional(),
});
const program = z.object({
  id,
  name: z.string(),
  type: z.string().optional(),
  channel: z.string().optional(),
  status: z.string().optional(),
  workspace: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
function operation(
  name:
    | "activities.token"
    | "activities.types"
    | "activities.list"
    | "programs.list"
    | "programs.get",
) {
  const input =
    name === "activities.token"
      ? z.strictObject({ sinceDatetime: z.iso.datetime({ offset: true }) })
      : name === "activities.list"
        ? z.strictObject({
            nextPageToken: token,
            batchSize: z.number().int().min(1).max(300).default(100),
          })
        : name === "programs.list"
          ? z.strictObject({
              maxReturn: z.number().int().min(1).max(200).default(20),
              offset: offsetRange.default(0),
              status: z.enum(["on", "off", "unlocked"]).optional(),
            })
          : name === "programs.get"
            ? z.strictObject({ id })
            : z.strictObject({});
  const row = name.startsWith("programs")
    ? program
    : name === "activities.types"
      ? z.object({ id, name: z.string(), description: z.string().optional() })
      : activity;
  const envelope = z.object({
    success: z.boolean(),
    requestId: z.string().optional(),
    result: z
      .array(row)
      .max(name === "activities.types" ? 1000 : 300)
      .optional(),
    nextPageToken: token.optional(),
    moreResult: z.boolean().optional(),
    errors: z
      .array(z.object({ code: z.string(), message: z.string().optional() }))
      .max(100)
      .optional(),
    warnings: z.array(z.unknown()).max(100).optional(),
  });
  const output = z.object({
    httpStatus: z.number().int(),
    outcome: z.enum(["success", "partial", "error"]),
    requestId: z.string().optional(),
    result: z.array(row),
    nextPageToken: token.nullable(),
    moreResult: z.boolean().nullable(),
    nextOffset: z.number().int().nullable(),
    limitReached: z.boolean(),
    errorCodes: z.array(z.string()),
    warningCount: z.number().int(),
  });
  return defineOperation({
    name: `marketo.${name}`,
    contractMajor: 1,
    description:
      "Read one exact-instance Marketo activity or program metadata page; preserve API envelope failures without raw values or profiles.",
    requirements: {
      authentication: ["static", "client_credentials"],
      credentialPlacements: ["bearer"],
      connection: true,
    },
    input,
    options: options.refine(
      (v) => name !== "activities.list" || v.activityTypeIds.length > 0,
      "Bind at least one activity type",
    ),
    output,
    example:
      name === "activities.token"
        ? { sinceDatetime: "2026-01-01T00:00:00Z" }
        : name === "activities.list"
          ? { nextPageToken: "opaque" }
          : name === "programs.get"
            ? { id: 1 }
            : {},
    async run({ input, options, upstream }) {
      const v = input as Record<string, unknown>,
        q = new URLSearchParams();
      for (const [k, value] of Object.entries(v))
        if (value !== undefined && k !== "id") q.set(k, String(value));
      if (name === "activities.list") {
        q.set("activityTypeIds", options.activityTypeIds.join(","));
        if (options.leadIds) q.set("leadIds", options.leadIds.join(","));
      }
      const path =
        name === "activities.token"
          ? "/v1/activities/pagingtoken.json"
          : name === "activities.types"
            ? "/v1/activities/types.json"
            : name === "activities.list"
              ? "/v1/activities.json"
              : name === "programs.get"
                ? `/asset/v1/program/${v.id}.json`
                : "/asset/v1/programs.json";
      const response = await upstream.request({
        host: `${options.instanceOrigin}/rest`,
        path: `${path}${q.size ? `?${q}` : ""}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const parsed = envelope.safeParse(await readProviderJson(response, "Marketo"));
      if (!parsed.success)
        throw new ServiceError(
          502,
          "marketo-invalid-response",
          "Marketo returned an unexpected bounded envelope",
          { upstream: "may-have-been-sent" },
        );
      const r = parsed.data,
        rows = r.result ?? [],
        limit = Number(v.batchSize ?? v.maxReturn ?? (name === "programs.get" ? 1 : 1000));
      if (
        rows.length > limit ||
        (name === "programs.get" && rows.some((row) => row.id !== v.id)) ||
        (name === "activities.list" &&
          options.leadIds &&
          rows.some((row) => "leadId" in row && !options.leadIds!.includes(row.leadId))) ||
        (r.success && name !== "activities.token" && !r.result) ||
        (r.success && name === "activities.token" && !r.nextPageToken) ||
        (r.moreResult && !r.nextPageToken) ||
        rows.some(
          (row) =>
            name === "activities.list" &&
            "activityTypeId" in row &&
            !options.activityTypeIds.includes(row.activityTypeId),
        )
      )
        throw new ServiceError(
          502,
          "marketo-invalid-response",
          "Marketo omitted required data or exceeded the report binding",
          { upstream: "may-have-been-sent" },
        );
      const nextOffset =
        name === "programs.list" && rows.length === Number(v.maxReturn)
          ? Number(v.offset) + Number(v.maxReturn)
          : null;
      const continuation = numericContinuation(nextOffset, offsetRange);
      return {
        httpStatus: response.status,
        outcome:
          r.success && !r.errors?.length
            ? r.warnings?.length
              ? ("partial" as const)
              : ("success" as const)
            : rows.length
              ? ("partial" as const)
              : ("error" as const),
        ...(r.requestId === undefined ? {} : { requestId: r.requestId }),
        result: rows,
        nextPageToken: r.nextPageToken ?? null,
        moreResult: r.moreResult ?? null,
        nextOffset: continuation.cursor,
        limitReached: continuation.limitReached,
        errorCodes: (r.errors ?? []).map((e) => (/^\d{1,6}$/.test(e.code) ? e.code : "UNKNOWN")),
        warningCount: r.warnings?.length ?? 0,
      };
    },
  });
}
export const marketoProvider: ProviderPackage = {
  id: "marketo",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation("activities.token"),
    operation("activities.types"),
    operation("activities.list"),
    operation("programs.list"),
    operation("programs.get"),
  ],
};
