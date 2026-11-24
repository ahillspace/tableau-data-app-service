import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const smartsheetOrigins = {
  us: "https://api.smartsheet.com/2.0",
  eu: "https://api.smartsheet.eu/2.0",
  au: "https://api.smartsheet.au/2.0",
} as const;
const id = z
  .string()
  .regex(/^[1-9]\d{0,15}$/)
  .refine((v) => Number.isSafeInteger(Number(v)), "ID must be an exact safe integer");
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const reference = z.object({
  id: integer,
  name: z.string().optional(),
  type: z.string().optional(),
  resourceType: z.string().optional(),
  accessLevel: z.string().optional(),
  version: integer.optional(),
  createdAt: z.string().optional(),
  modifiedAt: z.string().optional(),
});
const column = z.object({
  id: integer,
  index: integer.optional(),
  title: z.string().optional(),
  type: z.string().optional(),
  primary: z.boolean().optional(),
  options: z.array(z.string()).optional(),
  systemColumnType: z.string().optional(),
  formula: z.string().optional(),
  hidden: z.boolean().optional(),
  locked: z.boolean().optional(),
  width: integer.optional(),
  symbol: z.string().optional(),
  validation: z.boolean().optional(),
});
const cell = z.object({
  columnId: integer,
  value: z.json().optional(),
  objectValue: z.json().optional(),
  displayValue: z.string().optional(),
  formula: z.string().optional(),
  strict: z.boolean().optional(),
  format: z.string().optional(),
  columnType: z.string().optional(),
  virtualColumnId: z
    .number()
    .int()
    .min(Number.MIN_SAFE_INTEGER)
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  hyperlink: z
    .object({
      url: z.string().optional(),
      sheetId: integer.optional(),
      reportId: integer.optional(),
    })
    .optional(),
});
const row = z.object({
  id: integer,
  sheetId: integer.optional(),
  rowNumber: integer.optional(),
  parentId: integer.optional(),
  siblingId: integer.optional(),
  expanded: z.boolean().optional(),
  locked: z.boolean().optional(),
  filteredOut: z.boolean().optional(),
  createdAt: z.string().optional(),
  modifiedAt: z.string().optional(),
  cells: z.array(cell),
});
const sheet = reference.extend({
  version: integer.optional(),
  totalRowCount: integer.optional(),
  columns: z.array(column).optional(),
  rows: z.array(row).optional(),
  effectiveAttachmentOptions: z.array(z.string()).optional(),
});
const page = {
  page: z.number().int().min(1).max(100000).default(1),
  pageSize: z.number().int().min(1).max(1000).default(100),
};
const marker = {
  lastKey: z.string().min(1).max(8192).optional(),
  maxItems: z.number().int().min(100).max(1000).multipleOf(100).default(100),
};
const list = (item: z.ZodType) =>
  z.object({
    data: z.array(item),
    pageNumber: integer,
    pageSize: integer.nullable(),
    totalPages: integer,
    totalCount: integer,
  });
