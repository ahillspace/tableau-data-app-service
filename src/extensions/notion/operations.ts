import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody, retryAfterSeconds } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const notionApiVersion = "2026-03-11";
const host = "https://api.notion.com/v1";
const empty = z.strictObject({});
const id = z
  .string()
  .regex(
    /^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/,
  );
// Cursors are opaque strings. Only record IDs have a documented UUID format.
const propertyId = z
  .string()
  .regex(/^(?:[A-Za-z0-9_.~-]|%[0-9A-Fa-f]{2})+$/)
  .refine(
    (value) => ![".", ".."].includes(value.replace(/%2e/gi, ".")),
    "Use a URL-encoded property ID returned by Notion",
  );
const paging = {
  page_size: z.number().int().min(1).max(100).default(25),
  start_cursor: z.string().optional(),
};
const record = z.record(z.string(), z.json());
const list = z
  .object({
    object: z.literal("list"),
    results: z.array(record),
    has_more: z.boolean(),
    next_cursor: z.string().nullable(),
  })
  .catchall(z.json());
const entity = (object: string) =>
  z.object({ object: z.literal(object), id: z.string() }).catchall(z.json());
const errorCodes = new Set([
  "invalid_json",
  "invalid_request_url",
  "invalid_request",
  "validation_error",
  "missing_version",
  "unauthorized",
  "restricted_resource",
  "object_not_found",
  "conflict_error",
  "internal_server_error",
  "bad_gateway",
  "service_unavailable",
  "database_connection_unavailable",
  "gateway_timeout",
  "service_overload",
]);
const richText = z
  .array(
    z.strictObject({
      type: z.literal("text").optional(),
      text: z.strictObject({ content: z.string().max(2000) }),
    }),
  )
  .max(100);
const blockText = z.strictObject({ rich_text: richText });
const blocks = z.discriminatedUnion("type", [
  z.strictObject({
    object: z.literal("block").optional(),
    type: z.literal("paragraph"),
    paragraph: blockText,
  }),
  z.strictObject({
    object: z.literal("block").optional(),
    type: z.literal("heading_1"),
    heading_1: blockText,
  }),
  z.strictObject({
    object: z.literal("block").optional(),
    type: z.literal("heading_2"),
    heading_2: blockText,
  }),
  z.strictObject({
    object: z.literal("block").optional(),
    type: z.literal("heading_3"),
    heading_3: blockText,
  }),
  z.strictObject({
    object: z.literal("block").optional(),
    type: z.literal("bulleted_list_item"),
    bulleted_list_item: blockText,
  }),
  z.strictObject({
    object: z.literal("block").optional(),
    type: z.literal("numbered_list_item"),
    numbered_list_item: blockText,
  }),
  z.strictObject({
    object: z.literal("block").optional(),
    type: z.literal("to_do"),
    to_do: z.strictObject({ rich_text: richText, checked: z.boolean().optional() }),
  }),
]);
const properties = z
  .record(z.string(), record)
  .refine((value) => Object.keys(value).length <= 100, "At most 100 properties per named write");
const position = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("start") }),
  z.strictObject({ type: z.literal("end") }),
  z.strictObject({ type: z.literal("after_block"), after_block: z.strictObject({ id }) }),
]);
const fixtureId = "00000000-0000-4000-8000-000000000001";

