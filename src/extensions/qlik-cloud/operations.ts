import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const options = z.strictObject({
  tenantOrigin: z.url({ abort: true }).refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.origin === value &&
      !url.username &&
      !url.password &&
      !url.port &&
      /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.qlikcloud\.com$/.test(url.hostname)
    );
  }, "Use the exact commercial Qlik Cloud HTTPS tenant origin"),
  tenantId: id,
});
const base = {
  id,
  name: z.string(),
  tenantId: id,
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
};
const collection = z.object({
  ...base,
  type: z.enum(["private", "public", "favorite", "publicgoverned"]),
  itemCount: z.int().nonnegative(),
  full: z.boolean().optional(),
});
const item = z.object({
  ...base,
  resourceType: z.string(),
  resourceId: z.string().optional(),
  spaceId: id.optional(),
  isFavorited: z.boolean().optional(),
  collectionIds: z.array(z.string()).optional(),
  resourceCreatedAt: z.string().optional(),
  resourceUpdatedAt: z.string().optional(),
});
const space = z.object({ ...base, type: z.enum(["shared", "managed", "data"]).optional() });
const app = z.object({
  attributes: z.object({
    id,
    name: z.string().optional(),
    usage: z.string().optional(),
    encrypted: z.boolean().optional(),
    published: z.boolean().optional(),
    createdDate: z.string().optional(),
    modifiedDate: z.string().optional(),
    lastReloadTime: z.string().optional(),
    publishTime: z.string().optional(),
    originAppId: z.string().optional(),
    hasSectionAccess: z.boolean().optional(),
    isDirectQueryMode: z.boolean().optional(),
  }),
});
const pageInput = z.strictObject({
  limit: z.int().min(1).max(100).default(25),
  next: z.string().min(1).max(8192).optional(),
});
const requirements = {
  authentication: ["static"],
  credentialPlacements: ["bearer"],
  connection: true,
} as const;
const errors = [
  "qlik-http-error",
  "qlik-rate-limited",
  "qlik-invalid-response",
  "qlik-response-too-large",
];
function invalid() {
  return new ServiceError(
    502,
    "qlik-invalid-response",
    "Qlik Cloud returned invalid or out-of-tenant metadata",
    { upstream: "may-have-been-sent" },
  );
}
const links = z.object({ next: z.object({ href: z.string() }).optional() });
function continuation(
  value: { next?: { href: string } | undefined },
  origin: string,
  path: string,
  limit: number,
  previous?: string,
  appOnly = false,
): string | null {
  if (!value.next) return null;
  let url: URL;
  try {
    url = new URL(value.next.href, origin);
  } catch {
    throw invalid();
  }
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname !== `/api/v1${path}` ||
    [...url.searchParams.keys()].some(
      (key) => !["limit", "next", ...(appOnly ? ["resourceType"] : [])].includes(key),
    ) ||
    url.searchParams.getAll("next").length !== 1 ||
    url.searchParams.getAll("limit").length > 1 ||
    url.searchParams.getAll("resourceType").length > 1 ||
    (url.searchParams.has("resourceType") && url.searchParams.get("resourceType") !== "app") ||
    (url.searchParams.has("limit") && url.searchParams.get("limit") !== String(limit))
  )
    throw invalid();
  const next = z.string().min(1).max(8192).safeParse(url.searchParams.get("next"));
  if (!next.success || next.data === previous) throw invalid();
  return next.data;
}
function list<S extends z.ZodObject>(resource: string, schema: S, appOnly = false) {
  const path = appOnly ? "/items" : `/${resource}`;
  return defineOperation({
    name: `qlik-cloud.${resource}.list`,
    contractMajor: 1,
    description: `Read one projected REST ${resource} page from the fixed Qlik Cloud tenant; not Engine data`,
    requirements,
    options,
    input: pageInput,
    output: z.object({ data: z.array(schema).max(100), next: z.string().nullable() }),
    example: { limit: 25 },
    errors,
    async run(context) {
      const query = new URLSearchParams({ limit: String(context.input.limit) });
      if (context.input.next) query.set("next", context.input.next);
      if (appOnly) query.set("resourceType", "app");
      const response = await context.upstream.request({
        host: `${context.options.tenantOrigin}/api/v1`,
        path: `${path}?${query}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const parsed = z
        .object({ data: z.array(schema).max(context.input.limit), links })
        .safeParse(await readProviderJson(response, "Qlik"));
      if (
        !parsed.success ||
        parsed.data.data.some(
          (row) =>
            row.tenantId !== context.options.tenantId || (appOnly && row.resourceType !== "app"),
        )
      )
        throw invalid();
      return {
        data: parsed.data.data as z.input<S>[],
        next: continuation(
          parsed.data.links,
          context.options.tenantOrigin,
          path,
          context.input.limit,
          context.input.next,
          appOnly,
        ),
      };
    },
  });
}
function get<S extends z.ZodObject>(resource: string, schema: S) {
  return defineOperation({
    name: `qlik-cloud.${resource}.get`,
    contractMajor: 1,
    description: `Read projected REST ${resource} metadata by ID from the bound Qlik Cloud tenant`,
    requirements,
    options,
    input: z.strictObject({ id }),
    output: schema,
    example: { id: "example-id" },
    errors,
    async run(context) {
      const response = await context.upstream.request({
        host: `${context.options.tenantOrigin}/api/v1`,
        path: `/${resource}/${context.input.id}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const parsed = schema.safeParse(await readProviderJson(response, "Qlik"));
      if (!parsed.success) throw invalid();
      const value = parsed.data as Record<string, unknown>;
      if (
        resource === "apps"
          ? (value.attributes as Record<string, unknown>).id !== context.input.id
          : value.id !== context.input.id || value.tenantId !== context.options.tenantId
      )
        throw invalid();
      return parsed.data as z.input<S>;
    },
  });
}
export const qlikCloudProvider: ProviderPackage = {
  id: "qlik-cloud",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    list("collections", collection),
    get("collections", collection),
    list("items", item),
    get("items", item),
    list("spaces", space),
    get("spaces", space),
    list("apps", item, true),
    get("apps", app),
  ],
};
