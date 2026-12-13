import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.harvestapp.com/v2",
  identityHost = "https://id.getharvest.com/api/v2";
const id = z.int().positive().max(Number.MAX_SAFE_INTEGER);
const userAgent = z
  .string()
  .min(5)
  .max(200)
  .regex(/^[^\r\n\0]+ \([^()\r\n\0]+\)$/);
const identityOptions = z.strictObject({ userAgent });
const options = identityOptions.extend({ accountId: id });
const empty = z.strictObject({});
const paging = {
  perPage: z.int().min(1).max(200).default(100),
  cursor: z.string().min(1).max(32768).optional(),
};
const date = z.iso.date();
const range = { from: date, to: date };
const validRange = (i: { from: string; to: string }) => {
  const duration = Date.parse(i.to) - Date.parse(i.from);
  return duration >= 0 && duration <= 364 * 86400000;
};
const client = z.object({
  id,
  name: z.string(),
  is_active: z.boolean().optional(),
  currency: z.string().nullish(),
});
const project = z.object({
  id,
  name: z.string(),
  code: z.string().nullish(),
  is_active: z.boolean().optional(),
  is_billable: z.boolean().optional(),
  client: z.object({ id, name: z.string() }).optional(),
  starts_on: z.string().nullish(),
  ends_on: z.string().nullish(),
  currency: z.string().nullish(),
});
const user = z.object({
  id,
  first_name: z.string(),
  last_name: z.string(),
  is_active: z.boolean().optional(),
  is_admin: z.boolean().optional(),
  is_project_manager: z.boolean().optional(),
});
const reference = z.object({ id, name: z.string() });
const entry = z.object({
  id,
  spent_date: z.string(),
  hours: z.number(),
  rounded_hours: z.number().optional(),
  is_running: z.boolean().optional(),
  billable: z.boolean().optional(),
  is_billed: z.boolean().optional(),
  is_locked: z.boolean().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  user: reference.optional(),
  client: reference.optional(),
  project: reference.optional(),
  task: reference.optional(),
});
const report = z.object({
  project_id: id,
  project_name: z.string(),
  client_id: id,
  client_name: z.string(),
  total_hours: z.number(),
  billable_hours: z.number(),
  currency: z.string().nullish(),
  billable_amount: z.number().nullish(),
  scheduled_hours: z.number().nullish(),
});
const pagination = z.object({
  page: z.int().positive().nullish(),
  per_page: z.int().positive().nullish(),
  total_pages: z.int().nonnegative().nullish(),
  total_entries: z.int().nonnegative().nullish(),
});
const cursorShape = z.object({ links: z.object({ next: z.string().nullable() }) });
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Harvest returned an unexpected reporting envelope or continuation",
    { upstream: "may-have-been-sent" },
  );
}
function badCursor() {
  return new ServiceError(
    400,
    "invalid-input",
    "Expected Harvest pagination for the same v2 resource and original filters",
    { upstream: "not-sent" },
  );
}
function checkedPath(cursor: string, path: string, query: URLSearchParams) {
  let u: URL;
  try {
    u = new URL(cursor);
  } catch {
    throw badCursor();
  }
  if (
    u.origin !== "https://api.harvestapp.com" ||
    u.pathname !== `/v2${path}` ||
    u.username ||
    u.password ||
    u.hash
  )
    throw badCursor();
  for (const [k] of u.searchParams)
    if (
      (!query.has(k) && !["cursor", "page", "ref"].includes(k)) ||
      u.searchParams.getAll(k).length !== 1
    )
      throw badCursor();
  for (const [k, v] of query) if (u.searchParams.get(k) !== v) throw badCursor();
  const page = u.searchParams.get("page"),
    token = u.searchParams.get("cursor");
  if (
    (page !== null && token !== null) ||
    (!page && !token) ||
    (page !== null && !/^[1-9][0-9]*$/.test(page)) ||
    (token !== null && token.length > 16384)
  )
    throw badCursor();
  return path + u.search;
}
function operation<I extends z.ZodType, O extends z.ZodType, W extends z.ZodType>(c: {
  name: string;
  description: string;
  input: I;
  output: O;
  options: W;
  example: z.JSONType;
  identity?: boolean;
  path(i: z.output<I>): string;
  query?(i: z.output<I>): URLSearchParams;
  key?: string;
  item?: z.ZodType;
}) {
  return defineOperation({
    name: c.name,
    description: c.description,
    contractMajor: 1,
    requirements: {
      authentication: ["static"],
      connection: true,
      apiHosts: [c.identity ? identityHost : host],
    },
    options: c.options,
    input: c.input,
    output: c.output,
    example: c.example,
    errors: [
      "invalid-input",
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(context) {
      const path = c.path(context.input),
        query = c.query?.(context.input);
      const cursor = (context.input as { cursor?: string }).cursor;
      const target =
        cursor && query ? checkedPath(cursor, path, query) : query ? `${path}?${query}` : path;
      const o = context.options as { userAgent: string; accountId?: number };
      const raw = await readProviderJson(
        await context.upstream.request({
          host: c.identity ? identityHost : host,
          path: target,
          method: "GET",
          headers: [
            ["accept", "application/json"],
            ["User-Agent", o.userAgent],
            ...(c.identity
              ? []
              : [["Harvest-Account-Id", String(o.accountId)] as [string, string]]),
          ],
        }),
      );
      let value = raw;
      if (c.key && c.item && query) {
        const p = pagination
          .extend({ [c.key]: z.array(c.item), ...cursorShape.shape })
          .safeParse(raw);
        if (!p.success) throw invalid();
        const items = (p.data as Record<string, unknown>)[c.key];
        if (!Array.isArray(items) || items.length > (context.input as { perPage: number }).perPage)
          throw invalid();
        const next = p.data.links.next;
        if (next !== null)
          try {
            checkedPath(next, path, query);
          } catch {
            throw invalid();
          }
        value = {
          items,
          nextCursor: next,
          pagination: {
            page: p.data.page ?? null,
            perPage: p.data.per_page ?? null,
            totalPages: p.data.total_pages ?? null,
            totalEntries: p.data.total_entries ?? null,
          },
        };
      }
      const p = c.output.safeParse(value);
      if (!p.success) throw invalid();
      if (c.name.endsWith(".get")) {
        const expected =
          (context.input as { projectId?: number; timeEntryId?: number }).projectId ??
          (context.input as { timeEntryId?: number }).timeEntryId;
        if ((p.data as { id: number }).id !== expected) throw invalid();
      }
      return p.data as z.input<O>;
    },
  });
}
function pageOutput<T extends z.ZodType>(item: T) {
  return z.object({
    items: z.array(item),
    nextCursor: z.string().nullable(),
    pagination: z.object({
      page: z.int().nullable(),
      perPage: z.int().nullable(),
      totalPages: z.int().nullable(),
      totalEntries: z.int().nullable(),
    }),
  });
}
const pageQuery = (i: { perPage: number }, filters: Record<string, string> = {}) =>
  new URLSearchParams({ per_page: String(i.perPage), ...filters });
const timeInput = z
  .strictObject({ ...range, ...paging, projectId: id.optional(), userId: id.optional() })
  .refine(validRange);
const reportInput = z.strictObject({ ...range, ...paging }).refine(validRange);
const rangeQuery = (i: { from: string; to: string }) => ({
  from: i.from.replaceAll("-", ""),
  to: i.to.replaceAll("-", ""),
});
export const harvestProvider: ProviderPackage = {
  id: "harvest",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "harvest.accounts.list",
      description:
        "Discover authorized account IDs from Harvest ID without sending an account selector or exposing user email.",
      input: empty,
      options: identityOptions,
      output: z.object({
        accounts: z.array(z.object({ id, name: z.string(), product: z.string() })),
      }),
      example: {},
      identity: true,
      path: () => "/accounts",
    }),
    operation({
      name: "harvest.projects.list",
      description: "Read one active/archived project page with account fixed in binding options.",
      input: z.strictObject({ ...paging, isActive: z.boolean().default(true) }),
      options,
      output: pageOutput(project),
      example: { perPage: 100 },
      path: () => "/projects",
      query: (i) => pageQuery(i, { is_active: String(i.isActive) }),
      key: "projects",
      item: project,
    }),
    operation({
      name: "harvest.projects.get",
      description: "Read one project's compact reporting metadata without rates or private notes.",
      input: z.strictObject({ projectId: id }),
      options,
      output: project,
      example: { projectId: 42 },
      path: (i) => `/projects/${i.projectId}`,
    }),
    operation({
      name: "harvest.clients.list",
      description: "Read one client identity page without contact details.",
      input: z.strictObject({ ...paging, isActive: z.boolean().default(true) }),
      options,
      output: pageOutput(client),
      example: { perPage: 100 },
      path: () => "/clients",
      query: (i) => pageQuery(i, { is_active: String(i.isActive) }),
      key: "clients",
      item: client,
    }),
    operation({
      name: "harvest.users.list",
      description:
        "Read one account user-name page, omitting email, cost/billing rates and avatar URLs.",
      input: z.strictObject({ ...paging, isActive: z.boolean().default(true) }),
      options,
      output: pageOutput(user),
      example: { perPage: 100 },
      path: () => "/users",
      query: (i) => pageQuery(i, { is_active: String(i.isActive) }),
      key: "users",
      item: user,
    }),
    operation({
      name: "harvest.time-entries.list",
      description:
        "Read one explicit <=365-day time-entry window with optional project/user filters and provider pagination.",
      input: timeInput,
      options,
      output: pageOutput(entry),
      example: { from: "2026-11-01", to: "2026-11-24" },
      path: () => "/time_entries",
      query: (i) =>
        pageQuery(i, {
          ...rangeQuery(i),
          ...(i.projectId === undefined ? {} : { project_id: String(i.projectId) }),
          ...(i.userId === undefined ? {} : { user_id: String(i.userId) }),
        }),
      key: "time_entries",
      item: entry,
    }),
    operation({
      name: "harvest.time-entries.get",
      description:
        "Read one time entry's reporting fields without timer actions or free-form notes.",
      input: z.strictObject({ timeEntryId: id }),
      options,
      output: entry,
      example: { timeEntryId: 42 },
      path: (i) => `/time_entries/${i.timeEntryId}`,
    }),
    operation({
      name: "harvest.reports.projects",
      description:
        "Read one <=365-day project time report page with currency-aware billable totals.",
      input: reportInput,
      options,
      output: pageOutput(report),
      example: { from: "2026-11-01", to: "2026-11-24" },
      path: () => "/reports/time/projects",
      query: (i) => pageQuery(i, rangeQuery(i)),
      key: "results",
      item: report,
    }),
  ],
};
