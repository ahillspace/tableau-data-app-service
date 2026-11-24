import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation } from "../provider.ts";

const host = "https://graph.microsoft.com/v1.0";
const empty = z.strictObject({});
const top = z.number().int().min(1).max(999).default(100);
const cursor = z.string().min(1).max(16384).optional();
const window = z
  .strictObject({
    since: z.iso.datetime({ offset: true }),
    until: z.iso.datetime({ offset: true }),
    top,
    cursor,
  })
  .refine((i) => Date.parse(i.since) < Date.parse(i.until), "since must precede until");
const user = z.object({
  id: z.string(),
  displayName: z.string().nullable().optional(),
  accountEnabled: z.boolean().nullable().optional(),
  userType: z.string().nullable().optional(),
  createdDateTime: z.string().nullable().optional(),
  department: z.string().nullable().optional(),
  jobTitle: z.string().nullable().optional(),
});
const group = z.object({
  id: z.string(),
  displayName: z.string().nullable().optional(),
  createdDateTime: z.string().nullable().optional(),
  groupTypes: z.array(z.string()).optional(),
  securityEnabled: z.boolean().nullable().optional(),
  mailEnabled: z.boolean().nullable().optional(),
  visibility: z.string().nullable().optional(),
});
const signIn = z.object({
  id: z.string(),
  createdDateTime: z.string(),
  userId: z.string().nullable().optional(),
  appId: z.string().nullable().optional(),
  appDisplayName: z.string().nullable().optional(),
  resourceId: z.string().nullable().optional(),
  resourceDisplayName: z.string().nullable().optional(),
  isInteractive: z.boolean().optional(),
  clientAppUsed: z.string().optional(),
  status: z.object({ errorCode: z.number().int() }),
});
const audit = z.object({
  id: z.string(),
  activityDateTime: z.string(),
  activityDisplayName: z.string().optional(),
  category: z.string().optional(),
  loggedByService: z.string().optional(),
  operationType: z.string().optional(),
  result: z.string().optional(),
  initiatedBy: z
    .object({
      user: z.object({ id: z.string().nullable().optional() }).nullable().optional(),
      app: z
        .object({
          appId: z.string().nullable().optional(),
          servicePrincipalId: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
    })
    .optional(),
  targetResources: z
    .array(
      z.object({ id: z.string().nullable().optional(), type: z.string().nullable().optional() }),
    )
    .optional(),
});
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Microsoft Graph returned an unexpected identity reporting response",
    { upstream: "may-have-been-sent" },
  );
}
function badCursor() {
  return new ServiceError(
    400,
    "invalid-input",
    "Expected Graph continuation for the same resource and original query",
    { upstream: "not-sent" },
  );
}
// Kept independent of the delegated file helper so identity reads do not broaden workbook authorization.
function continuation(next: string, path: string, query: URLSearchParams) {
  let url: URL;
  try {
    url = new URL(next);
  } catch {
    throw badCursor();
  }
  if (
    url.origin !== "https://graph.microsoft.com" ||
    url.pathname !== `/v1.0${path}` ||
    url.username ||
    url.password ||
    url.hash
  )
    throw badCursor();
  for (const [key, value] of query) if (url.searchParams.get(key) !== value) throw badCursor();
  for (const [key] of url.searchParams)
    if (url.searchParams.getAll(key).length !== 1 || (!query.has(key) && key !== "$skiptoken"))
      throw badCursor();
  const token = url.searchParams.get("$skiptoken");
  if (!token) throw badCursor();
  return path + url.search;
}
function reporting<I extends z.ZodType, R extends z.ZodType>(config: {
  name: string;
  path: string;
  input: I;
  row: R;
  query: (i: z.output<I>) => URLSearchParams;
  example: z.JSONType;
  count?: boolean;
  signIns?: boolean;
}) {
  const output = config.count
    ? z.object({ count: z.number().int().nonnegative() })
    : z.object({ value: z.array(config.row), cursor: z.string().nullable() });
  return defineOperation({
    name: `microsoft-graph.entra.${config.name}`,
    contractMajor: 1,
    description: `Read Entra ${config.name} within the connected operator-selected tenant`,
    requirements: {
      apiHosts: [host],
      authentication: ["authorization_code", "client_credentials"],
      credentialPlacements: ["bearer"],
      connection: true,
    },
    options: empty,
    input: config.input,
    output,
    example: config.example,
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(context) {
      const query = config.query(context.input);
      const next = (context.input as { cursor?: string }).cursor;
      const target = next ? continuation(next, config.path, query) : `${config.path}?${query}`;
      const response = await context.upstream.request({
        host,
        path: target,
        method: "GET",
        headers: [
          ["accept", "application/json"],
          ...(config.count ? [["ConsistencyLevel", "eventual"] as [string, string]] : []),
        ],
      });
      let body = await readProviderJson(response);
      if (config.signIns) {
        const raw = z.object({ value: z.array(signIn) }).safeParse(body);
        if (!raw.success) throw invalid();
        body = {
          ...(body as object),
          value: raw.data.value.map((e) => ({
            ...e,
            normalizedOutcome: e.status.errorCode === 0 ? "success" : "failure",
          })),
        };
      }
      if (config.count) {
        const parsed = z
          .object({ "@odata.count": z.number().int().nonnegative(), value: z.array(z.unknown()) })
          .safeParse(body);
        if (!parsed.success) throw invalid();
        return { count: parsed.data["@odata.count"] };
      }
      const parsed = z
        .object({ value: z.array(config.row), "@odata.nextLink": z.string().max(16384).optional() })
        .safeParse(body);
      if (!parsed.success) throw invalid();
      const link = parsed.data["@odata.nextLink"];
      if (link) {
        try {
          continuation(link, config.path, query);
          if (next === link) throw invalid();
        } catch {
          throw invalid();
        }
      }
      return { value: parsed.data.value as z.input<R>[], cursor: link ?? null };
    },
  });
}
const listing = z.strictObject({ top, cursor });
const directoryQuery = (select: string) => (i: z.output<typeof listing>) =>
  new URLSearchParams({ $select: select, $top: String(i.top) });
