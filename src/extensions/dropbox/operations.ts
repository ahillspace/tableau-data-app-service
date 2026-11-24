import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const dropboxSchemaSource =
  "https://github.com/dropbox/dropbox-api-spec/blob/4876d1a552f34e10a46e293aaf7e344c452af13d/files.stone";
const host = "https://api.dropboxapi.com/2";
const path = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^(?:\/[^\x00]+|id:[^\x00]+)$/)
  .refine((v) => v !== "/" && !v.endsWith("/"), "Use empty string for the root folder");
const rootPath = z.union([z.literal(""), path]);
const readPath = z.union([path, z.string().regex(/^rev:[0-9a-f]{9,}$/)]);
const revision = z.string().regex(/^[0-9a-f]{9,}$/);
const cursor = z.string().min(1).max(32768);
const common = {
  name: z.string(),
  path_lower: z.string().nullable().optional(),
  path_display: z.string().nullable().optional(),
};
const sharing = z.object({
  read_only: z.boolean().optional(),
  parent_shared_folder_id: z.string().optional(),
  shared_folder_id: z.string().optional(),
});
const file = z.object({
  ".tag": z.literal("file"),
  ...common,
  id: z.string(),
  client_modified: z.string(),
  server_modified: z.string(),
  rev: revision,
  size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  is_downloadable: z.boolean().optional(),
  content_hash: z.string().optional(),
  is_restorable: z.boolean().optional(),
  sharing_info: sharing.optional(),
});
const folder = z.object({
  ".tag": z.literal("folder"),
  ...common,
  id: z.string(),
  sharing_info: sharing.optional(),
});
const deleted = z.object({
  ".tag": z.literal("deleted"),
  ...common,
  is_restorable: z.boolean().optional(),
});
const metadata = z.discriminatedUnion(".tag", [file, folder, deleted]);
const folderInput = z.strictObject({
  path: rootPath,
  recursive: z.boolean().default(false),
  include_deleted: z.boolean().default(false),
  include_mounted_folders: z.boolean().default(true),
  include_non_downloadable_files: z.boolean().default(true),
  include_restorable_info: z.boolean().optional(),
  limit: z.number().int().min(1).max(2000).default(100),
});
const folderPage = z.object({ entries: z.array(metadata), cursor, has_more: z.boolean() });
const searchPage = z
  .object({
    matches: z.array(
      z.object({
        metadata: z.object({ ".tag": z.literal("metadata"), metadata }),
        match_type: z
          .object({
            ".tag": z.enum([
              "filename",
              "file_content",
              "filename_and_content",
              "image_content",
              "metadata",
            ]),
          })
          .optional(),
      }),
    ),
    has_more: z.boolean(),
    cursor: cursor.nullable().optional(),
  })
  .refine(
    (v) => !v.has_more || typeof v.cursor === "string",
    "Continuation cursor required when has_more",
  );
