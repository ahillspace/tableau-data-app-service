import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderPackage,
  type ProviderResponse,
} from "../provider.ts";

const host = "https://api.atlassian.com";
const options = z.strictObject({ cloudId: z.uuid() });
const id = z.string().regex(/^[1-9]\d*$/);
const pageInput = {
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(250).optional(),
};
const bodyFormat = z.enum(["storage", "atlas_doc_format"]);
const readBody = z.object({
  storage: z
    .object({ representation: z.string().optional(), value: z.string().optional() })
    .optional(),
  atlas_doc_format: z
    .object({ representation: z.string().optional(), value: z.string().optional() })
    .optional(),
});
const writeBody = z
  .strictObject({ representation: bodyFormat, value: z.string() })
  .superRefine((value, context) => {
    if (value.representation !== "atlas_doc_format") return;
    try {
      const document = JSON.parse(value.value);
      if (
        z
          .object({ type: z.literal("doc"), version: z.literal(1), content: z.array(z.json()) })
          .safeParse(document).success
      )
        return;
    } catch {
      /* ADF must remain a serialized JSON document on the wire. */
    }
    context.addIssue({
      code: "custom",
      path: ["value"],
      message: "Provide a serialized ADF doc with version 1 and content array",
    });
  });
const version = z.object({
  number: z.number().int().positive(),
  message: z.string().optional(),
  createdAt: z.string().optional(),
  authorId: z.string().optional(),
  minorEdit: z.boolean().optional(),
});
const content = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string().optional(),
  spaceId: z.string().optional(),
  parentId: z.string().nullable().optional(),
  authorId: z.string().optional(),
  ownerId: z.string().nullable().optional(),
  createdAt: z.string().optional(),
  version: version.optional(),
  body: readBody.optional(),
  subtype: z.string().optional(),
});
const space = z.object({
  id: z.string(),
  key: z.string().optional(),
  name: z.string(),
  type: z.string().optional(),
  status: z.string().optional(),
  homepageId: z.string().optional(),
  description: z
    .object({
      plain: z.object({ value: z.string(), representation: z.string().optional() }).optional(),
      view: z.object({ value: z.string(), representation: z.string().optional() }).optional(),
    })
    .optional(),
});
const label = z.object({ id: z.string(), name: z.string(), prefix: z.string().optional() });
const property = z.object({
  id: z.string(),
  key: z.string(),
  value: z.json(),
  version: z
    .object({
      number: z.number().int(),
      message: z.string().optional(),
      createdAt: z.string().optional(),
      authorId: z.string().optional(),
    })
    .optional(),
});
const pageSort = z.enum([
  "id",
  "-id",
  "created-date",
  "-created-date",
  "modified-date",
  "-modified-date",
  "title",
  "-title",
]);
const pageList = {
  ...pageInput,
  "space-id": z.array(id).max(100).optional(),
  id: z.array(id).max(250).optional(),
  title: z.string().optional(),
  "body-format": bodyFormat.optional(),
};
const list = (item: z.ZodType) => z.object({ results: z.array(item) });
type Descriptor = {
  name: string;
  route: string;
  input: z.ZodType;
  output: z.ZodType;
  example: z.JSONType;
  description: string;
  list?: boolean;
  method?: "POST" | "PUT";
  body?: string[];
  update?: boolean;
  v1?: boolean;
};
const descriptors: Descriptor[] = [
  {
    name: "spaces.list",
    route: "/spaces",
    input: z.strictObject({
      ...pageInput,
      ids: z.array(id).max(250).optional(),
      keys: z.array(z.string()).max(250).optional(),
      type: z
        .enum([
          "global",
          "collaboration",
          "knowledge_base",
          "personal",
          "system",
          "onboarding",
          "xflow_sample_space",
        ])
        .optional(),
      status: z.enum(["current", "archived", "trashed"]).optional(),
      sort: z.enum(["id", "-id", "key", "-key", "name", "-name"]).optional(),
      "description-format": z.enum(["plain", "view"]).optional(),
    }),
    output: list(space),
    list: true,
    example: {},
    description: "Read one cursor page of Confluence spaces",
  },
  {
    name: "spaces.get",
    route: "/spaces/{spaceId}",
    input: z.strictObject({
      spaceId: id,
      "description-format": z.enum(["plain", "view"]).optional(),
    }),
    output: space,
    example: { spaceId: "123" },
    description: "Read one space by its stable ID",
  },
  {
    name: "pages.list",
    route: "/pages",
    input: z.strictObject({
      ...pageList,
      sort: pageSort.optional(),
      status: z.array(z.enum(["current", "archived", "deleted", "trashed"])).optional(),
    }),
    output: list(content),
    list: true,
    example: {},
    description: "Read page metadata and optional storage or serialized ADF body",
  },
  {
    name: "pages.get",
    route: "/pages/{pageId}",
    input: z.strictObject({
      pageId: id,
      "body-format": bodyFormat.optional(),
      version: z.number().int().positive().optional(),
    }),
    output: content,
    example: { pageId: "123", "body-format": "storage" },
    description: "Read a page and its current version for an explicit optimistic update",
  },
  {
    name: "pages.create",
    route: "/pages",
    method: "POST",
    input: z.strictObject({
      spaceId: id,
      title: z.string().min(1),
      parentId: id.optional(),
      body: writeBody,
    }),
    body: ["spaceId", "title", "parentId", "body"],
    output: content,
    example: {
      spaceId: "123",
      title: "Finding",
      body: { representation: "storage", value: "<p>Finding details</p>" },
    },
    description: "Create one published page with explicit space and content; no automatic replay",
  },
  {
    name: "pages.update",
    route: "/pages/{pageId}",
    method: "PUT",
    update: true,
    input: z.strictObject({
      pageId: id,
      title: z.string().min(1),
      body: writeBody,
      expectedVersion: z.number().int().min(1).max(2147483646),
      versionMessage: z.string().optional(),
    }),
    output: content,
    example: {
      pageId: "123",
      title: "Updated finding",
      expectedVersion: 3,
      body: { representation: "storage", value: "<p>Reviewed details</p>" },
    },
    description:
      "Update a current page with expectedVersion+1; provider conflicts are preserved, never retried or overwritten",
  },
  {
    name: "blogposts.list",
    route: "/blogposts",
    input: z.strictObject({
      ...pageList,
      sort: z
        .enum(["id", "-id", "created-date", "-created-date", "modified-date", "-modified-date"])
        .optional(),
      status: z.array(z.enum(["current", "deleted", "trashed"])).optional(),
    }),
    output: list(content),
    list: true,
    example: {},
    description: "Read one cursor page of blog posts",
  },
  {
    name: "blogposts.get",
    route: "/blogposts/{blogPostId}",
    input: z.strictObject({
      blogPostId: id,
      "body-format": bodyFormat.optional(),
      version: z.number().int().positive().optional(),
    }),
    output: content,
    example: { blogPostId: "123" },
    description: "Read a blog post and optional storage or serialized ADF body",
  },
  {
    name: "labels.list",
    route: "/{contentType}/{contentId}/labels",
    input: z.strictObject({
      contentType: z.enum(["pages", "blogposts"]),
      contentId: id,
      ...pageInput,
      prefix: z.enum(["my", "team", "global", "system"]).optional(),
      sort: z.enum(["created-date", "-created-date", "id", "-id", "name", "-name"]).optional(),
    }),
    output: list(label),
    list: true,
    example: { contentType: "pages", contentId: "123" },
    description: "Read page or blog-post labels",
  },
  {
    name: "properties.list",
    route: "/{contentType}/{contentId}/properties",
    input: z.strictObject({
      contentType: z.enum(["pages", "blogposts"]),
      contentId: id,
      ...pageInput,
      key: z.string().optional(),
      sort: z.enum(["key", "-key"]).optional(),
    }),
    output: list(property),
    list: true,
    example: { contentType: "pages", contentId: "123" },
    description: "Read content property values and versions without changing them",
  },
  {
    name: "properties.get",
    route: "/{contentType}/{contentId}/properties/{propertyId}",
    input: z.strictObject({
      contentType: z.enum(["pages", "blogposts"]),
      contentId: id,
      propertyId: id,
    }),
    output: property,
    example: { contentType: "pages", contentId: "123", propertyId: "456" },
    description: "Read one content property by ID",
  },
  {
    name: "search.cql",
    route: "/search",
    v1: true,
    input: z.strictObject({
      cql: z.string().min(1),
      cursor: z.string().min(1).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      includeArchivedSpaces: z.boolean().optional(),
    }),
    output: z.object({
      results: z.array(
        z.object({
          title: z.string().optional(),
          excerpt: z.string().optional(),
          entityType: z.string().optional(),
          lastModified: z.string().optional(),
          score: z.number().optional(),
          content: z
            .object({
              id: z.string(),
              type: z.string().optional(),
              status: z.string().optional(),
              title: z.string().optional(),
              space: z
                .object({ key: z.string().optional(), name: z.string().optional() })
                .optional(),
            })
            .optional(),
          space: z
            .object({
              id: z.number().optional(),
              key: z.string().optional(),
              name: z.string().optional(),
            })
            .optional(),
        }),
      ),
      size: z.number().int().optional(),
      totalSize: z.number().int().optional(),
      limit: z.number().int().optional(),
      cqlQuery: z.string().optional(),
    }),
    list: true,
    example: { cql: 'type=page AND title~"Finding"' },
    description:
      "Read current CQL search via the supported v1 search endpoint, not an invented v2 search path",
  },
];

