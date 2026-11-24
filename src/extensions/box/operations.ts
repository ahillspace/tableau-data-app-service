import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.box.com/2.0";
const id = z.string().regex(/^\d+$/);
const scope = z.string().regex(/^(?:global|enterprise|enterprise_\d+)$/);
const key = z.string().regex(/^[A-Za-z0-9_-]+$/);
const user = z.object({
  id: z.string(),
  type: z.literal("user").optional(),
  name: z.string().optional(),
});
const mini = z.object({
  id: z.string(),
  type: z.enum(["file", "folder", "web_link"]),
  name: z.string().optional(),
});
const version = z.object({
  id: z.string(),
  type: z.literal("file_version").optional(),
  name: z.string().optional(),
  sha1: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
  created_at: z.string().nullable().optional(),
  modified_at: z.string().nullable().optional(),
  modified_by: user.optional(),
  trashed_at: z.string().nullable().optional(),
  restored_at: z.string().nullable().optional(),
  version_number: z.string().optional(),
});
const item = mini.extend({
  description: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
  sha1: z.string().optional(),
  etag: z.string().nullable().optional(),
  sequence_id: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
  modified_at: z.string().nullable().optional(),
  content_created_at: z.string().nullable().optional(),
  content_modified_at: z.string().nullable().optional(),
  item_status: z.string().optional(),
  owned_by: user.optional(),
  modified_by: user.optional(),
  parent: mini.nullable().optional(),
  path_collection: z
    .object({ total_count: z.number().int().nonnegative(), entries: z.array(mini) })
    .optional(),
  file_version: version.optional(),
});
const itemFields =
  "id,type,name,description,size,sha1,etag,sequence_id,created_at,modified_at,content_created_at,content_modified_at,item_status,owned_by,modified_by,parent,path_collection,file_version";
const folderFields =
  "id,type,name,description,size,etag,sequence_id,created_at,modified_at,item_status,owned_by,modified_by,parent,path_collection";
const marker = {
  marker: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
};
const offset = {
  offset: z.number().int().min(0).max(9999).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
};
const template = z.object({
  id: z.string(),
  type: z.literal("metadata_template").optional(),
  scope: z.string(),
  templateKey: z.string(),
  displayName: z.string().optional(),
  hidden: z.boolean().optional(),
  copyInstanceOnItemCopy: z.boolean().optional(),
  fields: z
    .array(
      z.object({
        id: z.string().optional(),
        key: z.string(),
        type: z.string(),
        displayName: z.string().optional(),
        hidden: z.boolean().optional(),
        options: z.array(z.object({ id: z.string().optional(), key: z.string() })).optional(),
      }),
    )
    .optional(),
});
const collection = z.object({
  id: z.string(),
  type: z.literal("collection").optional(),
  name: z.string().optional(),
  collection_type: z.string().optional(),
});
const comment = z.object({
  id: z.string(),
  type: z.literal("comment").optional(),
  message: z.string(),
  is_reply_comment: z.boolean().optional(),
  created_by: user.optional(),
  created_at: z.string().optional(),
  modified_at: z.string().optional(),
  item: mini.optional(),
});
const range = z.tuple([
  z.union([z.iso.datetime({ offset: true }), z.literal("")]),
  z.union([z.iso.datetime({ offset: true }), z.literal("")]),
]);
type Descriptor = {
  name: string;
  path: string;
  input: z.ZodType;
  output: z.ZodType;
  fields?: string;
  paging?: "marker" | "offset";
  usemarker?: boolean;
  example: z.JSONType;
  description: string;
};
const entries = (row: z.ZodType, paging: "marker" | "offset" | "none") =>
  z.object({
    entries: z.array(row),
    limit: z.number().int().positive().optional(),
    ...(paging === "marker"
      ? {
          next_marker: z.string().nullable().optional(),
          prev_marker: z.string().nullable().optional(),
        }
      : paging === "offset"
        ? {
            total_count: z.number().int().nonnegative().optional(),
            offset: z.number().int().nonnegative().optional(),
          }
        : {}),
  });
