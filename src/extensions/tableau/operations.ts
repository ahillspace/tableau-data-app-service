import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const empty = z.strictObject({});
const luid = z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const wireCount = z.union([
  count,
  z
    .string()
    .regex(/^\d{1,16}$/)
    .refine((v) => Number.isSafeInteger(Number(v))),
]);
const nativeBool = z.union([z.boolean(), z.enum(["true", "false"])]);
const nativeNumber = z.union([z.number().finite(), z.string().regex(/^\d+(?:\.\d+)?$/)]);
const reference = z.object({ id: luid });
const projectReference = z.object({ id: luid, name: z.string().optional() });
const view = z.object({
  id: luid,
  name: z.string(),
  contentUrl: z.string().optional(),
  viewUrlName: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  workbook: reference.optional(),
  project: projectReference.optional(),
  owner: reference.optional(),
  usage: z.object({ totalViewCount: wireCount }).optional(),
});
const workbook = z.object({
  id: luid,
  name: z.string(),
  description: z.string().optional(),
  contentUrl: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  showTabs: nativeBool.optional(),
  size: nativeNumber.optional(),
  defaultViewId: luid.optional(),
  project: projectReference.optional(),
  owner: reference.optional(),
});
const datasource = z.object({
  id: luid,
  name: z.string(),
  description: z.string().optional(),
  type: z.string().optional(),
  contentUrl: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  size: nativeNumber.optional(),
  hasExtracts: nativeBool.optional(),
  isCertified: nativeBool.optional(),
  certificationNote: z.string().optional(),
  project: projectReference.optional(),
  owner: reference.optional(),
});
const project = z.object({
  id: luid,
  name: z.string(),
  description: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  parentProjectId: luid.optional(),
  controllingPermissionsProjectId: luid.optional(),
  contentPermissions: z.string().optional(),
  topLevelProject: nativeBool.optional(),
  owner: reference.optional(),
  contentCounts: z
    .object({
      projectCount: wireCount.optional(),
      workbookCount: wireCount.optional(),
      viewCount: wireCount.optional(),
      datasourceCount: wireCount.optional(),
    })
    .optional(),
});
const paging = {
  pageNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(1),
  pageSize: z.number().int().min(1).max(1000).default(100),
};
const pagination = z.object({
  pageNumber: count,
  pageSize: count,
  totalAvailable: count,
  nextPageNumber: count.nullable(),
});
const requirements = {
  authentication: ["tableau_pat"] as const,
  credentialPlacements: ["header"] as const,
  connection: true,
};
const errors = [
  "tableau-http-error",
  "tableau-rate-limited",
  "tableau-invalid-response",
  "tableau-response-too-large",
];
function invalid() {
  return new ServiceError(
    502,
    "tableau-invalid-response",
    "Tableau returned an unexpected inventory response",
    { upstream: "may-have-been-sent" },
  );
}
async function read(c: ProviderContext, path: string) {
  return readProviderJson(
    await c.upstream.request({ path, method: "GET", headers: [["accept", "application/json"]] }),
    "Tableau",
  );
}
/** These shapes are source-backed JSON forms: singular collection wrappers, and documented direct view arrays. */
function rows<R extends z.ZodType>(
  raw: unknown,
  singular: string,
  row: R,
  direct = false,
  empty = false,
): z.output<R>[] {
  let values: unknown;
  if (direct && Array.isArray(raw)) values = raw;
  else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const object = raw as Record<string, unknown>;
    values = object[singular];
    if (values === undefined && Object.keys(object).length === 0 && empty) values = [];
  }
  const parsed = z.array(row).max(10000).safeParse(values);
  if (!parsed.success) throw invalid();
  return parsed.data;
}
function list<I extends z.ZodType, R extends z.ZodType>(config: {
  name: string;
  collection: string;
  singular: string;
  row: R;
  input: I;
  path: (input: z.output<I>) => string;
  example: z.JSONType;
  unpaged?: boolean;
  direct?: boolean;
}) {
  const output = config.unpaged
    ? z.object({ items: z.array(config.row) })
    : z.object({ items: z.array(config.row), pagination });
  return defineOperation({
    name: `tableau.${config.name}`,
    contractMajor: 1,
    description: `Read permission-filtered Tableau ${config.name} within the authenticated definition's fixed site`,
    requirements,
    options: empty,
    input: config.input,
    output,
    example: config.example,
    errors,
    async run(c) {
      const body = await read(c, config.path(c.input));
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        !Object.hasOwn(body, config.collection)
      )
        throw invalid();
      const raw = body as Record<string, unknown>;
      if (config.unpaged)
        return {
          items: rows(
            raw[config.collection],
            config.singular,
            config.row,
            config.direct,
            true,
          ) as z.input<R>[],
        };
      const parsed = z
        .object({ pageNumber: wireCount, pageSize: wireCount, totalAvailable: wireCount })
        .safeParse(raw.pagination);
      if (!parsed.success) throw invalid();
      const p = {
        pageNumber: Number(parsed.data.pageNumber),
        pageSize: Number(parsed.data.pageSize),
        totalAvailable: Number(parsed.data.totalAvailable),
      };
      const input = c.input as { pageNumber: number; pageSize: number };
      if (
        p.pageNumber !== input.pageNumber ||
        p.pageSize !== input.pageSize ||
        p.pageSize < 1 ||
        p.pageSize > 1000
      )
        throw invalid();
      const items = rows(
        raw[config.collection],
        config.singular,
        config.row,
        config.direct,
        p.totalAvailable === 0,
      );
      if (items.length > p.pageSize) throw invalid();
      return {
        items: items as z.input<R>[],
        pagination: {
          ...p,
          nextPageNumber:
            BigInt(p.pageNumber) * BigInt(p.pageSize) < BigInt(p.totalAvailable)
              ? p.pageNumber + 1
              : null,
        },
      };
    },
  });
}
function single<R extends z.ZodType>(name: string, key: string, row: R, usage = false) {
  return defineOperation({
    name: `tableau.${name}`,
    contractMajor: 1,
    description: `Read projected ${key} metadata by LUID within the authenticated fixed site`,
    requirements,
    options: empty,
    input: z.strictObject({
      id: luid,
      ...(usage ? { includeUsageStatistics: z.boolean().default(false) } : {}),
    }),
    output: row,
    example: { id: "11111111-1111-4111-8111-111111111111" },
    errors,
    async run(c) {
      const input = c.input as { id: string; includeUsageStatistics?: boolean };
      const q = usage
        ? `?${new URLSearchParams({ includeUsageStatistics: String(input.includeUsageStatistics) })}`
        : "";
      const body = await read(
        c,
        `/${key === "datasource" ? "datasources" : `${key}s`}/${input.id}${q}`,
      );
      if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid();
      const parsed = row.safeParse((body as Record<string, unknown>)[key]);
      if (!parsed.success || (parsed.data as { id?: string }).id !== input.id) throw invalid();
      return parsed.data as z.input<R>;
    },
  });
}
const pagePath = (resource: string) => (i: { pageNumber: number; pageSize: number }) =>
  `/${resource}?${new URLSearchParams({ pageNumber: String(i.pageNumber), pageSize: String(i.pageSize) })}`;