const userSelect = "id,displayName,accountEnabled,userType,createdDateTime,department,jobTitle";
const groupSelect =
  "id,displayName,createdDateTime,groupTypes,securityEnabled,mailEnabled,visibility";
const counts = () => new URLSearchParams({ $count: "true", $select: "id", $top: "1" });
const rangeQuery = (field: string) => (i: z.output<typeof window>) =>
  new URLSearchParams({
    $filter: `${field} ge ${i.since} and ${field} le ${i.until}`,
    $top: String(i.top),
  });
const example = { since: "2026-11-01T00:00:00Z", until: "2026-11-02T00:00:00Z" };
// Numeric error codes are preserved; a nonzero error is not necessarily a policy block.
const normalizedSignIn = signIn.extend({ normalizedOutcome: z.enum(["success", "failure"]) });
const signInOperation = reporting({
  name: "sign-ins.list",
  path: "/auditLogs/signIns",
  input: window,
  row: normalizedSignIn,
  query: rangeQuery("createdDateTime"),
  example,
  signIns: true,
});
export const identityReportingOperations = [
  reporting({
    name: "users.list",
    path: "/users",
    input: listing,
    row: user,
    query: directoryQuery(userSelect),
    example: {},
  }),
  reporting({
    name: "groups.list",
    path: "/groups",
    input: listing,
    row: group,
    query: directoryQuery(groupSelect),
    example: {},
  }),
  reporting({
    name: "users.count",
    path: "/users",
    input: empty,
    row: user,
    query: counts,
    example: {},
    count: true,
  }),
  reporting({
    name: "groups.count",
    path: "/groups",
    input: empty,
    row: group,
    query: counts,
    example: {},
    count: true,
  }),
  signInOperation,
  reporting({
    name: "directory-audits.list",
    path: "/auditLogs/directoryAudits",
    input: window,
    row: audit,
    query: rangeQuery("activityDateTime"),
    example,
  }),
];