type Request = {
  method: "GET" | "POST" | "PATCH";
  path: string;
  query?: [string, string][] | undefined;
  body?: unknown;
};
function operation<I extends z.ZodType, O extends z.ZodType>(
  name: string,
  input: I,
  output: O,
  request: (input: z.output<I>) => Request,
  example: z.JSONType,
  description: string,
) {
  return defineOperation({
    name: `notion.${name}`,
    contractMajor: 1,
    description,
    requirements: { apiHosts: [host], connection: true },
    options: empty,
    input,
    output,
    example,
    errors: [
      "notion-http-error",
      "notion-rate-limited",
      "notion-invalid-response",
      "notion-response-too-large",
      "notion-request-too-large",
      ...[...errorCodes].map((code) => `notion-${code.replaceAll("_", "-")}`),
    ],
    async run({ upstream, input }) {
      const selected = request(input);
      const query = new URLSearchParams(selected.query);
      const body = selected.body === undefined ? undefined : JSON.stringify(selected.body);
      if (body !== undefined && Buffer.byteLength(body) > 500000)
        throw new ServiceError(
          400,
          "notion-request-too-large",
          "Notion named request exceeds 500000 bytes",
          { upstream: "not-sent" },
        );
      const response = await upstream.request({
        host,
        method: selected.method,
        path: `${selected.path}${query.size ? `?${query}` : ""}`,
        headers: [
          ["Notion-Version", notionApiVersion],
          ["accept", "application/json"],
          ...(body === undefined ? [] : [["content-type", "application/json"] as [string, string]]),
        ],
        ...(body === undefined ? {} : { body }),
      });
      if (response.status !== 429 && (response.status < 200 || response.status >= 300)) {
        const failure = await readProviderJsonBody(response, "Notion");
        const parsed = z
          .object({ object: z.literal("error"), code: z.string() })
          .safeParse(failure);
        const code =
          parsed.success && errorCodes.has(parsed.data.code)
            ? parsed.data.code.replaceAll("_", "-")
            : "http-error";
        const delay =
          response.status === 529
            ? retryAfterSeconds(
                response.headers.find(([name]) => name.toLowerCase() === "retry-after")?.[1],
              )
            : undefined;
        throw new ServiceError(
          response.status >= 400 ? response.status : 502,
          `notion-${code}`,
          "Notion refused the request",
          {
            upstream: "may-have-been-sent",
            ...(delay !== undefined ? { retryAfterSeconds: delay } : {}),
          },
        );
      }
      const result = await readProviderJson(response, "Notion");
      const parsed = output.safeParse(result);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "notion-invalid-response",
          "Notion returned an unexpected response envelope",
          { upstream: "may-have-been-sent" },
        );
      return parsed.data as z.input<O>;
    },
  });
}
const queryPairs = (input: Record<string, unknown>) =>
  Object.entries(input)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => [key, String(value)] as [string, string]);