export const tableauProvider: ProviderPackage = {
  id: "tableau",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    list({
      name: "projects.list",
      collection: "projects",
      singular: "project",
      row: project,
      input: z.strictObject(paging),
      path: pagePath("projects"),
      example: {},
    }),
    list({
      name: "workbooks.list",
      collection: "workbooks",
      singular: "workbook",
      row: workbook,
      input: z.strictObject(paging),
      path: pagePath("workbooks"),
      example: {},
    }),
    single("workbooks.get", "workbook", workbook),
    list({
      name: "views.list",
      collection: "views",
      singular: "view",
      row: view,
      input: z.strictObject({ ...paging, includeUsageStatistics: z.boolean().default(false) }),
      path: (i) => `${pagePath("views")(i)}&includeUsageStatistics=${i.includeUsageStatistics}`,
      example: {},
      direct: true,
    }),
    single("views.get", "view", view, true),
    list({
      name: "workbooks.views",
      collection: "views",
      singular: "view",
      row: view,
      input: z.strictObject({
        workbookId: luid,
        includeUsageStatistics: z.boolean().default(false),
      }),
      path: (i) =>
        `/workbooks/${i.workbookId}/views?${new URLSearchParams({ includeUsageStatistics: String(i.includeUsageStatistics) })}`,
      example: { workbookId: "11111111-1111-4111-8111-111111111111" },
      unpaged: true,
      direct: true,
    }),
    list({
      name: "datasources.list",
      collection: "datasources",
      singular: "datasource",
      row: datasource,
      input: z.strictObject(paging),
      path: pagePath("datasources"),
      example: {},
    }),
    single("datasources.get", "datasource", datasource),
  ],
};