const descriptors: Descriptor[] = [
  {
    name: "users.me",
    path: "/users/me",
    input: z.strictObject({}),
    output: user.extend({
      created_at: z.string().optional(),
      modified_at: z.string().optional(),
      status: z.string().optional(),
      space_amount: z.number().int().optional(),
      space_used: z.number().int().optional(),
      enterprise: z
        .object({ id: z.string(), name: z.string().optional(), type: z.string().optional() })
        .optional(),
    }),
    fields: "id,type,name,created_at,modified_at,status,space_amount,space_used,enterprise",
    example: {},
    description:
      "Read current user's identity and storage metadata without login or collaborator addresses",
  },
  {
    name: "folders.get",
    path: "/folders/{folder_id}",
    input: z.strictObject({ folder_id: id }),
    output: item.extend({ type: z.literal("folder") }),
    fields: folderFields,
    example: { folder_id: "0" },
    description: "Read a folder's metadata; ID 0 is the authenticated user's root folder",
  },
  {
    name: "folders.items",
    path: "/folders/{folder_id}/items",
    input: z
      .strictObject({
        folder_id: id,
        ...marker,
        sort: z.enum(["id", "name", "date", "size"]).optional(),
        direction: z.enum(["ASC", "DESC"]).optional(),
      })
      .superRefine((value, context) => {
        if (value.folder_id === "0" && (value.sort !== undefined || value.direction !== undefined))
          context.addIssue({
            code: "custom",
            path: ["sort"],
            message: "Box does not support sorting the marker-paginated root folder",
          });
      }),
    output: entries(item, "marker"),
    fields: itemFields,
    paging: "marker",
    usemarker: true,
    example: { folder_id: "0" },
    description:
      "Read one marker page of files, folders and web-link identities without shared-link URLs",
  },
  {
    name: "files.get",
    path: "/files/{file_id}",
    input: z.strictObject({ file_id: id }),
    output: item.extend({ type: z.literal("file") }),
    fields: itemFields,
    example: { file_id: "123" },
    description:
      "Read file metadata and current version without downloads, previews or shared links",
  },
  {
    name: "files.versions",
    path: "/files/{file_id}/versions",
    input: z.strictObject({ file_id: id, ...offset }),
    output: entries(version, "offset"),
    fields:
      "id,type,name,sha1,size,created_at,modified_at,modified_by,trashed_at,restored_at,version_number",
    paging: "offset",
    example: { file_id: "123" },
    description: "Read previous version metadata with bounded offset pagination",
  },
  {
    name: "files.version",
    path: "/files/{file_id}/versions/{version_id}",
    input: z.strictObject({ file_id: id, version_id: id }),
    output: version,
    fields:
      "id,type,name,sha1,size,created_at,modified_at,modified_by,trashed_at,restored_at,version_number",
    example: { file_id: "123", version_id: "456" },
    description: "Read one file version's metadata, not its binary content",
  },
  {
    name: "search.query",
    path: "/search",
    input: z.strictObject({
      query: z.string().min(1),
      ...offset,
      limit: z.number().int().min(1).max(200).optional(),
      scope: z.enum(["user_content", "enterprise_content"]).optional(),
      type: z.enum(["file", "folder", "web_link"]).optional(),
      file_extensions: z.array(key).optional(),
      ancestor_folder_ids: z.array(id).optional(),
      owner_user_ids: z.array(id).optional(),
      content_types: z
        .array(z.enum(["name", "description", "file_content", "comments", "tags"]))
        .optional(),
      created_at_range: range.optional(),
      updated_at_range: range.optional(),
      trash_content: z.enum(["non_trashed_only", "trashed_only", "all_items"]).optional(),
      sort: z.enum(["modified_at", "relevance"]).optional(),
      direction: z.enum(["ASC", "DESC"]).optional(),
    }),
    output: entries(item, "offset"),
    fields: itemFields,
    paging: "offset",
    example: { query: "Finding", ancestor_folder_ids: ["0"] },
    description:
      "Search visible content with explicit query filters; enterprise_content requires independent Box authorization",
  },
  {
    name: "metadata-templates.list",
    path: "/metadata_templates/{template_scope}",
    input: z.strictObject({ template_scope: z.enum(["enterprise", "global"]), ...marker }),
    output: entries(template, "marker"),
    paging: "marker",
    example: { template_scope: "enterprise" },
    description:
      "Read global or current enterprise metadata template definitions without creating schemas",
  },
  {
    name: "metadata-templates.get",
    path: "/metadata_templates/{scope}/{template_key}/schema",
    input: z.strictObject({ scope, template_key: key }),
    output: template,
    example: { scope: "enterprise", template_key: "productInfo" },
    description: "Read one metadata template's field definitions and options",
  },
  {
    name: "collections.list",
    path: "/collections",
    input: z.strictObject(offset),
    output: entries(collection, "offset"),
    fields: "id,type,name,collection_type",
    paging: "offset",
    example: {},
    description: "Read the user's collections such as favorites",
  },
  {
    name: "collections.items",
    path: "/collections/{collection_id}/items",
    input: z.strictObject({ collection_id: id, ...offset }),
    output: entries(item, "offset"),
    fields: itemFields,
    paging: "offset",
    example: { collection_id: "123" },
    description: "Read one offset page of collection item metadata",
  },
  {
    name: "comments.list",
    path: "/files/{file_id}/comments",
    input: z.strictObject({ file_id: id, ...offset }),
    output: entries(comment, "offset"),
    fields: "id,type,message,is_reply_comment,created_by,created_at,modified_at,item",
    paging: "offset",
    example: { file_id: "123" },
    description: "Read file comments and author IDs/names without author login addresses",
  },
];