const safeTag = z.enum([
  "path",
  "not_found",
  "not_file",
  "not_folder",
  "restricted_content",
  "unsupported_content_type",
  "locked",
  "reset",
  "invalid_argument",
  "internal_error",
  "invalid_before_rev",
  "before_rev_not_supported",
  "expired_access_token",
  "invalid_access_token",
  "missing_scope",
  "route_access_denied",
  "user_suspended",
  "invalid_root",
  "no_permission",
  "no_account",
]);
type Descriptor = {
  name: string;
  route: string;
  input: z.ZodType;
  output: z.ZodType;
  example: z.JSONType;
};
const descriptors: Descriptor[] = [
  {
    name: "metadata.get",
    route: "get_metadata",
    input: z.strictObject({ path: readPath, include_deleted: z.boolean().default(false) }),
    output: metadata,
    example: { path: "/Reports" },
  },
  {
    name: "folders.list",
    route: "list_folder",
    input: folderInput,
    output: folderPage,
    example: { path: "" },
  },
  {
    name: "folders.continue",
    route: "list_folder/continue",
    input: z.strictObject({ cursor }),
    output: folderPage,
    example: { cursor: "opaque" },
  },
  {
    name: "folders.latest-cursor",
    route: "list_folder/get_latest_cursor",
    input: folderInput,
    output: z.object({ cursor }),
    example: { path: "" },
  },
  {
    name: "files.revisions",
    route: "list_revisions",
    input: z
      .strictObject({
        path,
        mode: z.enum(["path", "id"]).default("path"),
        limit: z.number().int().min(1).max(100).default(10),
        before_rev: revision.optional(),
        include_restorable_info: z.boolean().optional(),
      })
      .refine(
        (v) => v.mode === "path" || v.before_rev === undefined,
        "before_rev requires path mode",
      ),
    output: z.object({
      is_deleted: z.boolean(),
      server_deleted: z.string().optional(),
      entries: z.array(file.extend({ ".tag": z.literal("file").optional() })),
      has_more: z.boolean(),
    }),
    example: { path: "/Report.csv" },
  },
  {
    name: "search.query",
    route: "search_v2",
    input: z.strictObject({
      query: z.string().min(1).max(1000),
      options: z
        .strictObject({
          path: rootPath.optional(),
          max_results: z.number().int().min(1).max(1000).default(100),
          order_by: z.enum(["relevance", "last_modified_time"]).optional(),
          filename_only: z.boolean().optional(),
          file_extensions: z.array(z.string().min(1).max(100)).min(1).max(100).optional(),
        })
        .default({ max_results: 100 }),
    }),
    output: searchPage,
    example: { query: "quarterly" },
  },
  {
    name: "search.continue",
    route: "search/continue_v2",
    input: z.strictObject({ cursor }),
    output: searchPage,
    example: { cursor: "opaque" },
  },
];
function operation(d: Descriptor) {
  return defineOperation({
    name: `dropbox.${d.name}`,
    contractMajor: 1,
    description: `Read Dropbox ${d.name}; one metadata JSON response, explicit cursors/deletions, no binary buffering or replay.`,
    requirements: {
      apiHosts: [host],
      authentication: ["authorization_code", "static"],
      connection: true,
    },
    options: z.strictObject({ namespaceId: z.string().regex(/^\d+$/).optional() }),
    input: d.input,
    output: z.object({ data: d.output }),
    example: d.example,
    errors: [
      "dropbox-http-error",
      "dropbox-rate-limited",
      "dropbox-invalid-response",
      "dropbox-response-too-large",
      "dropbox-route-error",
      "dropbox-cursor-reset",
      "dropbox-authentication-required",
      "dropbox-path-root-error",
    ],
    async run({ input, options, upstream }) {
      const response = await upstream.request({
        host,
        method: "POST",
        path: `/files/${d.route}`,
        headers: [
          ["content-type", "application/json"],
          ["accept", "application/json"],
          ...(options.namespaceId
            ? [
                [
                  "Dropbox-API-Path-Root",
                  JSON.stringify({ ".tag": "namespace_id", namespace_id: options.namespaceId }),
                ] as [string, string],
              ]
            : []),
        ],
        body: JSON.stringify(input),
      });
      if ([401, 409, 422].includes(response.status)) {
        const raw = await readProviderJsonBody(response, "Dropbox");
        const error = raw && typeof raw === "object" && "error" in raw ? raw.error : null;
        const tag =
          error && typeof error === "object" && ".tag" in error
            ? safeTag.safeParse(error[".tag"])
            : null;
        const code =
          response.status === 401
            ? "dropbox-authentication-required"
            : response.status === 422
              ? "dropbox-path-root-error"
              : tag?.success && tag.data === "reset"
                ? "dropbox-cursor-reset"
                : "dropbox-route-error";
        throw new ServiceError(
          response.status === 409 ? 409 : 502,
          code,
          tag?.success
            ? `Dropbox rejected the request (${tag.data})`
            : "Dropbox rejected the metadata request",
          { upstream: "may-have-been-sent", upstreamStatus: response.status },
        );
      }
      const raw = await readProviderJson(response, "Dropbox");
      const parsed = d.output.safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "dropbox-invalid-response",
          "Dropbox returned an unexpected metadata envelope",
          { upstream: "may-have-been-sent" },
        );
      return { data: parsed.data };
    },
  });
}
export const dropboxProvider: ProviderPackage = {
  id: "dropbox",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: descriptors.map(operation),
};
