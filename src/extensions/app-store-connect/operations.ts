import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.appstoreconnect.apple.com/v1";
const id = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]*$/);
const appId = z.string().regex(/^[1-9][0-9]{0,19}$/);
const base = z.strictObject({ appId });
const input = z.strictObject({
  limit: z.int().min(1).max(50).default(25),
  cursor: z.string().min(1).max(16384).optional(),
});
const requirements = {
  authentication: ["signed_jwt_direct"],
  credentialPlacements: ["bearer"],
  connection: true,
} as const;
const errors = [
  "appstoreconnect-http-error",
  "appstoreconnect-rate-limited",
  "appstoreconnect-invalid-response",
  "appstoreconnect-response-too-large",
];
function invalid() {
  return new ServiceError(
    502,
    "appstoreconnect-invalid-response",
    "App Store Connect returned invalid or out-of-bound report metadata",
    { upstream: "may-have-been-sent" },
  );
}
function cursorPath(cursor: string, path: string, limit: number) {
  let u: URL;
  try {
    u = new URL(cursor);
  } catch {
    throw invalid();
  }
  if (
    u.origin !== new URL(host).origin ||
    u.pathname !== "/v1" + path ||
    u.hash ||
    u.username ||
    u.password ||
    u.searchParams.get("limit") !== String(limit) ||
    !u.searchParams.get("cursor") ||
    [...u.searchParams.keys()].some(
      (k) => !["cursor", "limit"].includes(k) || u.searchParams.getAll(k).length !== 1,
    )
  )
    throw invalid();
  return path + u.search;
}
const request = z.object({
  type: z.literal("analyticsReportRequests"),
  id,
  attributes: z.object({
    accessType: z.enum(["ONGOING", "ONE_TIME_SNAPSHOT"]),
    stoppedDueToInactivity: z.boolean(),
  }),
});
const report = z.object({
  type: z.literal("analyticsReports"),
  id,
  attributes: z.object({ name: z.string(), category: z.string() }),
});
const instance = z.object({
  type: z.literal("analyticsReportInstances"),
  id,
  attributes: z.object({
    granularity: z.enum(["DAILY", "WEEKLY", "MONTHLY"]),
    processingDate: z.iso.date(),
  }),
});
const version = z.object({
  type: z.literal("appStoreVersions"),
  id,
  attributes: z.object({
    platform: z.string(),
    versionString: z.string(),
    appStoreState: z.string().optional(),
    createdDate: z.string().optional(),
    releaseType: z.string().optional(),
    earliestReleaseDate: z.string().nullable().optional(),
    downloadable: z.boolean().optional(),
  }),
});
function list<S extends z.ZodObject>(
  name: string,
  schema: S,
  kind: "requests" | "reports" | "instances" | "versions",
) {
  return defineOperation({
    name: `app-store-connect.${name}`,
    contractMajor: 1,
    description:
      "Read one page of existing operator-bound app/report metadata; no generation or download",
    requirements,
    options: base.extend({
      ...(kind === "reports" ? { requestId: id } : kind === "instances" ? { reportId: id } : {}),
    }),
    input,
    output: z.object({ data: z.array(schema).max(50), next: z.string().nullable() }),
    example: { limit: 25 },
    errors,
    async run(c) {
      const o = c.options as { appId: string; requestId?: string; reportId?: string };
      const path =
        kind === "requests"
          ? `/apps/${o.appId}/analyticsReportRequests`
          : kind === "versions"
            ? `/apps/${o.appId}/appStoreVersions`
            : kind === "reports"
              ? `/analyticsReportRequests/${o.requestId}/reports`
              : `/analyticsReports/${o.reportId}/instances`;
      const target = c.input.cursor
        ? cursorPath(c.input.cursor, path, c.input.limit)
        : `${path}?limit=${c.input.limit}`;
      const raw = await readProviderJson(
        await c.upstream.request({
          host,
          path: target,
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
        "AppStoreConnect",
      );
      const parsed = z
        .object({
          data: z.array(schema).max(c.input.limit),
          links: z.object({ next: z.string().max(16384).nullable().optional() }).optional(),
        })
        .safeParse(raw);
      if (!parsed.success) throw invalid();
      const next = parsed.data.links?.next ?? null;
      if (next) {
        cursorPath(next, path, c.input.limit);
        if (next === c.input.cursor) throw invalid();
      }
      return { data: parsed.data.data as z.input<S>[], next };
    },
  });
}
export const appStoreConnectProvider: ProviderPackage = {
  id: "app-store-connect",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    list("report-requests.list", request, "requests"),
    list("reports.list", report, "reports"),
    list("report-instances.list", instance, "instances"),
    list("app-versions.list", version, "versions"),
  ],
};