const marked = z.object({ data: z.array(reference), lastKey: z.string().nullable().optional() });
const ids = z.array(id).min(1).max(100).optional();
const modified = z.iso.datetime({ offset: true }).optional();
type Descriptor = {
  name: string;
  path: string;
  input: z.ZodType;
  output: z.ZodType;
  example: z.JSONType;
  query?: Record<string, string>;
  sheet?: boolean;
};
const descriptors: Descriptor[] = [
  {
    name: "sheets.list",
    path: "/sheets",
    input: z.strictObject({ ...page, modifiedSince: modified }),
    output: list(reference),
    example: {},
  },
  {
    name: "sheets.get",
    path: "/sheets/{sheetId}",
    input: z.strictObject({
      sheetId: id,
      ...page,
      columnIds: ids,
      rowIds: ids,
      rowsModifiedSince: modified,
      ifVersionAfter: integer.optional(),
    }),
    output: sheet.partial({ id: true }),
    example: { sheetId: "123" },
    query: { include: "objectValue,columnType", level: "2" },
    sheet: true,
  },
  {
    name: "sheets.version",
    path: "/sheets/{sheetId}/version",
    input: z.strictObject({ sheetId: id }),
    output: z.object({ version: integer }),
    example: { sheetId: "123" },
  },
  {
    name: "rows.get",
    path: "/sheets/{sheetId}/rows/{rowId}",
    input: z.strictObject({ sheetId: id, rowId: id }),
    output: row,
    example: { sheetId: "123", rowId: "456" },
    query: { include: "objectValue,columnType", level: "2" },
  },
  {
    name: "columns.list",
    path: "/sheets/{sheetId}/columns",
    input: z.strictObject({ sheetId: id, ...page }),
    output: list(column),
    example: { sheetId: "123" },
  },
  {
    name: "columns.get",
    path: "/sheets/{sheetId}/columns/{columnId}",
    input: z.strictObject({ sheetId: id, columnId: id }),
    output: column,
    example: { sheetId: "123", columnId: "456" },
  },
  {
    name: "reports.list",
    path: "/reports",
    input: z.strictObject({ ...page }),
    output: list(reference),
    example: {},
  },
  {
    name: "reports.get",
    path: "/reports/{reportId}",
    input: z.strictObject({ reportId: id, ...page }),
    output: sheet.extend({
      columns: z
        .array(
          column.partial({ id: true }).extend({
            virtualId: z.number().int().optional(),
            sheetNameColumn: z.boolean().optional(),
          }),
        )
        .optional(),
    }),
    example: { reportId: "123" },
    query: { include: "objectValue", level: "3" },
  },
  {
    name: "workspaces.list",
    path: "/workspaces",
    input: z.strictObject(marker),
    output: marked,
    example: {},
  },
  ...(["workspaces", "folders"] as const).flatMap((resource): Descriptor[] => {
    const key = resource === "workspaces" ? "workspaceId" : "folderId";
    return [
      {
        name: `${resource}.get`,
        path: `/${resource}/{${key}}/metadata`,
        input: z.strictObject({ [key]: id }),
        output: reference,
        example: { [key]: "123" },
      },
      {
        name: `${resource}.children`,
        path: `/${resource}/{${key}}/children`,
        input: z.strictObject({
          [key]: id,
          ...marker,
          childrenResourceTypes: z
            .array(z.enum(["sheets", "reports", "sights", "folders"]))
            .min(1)
            .max(4)
            .optional(),
        }),
        output: marked,
        example: { [key]: "123" },
      },
    ];
  }),
];
function operation(d: Descriptor) {
  const fields = [...d.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  return defineOperation({
    name: `smartsheet.${d.name}`,
    contractMajor: 1,
    description: `Read Smartsheet ${d.name}; one bounded JSON page with native cell values. Explicit regional origin, no automatic pagination or retries.`,
    requirements: { authentication: ["static", "authorization_code"], connection: true },
    options: z.strictObject({ region: z.enum(["us", "eu", "au"]).default("us") }),
    input: d.input,
    output: z.object({
      data: d.output,
      unchanged: z.boolean().optional(),
      nextPage: integer.optional(),
    }),
    example: d.example,
    errors: [
      "smartsheet-http-error",
      "smartsheet-rate-limited",
      "smartsheet-invalid-response",
      "smartsheet-response-too-large",
    ],
    async run({ input: supplied, options, upstream }) {
      const input = supplied as Record<string, unknown>;
      const path = d.path.replace(/\{([^}]+)\}/g, (_, key: string) =>
        encodeURIComponent(String(input[key])),
      );
      const query = new URLSearchParams(d.query);
      for (const [key, value] of Object.entries(input))
        if (!fields.includes(key) && value !== undefined)
          query.set(key, Array.isArray(value) ? value.join(",") : String(value));
      const response = await upstream.request({
        host: smartsheetOrigins[options.region],
        method: "GET",
        path: `${path}${query.size ? `?${query}` : ""}`,
        headers: [["accept", "application/json"]],
      });
      if (response.status === 429) {
        response.body.destroy();
        throw new ServiceError(
          429,
          "smartsheet-rate-limited",
          "Smartsheet rate limit exceeded; wait at least 60 seconds before another request",
          { upstream: "may-have-been-sent", retryAfterSeconds: 60 },
        );
      }
      const raw = await readProviderJson(response, "Smartsheet");
      const parsed = d.output.safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "smartsheet-invalid-response",
          "Smartsheet returned an unexpected data envelope",
          { upstream: "may-have-been-sent" },
        );
      const data = parsed.data as Record<string, unknown>;
      if (
        d.sheet &&
        data.id === undefined &&
        !(
          typeof input.ifVersionAfter === "number" &&
          data.version === input.ifVersionAfter &&
          data.rows === undefined &&
          data.columns === undefined
        )
      )
        throw new ServiceError(
          502,
          "smartsheet-invalid-response",
          "Smartsheet returned incomplete sheet identity",
          { upstream: "may-have-been-sent" },
        );
      const nextPage =
        typeof data.pageNumber === "number" &&
        typeof data.totalPages === "number" &&
        data.pageNumber < data.totalPages
          ? data.pageNumber + 1
          : undefined;
      return {
        data: parsed.data,
        ...(d.sheet ? { unchanged: data.id === undefined } : {}),
        ...(nextPage ? { nextPage } : {}),
      };
    },
  });
}
export const smartsheetProvider: ProviderPackage = {
  id: "smartsheet",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: descriptors.map(operation),
};