function operation(descriptor: Descriptor) {
  const pathFields = [...descriptor.path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
  return defineOperation({
    name: `box.${descriptor.name}`,
    contractMajor: 1,
    description: `${descriptor.description}. Fixed Box API origin; one projected JSON result up to 8 MiB, no automatic retries or pagination.`,
    requirements: { apiHosts: [host], authentication: ["authorization_code"], connection: true },
    options: z.strictObject({}),
    input: descriptor.input,
    output: z.strictObject({
      data: descriptor.output,
      pagination: z.strictObject({
        nextMarker: z.string().optional(),
        nextOffset: z.number().int().nonnegative().optional(),
        offsetLimitReached: z.literal(true).optional(),
      }),
    }),
    example: descriptor.example,
    errors: [
      "box-authentication-required",
      "box-http-error",
      "box-rate-limited",
      "box-invalid-response",
      "box-response-too-large",
    ],
    async run(context) {
      const input = context.input as Record<string, unknown>;
      const route = descriptor.path.replace(/\{([^}]+)\}/g, (_, name: string) =>
        encodeURIComponent(String(input[name])),
      );
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(input))
        if (value !== undefined && !pathFields.includes(key))
          query.set(key, Array.isArray(value) ? value.join(",") : String(value));
      if (descriptor.fields) query.set("fields", descriptor.fields);
      if (descriptor.usemarker) query.set("usemarker", "true");
      const response = await context.upstream.request({
        host,
        method: "GET",
        path: `${route}${query.size ? `?${query}` : ""}`,
        headers: [["accept", "application/json"]],
      });
      if (response.status === 401) {
        response.body.destroy();
        throw new ServiceError(
          401,
          "box-authentication-required",
          "Box rejected the current credential; refresh or reauthorize the connection instead of changing the pagination cursor",
          { upstream: "may-have-been-sent" },
        );
      }
      const raw = await readProviderJson(response, "Box");
      const parsed = descriptor.output.safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "box-invalid-response",
          "Box returned an unexpected reporting envelope",
          { upstream: "may-have-been-sent" },
        );
      const pagination: { nextMarker?: string; nextOffset?: number; offsetLimitReached?: true } =
        {};
      if (raw && typeof raw === "object") {
        if (
          descriptor.paging === "marker" &&
          "next_marker" in raw &&
          typeof raw.next_marker === "string" &&
          raw.next_marker
        )
          pagination.nextMarker = raw.next_marker;
        if (
          descriptor.paging === "offset" &&
          "offset" in raw &&
          "limit" in raw &&
          "total_count" in raw &&
          typeof raw.offset === "number" &&
          typeof raw.limit === "number" &&
          typeof raw.total_count === "number"
        ) {
          const next = raw.offset + raw.limit;
          if (Number.isSafeInteger(next) && next > raw.offset && next < raw.total_count) {
            if (next <= 9999) pagination.nextOffset = next;
            else pagination.offsetLimitReached = true;
          }
        }
      }
      return { data: parsed.data, pagination };
    },
  });
}

export const boxProvider: ProviderPackage = {
  id: "box",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: descriptors.map(operation),
};