function query(value: Record<string, unknown>) {
  const result = new URLSearchParams();
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    if (Array.isArray(item)) for (const entry of item) result.append(key, String(entry));
    else result.set(key, String(item));
  }
  return result.size ? `?${result}` : "";
}
function nextCursor(
  response: ProviderResponse,
  raw: unknown,
  gatewayPath: string,
  apiPath: string,
): string | undefined {
  const links: string[] = [];
  for (const part of (
    response.headers.find(([key]) => key.toLowerCase() === "link")?.[1] ?? ""
  ).split(",")) {
    const match = /^\s*<([^>]+)>\s*;\s*rel="next"\s*$/.exec(part);
    if (match?.[1]) links.push(match[1]);
  }
  if (
    raw &&
    typeof raw === "object" &&
    "_links" in raw &&
    raw._links &&
    typeof raw._links === "object" &&
    "next" in raw._links &&
    typeof raw._links.next === "string"
  )
    links.push(raw._links.next);
  for (const link of links) {
    try {
      const url = new URL(link, host);
      if (url.origin !== host || url.username || url.password || url.hash) continue;
      if (
        ![
          gatewayPath,
          apiPath,
          ...(apiPath === "/wiki/rest/api/search" ? ["/rest/api/search"] : []),
        ].includes(url.pathname)
      )
        continue;
      const cursor = url.searchParams.get("cursor");
      if (cursor) return cursor;
    } catch {
      /* Never expose or follow malformed or foreign transport links. */
    }
  }
  return undefined;
}
function operation(descriptor: Descriptor) {
  const pathFields = [...descriptor.route.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
  return defineOperation({
    name: `confluence.${descriptor.name}`,
    contractMajor: 1,
    description: `${descriptor.description}. Fixed Atlassian gateway and cloud ID; one projected response up to 8 MiB, no automatic pagination or retries.`,
    requirements: {
      apiHosts: [host],
      authentication: ["static", "authorization_code"],
      connection: true,
    },
    options,
    input: descriptor.input,
    output: z.strictObject({
      data: descriptor.output,
      pagination: z.strictObject({ nextCursor: z.string().optional() }),
    }),
    example: descriptor.example,
    errors: [
      "confluence-version-conflict",
      "confluence-http-error",
      "confluence-rate-limited",
      "confluence-invalid-response",
      "confluence-response-too-large",
    ],
    async run(context) {
      const input = context.input as Record<string, unknown>;
      const route = descriptor.route.replace(/\{([^}]+)\}/g, (_, name: string) =>
        encodeURIComponent(String(input[name])),
      );
      const apiPath = `/wiki/${descriptor.v1 ? "rest/api" : "api/v2"}${route}`;
      const gatewayPath = `/ex/confluence/${context.options.cloudId}${apiPath}`;
      const parameters: Record<string, unknown> = {};
      let body: Record<string, unknown> | undefined;
      if (descriptor.update)
        body = {
          id: input.pageId,
          status: "current",
          title: input.title,
          body: input.body,
          version: {
            number: Number(input.expectedVersion) + 1,
            ...(input.versionMessage !== undefined ? { message: input.versionMessage } : {}),
          },
        };
      else {
        for (const [key, value] of Object.entries(input)) {
          if (value === undefined || pathFields.includes(key)) continue;
          if (descriptor.body?.includes(key)) {
            body ??= {};
            body[key] = value;
          } else parameters[key] = value;
        }
        if (descriptor.method === "POST") {
          body ??= {};
          body.status = "current";
        }
      }
      if (descriptor.update) {
        const observed = await readProviderJson(
          await context.upstream.request({
            host,
            path: gatewayPath,
            method: "GET",
            headers: [["accept", "application/json"]],
          }),
          "Confluence",
        );
        const current = z
          .object({
            id: z.string(),
            status: z.string(),
            version: z.object({ number: z.number().int().positive() }),
          })
          .safeParse(observed);
        if (!current.success || current.data.id !== input.pageId)
          throw new ServiceError(
            502,
            "confluence-invalid-response",
            "Confluence returned an unexpected current-page envelope",
            { upstream: "may-have-been-sent" },
          );
        if (
          current.data.status !== "current" ||
          current.data.version.number !== input.expectedVersion
        )
          throw new ServiceError(
            409,
            "confluence-version-conflict",
            "Confluence page state or version changed; read the latest page and reconcile before updating",
            { upstream: "may-have-been-sent" },
          );
      }
      const response = await context.upstream.request({
        host,
        path: `${gatewayPath}${query(parameters)}`,
        method: descriptor.method ?? "GET",
        headers: [
          ["accept", "application/json"],
          ...(body ? [["content-type", "application/json"] as [string, string]] : []),
        ],
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (descriptor.update && response.status === 409) {
        response.body.destroy();
        throw new ServiceError(
          409,
          "confluence-version-conflict",
          "Confluence rejected the supplied page version; read the latest page and reconcile before updating",
          { upstream: "may-have-been-sent" },
        );
      }
      const raw = await readProviderJson(response, "Confluence");
      const value = descriptor.output.safeParse(raw);
      if (!value.success)
        throw new ServiceError(
          502,
          "confluence-invalid-response",
          "Confluence returned an unexpected content envelope",
          { upstream: "may-have-been-sent" },
        );
      const cursor = descriptor.list ? nextCursor(response, raw, gatewayPath, apiPath) : undefined;
      return { data: value.data, pagination: cursor === undefined ? {} : { nextCursor: cursor } };
    },
  });
}

export const confluenceProvider: ProviderPackage = {
  id: "confluence",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "confluence.sites.list",
      contractMajor: 1,
      description:
        "List site IDs and scopes available to an OAuth connection; no arbitrary site URLs returned",
      requirements: { apiHosts: [host], authentication: ["authorization_code"], connection: true },
      options: z.strictObject({}),
      input: z.strictObject({}),
      output: z.array(z.object({ id: z.string(), name: z.string(), scopes: z.array(z.string()) })),
      example: {},
      errors: [
        "confluence-http-error",
        "confluence-rate-limited",
        "confluence-invalid-response",
        "confluence-response-too-large",
      ],
      async run(context) {
        const raw = await readProviderJson(
          await context.upstream.request({
            host,
            path: "/oauth/token/accessible-resources",
            method: "GET",
            headers: [["accept", "application/json"]],
          }),
          "Confluence",
        );
        const result = z
          .array(z.object({ id: z.string(), name: z.string(), scopes: z.array(z.string()) }))
          .safeParse(raw);
        if (!result.success)
          throw new ServiceError(
            502,
            "confluence-invalid-response",
            "Confluence returned an unexpected accessible-site envelope",
            { upstream: "may-have-been-sent" },
          );
        return result.data;
      },
    }),
    ...descriptors.map(operation),
  ],
};