export const notionProvider: ProviderPackage = {
  id: "notion",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation(
      "search",
      z.strictObject({
        ...paging,
        query: z.string().optional(),
        filter: z
          .strictObject({ value: z.enum(["page", "data_source"]), property: z.literal("object") })
          .optional(),
        sort: z
          .strictObject({
            direction: z.enum(["ascending", "descending"]),
            timestamp: z.literal("last_edited_time"),
          })
          .optional(),
      }),
      list,
      (input) => ({ method: "POST", path: "/search", body: input }),
      { page_size: 25 },
      "Search accessible pages and data sources by title; one page, not full-text workspace search.",
    ),
    operation(
      "databases.get",
      z.strictObject({ database_id: id }),
      entity("database"),
      (input) => ({ method: "GET", path: `/databases/${input.database_id}` }),
      { database_id: fixtureId },
      "Read a database container, including its data_sources IDs. Query an explicit data source separately.",
    ),
    operation(
      "data-sources.get",
      z.strictObject({ data_source_id: id }),
      entity("data_source"),
      (input) => ({ method: "GET", path: `/data_sources/${input.data_source_id}` }),
      { data_source_id: fixtureId },
      "Read a data source schema; database IDs and data source IDs are distinct.",
    ),
    operation(
      "data-sources.query",
      z.strictObject({
        data_source_id: id,
        ...paging,
        filter: record.optional(),
        sorts: z.array(record).max(100).optional(),
        filter_properties: z.array(z.string()).max(100).optional(),
        result_type: z.enum(["page", "data_source"]).optional(),
        archive_status: z.enum(["active", "archived", "all"]).optional(),
      }),
      list,
      ({ data_source_id, filter_properties, ...body }) => ({
        method: "POST",
        path: `/data_sources/${data_source_id}/query`,
        body,
        query: filter_properties?.map((value) => ["filter_properties", value]),
      }),
      { data_source_id: fixtureId, page_size: 25 },
      "Query one explicit data source page with native filter/sort objects and repeated filter_properties query parameters.",
    ),
    operation(
      "pages.get",
      z.strictObject({ page_id: id, filter_properties: z.array(z.string()).max(100).optional() }),
      entity("page"),
      (input) => ({
        method: "GET",
        path: `/pages/${input.page_id}`,
        query: input.filter_properties?.map((value) => ["filter_properties", value]),
      }),
      { page_id: fixtureId },
      "Read page metadata and property values. Page content and paginated properties require separate reads.",
    ),
    operation(
      "pages.properties.get",
      z.strictObject({ page_id: id, property_id: propertyId, ...paging }),
      z.union([list, entity("property_item")]),
      ({ page_id, property_id, ...query }) => ({
        method: "GET",
        path: `/pages/${page_id}/properties/${property_id}`,
        query: queryPairs(query),
      }),
      { page_id: fixtureId, property_id: "title", page_size: 25 },
      "Read one page property item or one paginated property-item list; property IDs are URL encoded as returned by Notion, without double encoding.",
    ),
    operation(
      "blocks.get",
      z.strictObject({ block_id: id }),
      entity("block"),
      (input) => ({ method: "GET", path: `/blocks/${input.block_id}` }),
      { block_id: fixtureId },
      "Read one block's metadata and type-specific content; children are separate.",
    ),
    operation(
      "blocks.children.list",
      z.strictObject({ block_id: id, ...paging }),
      list,
      ({ block_id, ...query }) => ({
        method: "GET",
        path: `/blocks/${block_id}/children`,
        query: queryPairs(query),
      }),
      { block_id: fixtureId, page_size: 25 },
      "Read one block-children page without recursion or automatic pagination.",
    ),
    operation(
      "pages.create",
      z.strictObject({
        parent: z.union([
          z.strictObject({ type: z.literal("page_id").optional(), page_id: id }),
          z.strictObject({ type: z.literal("data_source_id").optional(), data_source_id: id }),
        ]),
        properties,
        children: z.array(blocks).max(100).optional(),
      }),
      entity("page"),
      (input) => ({ method: "POST", path: "/pages", body: input }),
      {
        parent: { page_id: fixtureId },
        properties: { title: { title: [{ text: { content: "Example page" } }] } },
      },
      "Create one page under an explicit accessible page or data source. Requires Insert Content; never retried.",
    ),
    operation(
      "pages.update",
      z
        .strictObject({ page_id: id, properties })
        .refine(
          (value) => Object.keys(value.properties).length > 0,
          "At least one property is required",
        ),
      entity("page"),
      ({ page_id, ...body }) => ({ method: "PATCH", path: `/pages/${page_id}`, body }),
      {
        page_id: fixtureId,
        properties: { title: { title: [{ text: { content: "Updated title" } }] } },
      },
      "Update properties on one page. Requires Update Content; does not trash or move pages.",
    ),
    operation(
      "blocks.children.append",
      z.strictObject({
        block_id: id,
        children: z.array(blocks).min(1).max(100),
        position: position.optional(),
      }),
      list,
      ({ block_id, ...body }) => ({ method: "PATCH", path: `/blocks/${block_id}/children`, body }),
      {
        block_id: fixtureId,
        children: [
          {
            type: "paragraph",
            paragraph: { rich_text: [{ text: { content: "Example paragraph" } }] },
          },
        ],
      },
      "Append up to 100 simple text blocks with current-version position semantics. Requires Insert Content; never retried.",
    ),
    operation(
      "blocks.update",
      z.strictObject({ block_id: id, content: blocks }),
      entity("block"),
      ({ block_id, content }) => {
        const { object: _object, type, ...body } = content;
        return { method: "PATCH", path: `/blocks/${block_id}`, body };
      },
      {
        block_id: fixtureId,
        content: {
          type: "paragraph",
          paragraph: { rich_text: [{ text: { content: "Updated paragraph" } }] },
        },
      },
      "Replace supported text-block content in one block. Requires Update Content; cannot change block type or trash blocks.",
    ),
  ],
};
