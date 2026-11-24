import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const nodeId = z.string().regex(/^\d+:\d+$/);
const options = z.strictObject({
  teamId: id.optional(),
  folderId: id.optional(),
  fileKey: id.optional(),
  nodeIds: z.array(nodeId).min(1).max(10).optional(),
});
const folder = z.object({
  id: z.string(),
  name: z.string(),
  parent_folder_id: z.string().nullable(),
  created_at: z.string().optional(),
  sharing_audience_control: z.string().optional(),
});
const component = z.object({
  key: z.string(),
  file_key: z.string(),
  node_id: z.string(),
  name: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});
const node = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  visible: z.boolean().optional(),
});
const cursor = z.string().regex(/^\d{1,128}$/);
const paging = {
  page_size: z.number().int().min(1).max(50).default(25),
  before: cursor.optional(),
  after: cursor.optional(),
};
function operation(
  name:
    | "teams.folders"
    | "folders.subfolders"
    | "folders.files"
    | "files.metadata"
    | "files.versions"
    | "teams.components"
    | "files.components"
    | "files.nodes",
) {
  const input =
    name === "files.nodes"
      ? z.strictObject({
          depth: z.number().int().min(1).max(3).default(1),
          maxNodes: z.number().int().min(1).max(500).default(100),
          version: id.optional(),
        })
      : name === "files.versions" || name === "teams.components"
        ? z
            .strictObject(paging)
            .refine(
              (v) => v.before === undefined || v.after === undefined,
              "Choose one paging direction",
            )
        : z.strictObject({});
  const result =
    name === "teams.folders" || name === "folders.subfolders"
      ? z.object({ name: z.string().optional(), folders: z.array(folder).max(1000) })
      : name === "folders.files"
        ? z.object({
            name: z.string(),
            files: z
              .array(z.object({ key: z.string(), name: z.string(), last_modified: z.string() }))
              .max(1000),
          })
        : name === "files.metadata"
          ? z.object({
              file: z.object({
                name: z.string(),
                folder_name: z.string().optional(),
                last_touched_at: z.string(),
                editorType: z.string(),
                role: z.string().optional(),
                link_access: z.string().optional(),
                version: z.string().optional(),
              }),
            })
          : name === "files.versions"
            ? z.object({
                versions: z
                  .array(
                    z.object({
                      id: z.string(),
                      created_at: z.string(),
                      label: z.string().nullable(),
                    }),
                  )
                  .max(50),
                pagination: z.object({
                  next_page: z.string().url().optional(),
                  prev_page: z.string().url().optional(),
                }),
              })
            : name === "files.nodes"
              ? z.object({
                  name: z.string(),
                  lastModified: z.string(),
                  version: z.string(),
                  nodes: z.record(
                    z.string(),
                    z
                      .object({
                        rows: z
                          .array(
                            node.extend({
                              parentId: z.string().nullable(),
                              depth: z.number().int(),
                            }),
                          )
                          .max(500),
                      })
                      .nullable(),
                  ),
                })
              : z.object({
                  status: z.literal(200),
                  error: z.literal(false),
                  meta: z.object({
                    components: z.array(component).max(name === "teams.components" ? 50 : 1000),
                    cursor: z
                      .object({
                        before: z
                          .number()
                          .int()
                          .nonnegative()
                          .max(Number.MAX_SAFE_INTEGER)
                          .optional(),
                        after: z
                          .number()
                          .int()
                          .nonnegative()
                          .max(Number.MAX_SAFE_INTEGER)
                          .optional(),
                      })
                      .optional(),
                  }),
                });
  return defineOperation({
    name: `figma.${name}`,
    contractMajor: 1,
    description:
      "Read fixed-team/folder/file Figma reporting metadata; node structures require explicit node allowlist and depth/count bounds, without text or asset downloads.",
    requirements: {
      apiHosts: ["https://api.figma.com"],
      authentication: ["static", "authorization_code"],
      credentialPlacements: ["header", "bearer"],
      connection: true,
    },
    input,
    options: options.refine(
      (v) =>
        name.startsWith("teams.")
          ? !!v.teamId
          : name.startsWith("folders.")
            ? !!v.folderId
            : !!v.fileKey && (name !== "files.nodes" || !!v.nodeIds),
      "Bind the report's team, folder or file and node IDs",
    ),
    output: z.object({
      httpStatus: z.number().int(),
      result,
      nextBefore: z.string().nullable(),
      nextAfter: z.string().nullable(),
    }),
    example: {},
    async run({ input, options, upstream }) {
      const v = input as Record<string, unknown>,
        q = new URLSearchParams();
      for (const [k, value] of Object.entries(v))
        if (value !== undefined && k !== "maxNodes") q.set(k, String(value));
      const path =
        name === "teams.folders"
          ? `/v2/teams/${options.teamId}/folders`
          : name === "folders.subfolders"
            ? `/v2/folders/${options.folderId}/folders`
            : name === "folders.files"
              ? `/v2/folders/${options.folderId}/files`
              : name === "teams.components"
                ? `/v1/teams/${options.teamId}/components`
                : `/v1/files/${options.fileKey}/${name === "files.metadata" ? "meta" : name.split(".")[1]}`;
      if (name === "files.nodes") q.set("ids", options.nodeIds!.join(","));
      const response = await upstream.request({
        host: "https://api.figma.com",
        path: `${path}${q.size ? `?${q}` : ""}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      let raw = await readProviderJson(response, "Figma");
      if (name === "files.nodes") {
        const wire = z
          .object({
            name: z.string(),
            lastModified: z.string(),
            version: z.string(),
            nodes: z.record(z.string(), z.object({ document: z.unknown() }).nullable()),
          })
          .safeParse(raw);
        if (!wire.success)
          throw new ServiceError(
            502,
            "figma-invalid-response",
            "Figma returned unexpected file nodes",
            { upstream: "may-have-been-sent" },
          );
        const selected: Record<string, { rows: unknown[] } | null> = {};
        let count = 0;
        for (const requested of options.nodeIds!) {
          const root = wire.data.nodes[requested];
          if (root === undefined)
            throw new ServiceError(
              502,
              "figma-invalid-response",
              "Figma omitted a requested node",
              { upstream: "may-have-been-sent" },
            );
          if (root === null) {
            selected[requested] = null;
            continue;
          }
          if (
            !root.document ||
            typeof root.document !== "object" ||
            !("id" in root.document) ||
            root.document.id !== requested
          )
            throw new ServiceError(
              502,
              "figma-node-binding-mismatch",
              "Figma returned another node identity",
              { upstream: "may-have-been-sent" },
            );
          const rows: unknown[] = [];
          const stack: { value: unknown; parentId: string | null; depth: number }[] = [
            { value: root.document, parentId: null, depth: 0 },
          ];
          while (stack.length) {
            const current = stack.pop()!,
              n = node.safeParse(current.value);
            if (!n.success || ++count > Number(v.maxNodes) || current.depth > Number(v.depth))
              throw new ServiceError(
                502,
                "figma-node-bound",
                "Figma node structure exceeded the requested bound",
                { upstream: "may-have-been-sent" },
              );
            rows.push({ ...n.data, parentId: current.parentId, depth: current.depth });
            const children = (current.value as { children?: unknown }).children;
            if (children !== undefined && !Array.isArray(children))
              throw new ServiceError(
                502,
                "figma-invalid-response",
                "Figma returned malformed node children",
                { upstream: "may-have-been-sent" },
              );
            for (const child of (children ?? []) as unknown[])
              stack.push({ value: child, parentId: n.data.id, depth: current.depth + 1 });
          }
          selected[requested] = { rows };
        }
        raw = { ...wire.data, nodes: selected };
      }
      const parsed = result.safeParse(raw);
      if (!parsed.success)
        throw new ServiceError(
          502,
          "figma-invalid-response",
          "Figma returned unexpected bounded reporting metadata",
          { upstream: "may-have-been-sent" },
        );
      let nextBefore: string | null = null,
        nextAfter: string | null = null;
      if (name === "files.versions") {
        const r = parsed.data as {
          versions: unknown[];
          pagination: { next_page?: string; prev_page?: string };
        };
        if (r.versions.length > Number(v.page_size))
          throw new ServiceError(502, "figma-page-bound", "Figma exceeded requested version page", {
            upstream: "may-have-been-sent",
          });
        for (const link of [r.pagination.next_page, r.pagination.prev_page])
          if (link) {
            const u = new URL(link);
            if (
              u.origin !== "https://api.figma.com" ||
              u.pathname !== path ||
              u.username ||
              u.password ||
              u.hash ||
              [...u.searchParams.keys()].some(
                (k) => !["before", "after", "page_size"].includes(k),
              ) ||
              [...u.searchParams.keys()].some((k) => u.searchParams.getAll(k).length > 1)
            )
              throw new ServiceError(
                502,
                "figma-invalid-continuation",
                "Figma returned unsafe version paging",
                { upstream: "may-have-been-sent" },
              );
            for (const key of ["before", "after"] as const) {
              const cursor = u.searchParams.get(key);
              if (cursor !== null) {
                if (!/^\d{1,128}$/.test(cursor))
                  throw new ServiceError(
                    502,
                    "figma-invalid-continuation",
                    "Figma returned an invalid cursor",
                    { upstream: "may-have-been-sent" },
                  );
                if (key === "before") nextBefore = cursor;
                else nextAfter = cursor;
              }
            }
          }
        r.pagination = {};
      }
      if (name === "teams.components") {
        const r = parsed.data as {
          meta: { components: unknown[]; cursor?: { before?: number; after?: number } };
        };
        if (r.meta.components.length > Number(v.page_size))
          throw new ServiceError(502, "figma-page-bound", "Figma exceeded requested library page", {
            upstream: "may-have-been-sent",
          });
        nextBefore = r.meta.cursor?.before === undefined ? null : String(r.meta.cursor.before);
        nextAfter = r.meta.cursor?.after === undefined ? null : String(r.meta.cursor.after);
      }
      return { httpStatus: response.status, result: parsed.data, nextBefore, nextAfter };
    },
  });
}
export const figmaProvider: ProviderPackage = {
  id: "figma",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation("teams.folders"),
    operation("folders.subfolders"),
    operation("folders.files"),
    operation("files.metadata"),
    operation("files.versions"),
    operation("teams.components"),
    operation("files.components"),
    operation("files.nodes"),
  ],
};
