import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const host = "https://hub.docker.com";
const segment = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/);
const tagName = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/);
const options = z.strictObject({ namespace: segment });
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const time = z.string().nullable().optional();
const repository = z.object({
  name: segment,
  namespace: segment,
  is_private: z.literal(false),
  repository_type: z.string().optional(),
  status: z.number().int().optional(),
  status_description: z.string().optional(),
  description: z.string().optional(),
  star_count: count.optional(),
  pull_count: count.optional(),
  last_updated: time,
  last_modified: time,
  date_registered: time,
  is_automated: z.boolean().optional(),
  media_types: z.array(z.string()).optional(),
  content_types: z.array(z.string()).optional(),
});
const image = z.object({
  architecture: z.string().optional(),
  features: z.string().nullable().optional(),
  variant: z.string().nullable().optional(),
  digest: z.string().nullable().optional(),
  os: z.string().optional(),
  os_features: z.string().nullable().optional(),
  os_version: z.string().nullable().optional(),
  size: count.optional(),
  status: z.string().optional(),
  last_pulled: time,
  last_pushed: time,
});
const tag = z.object({
  id: count,
  name: tagName,
  repository: count.optional(),
  full_size: count.optional(),
  images: z.array(image).max(1000),
  last_updated: time,
  tag_status: z.string().optional(),
  tag_last_pulled: time,
  tag_last_pushed: time,
  media_type: z.string().optional(),
  content_type: z.string().optional(),
  digest: z.string().nullable().optional(),
});
const paging = {
  page: z.number().int().min(1).max(10000).default(1),
  pageSize: z.number().int().min(1).max(100).default(25),
};
const pageRepository = z.object({
  count,
  results: z.array(repository).max(100),
  nextPage: count.nullable(),
});
const pageTag = z.object({ count, results: z.array(tag).max(100), nextPage: count.nullable() });
const requirements = { apiHosts: [host], authentication: ["none"], connection: false } as const;
const errors = [
  "dockerhub-http-error",
  "dockerhub-rate-limited",
  "dockerhub-invalid-response",
  "dockerhub-response-too-large",
];
function invalid() {
  return new ServiceError(
    502,
    "dockerhub-invalid-response",
    "Docker Hub returned invalid public metadata or pagination",
    { upstream: "may-have-been-sent" },
  );
}
async function read(context: ProviderContext, path: string): Promise<unknown> {
  return readProviderJson(
    await context.upstream.request({
      host,
      path,
      method: "GET",
      credentials: "omit",
      headers: [["accept", "application/json"]],
    }),
    "DockerHub",
  );
}
function nextPage(value: unknown, path: string, current: number, size: number): number | null {
  if (value === null) return null;
  if (typeof value !== "string") throw invalid();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid();
  }
  if (
    url.origin !== host ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname.replace(/\/$/, "") !== path ||
    [...url.searchParams.keys()].some((key) => !["page", "page_size"].includes(key)) ||
    url.searchParams.getAll("page").length !== 1 ||
    url.searchParams.getAll("page_size").length !== 1 ||
    url.searchParams.get("page_size") !== String(size)
  )
    throw invalid();
  const raw = url.searchParams.get("page")!;
  const page = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(page) || page !== current + 1 || page > 10000) throw invalid();
  return page;
}
const base = (namespace: string) => `/v2/namespaces/${namespace}/repositories`;
export const dockerHubProvider: ProviderPackage = {
  id: "docker-hub",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "docker-hub.repositories.list",
      contractMajor: 1,
      description:
        "List one public repository metadata page in the operator-bound Docker Hub namespace; never authenticate or pull images.",
      requirements,
      options,
      input: z.strictObject(paging),
      output: pageRepository,
      example: { page: 1, pageSize: 25 },
      errors,
      async run(context) {
        const path = base(context.options.namespace);
        const input = context.input;
        const value = z
          .object({ count, next: z.string().nullable(), results: z.array(repository).max(100) })
          .safeParse(await read(context, `${path}?page=${input.page}&page_size=${input.pageSize}`));
        if (
          !value.success ||
          value.data.results.some((entry) => entry.namespace !== context.options.namespace)
        )
          throw invalid();
        return {
          count: value.data.count,
          results: value.data.results,
          nextPage: nextPage(value.data.next, path, input.page, input.pageSize),
        };
      },
    }),
    defineOperation({
      name: "docker-hub.repositories.get",
      contractMajor: 1,
      description:
        "Read a public repository's identity, status and aggregate metadata; excludes full HTML description and account permissions.",
      requirements,
      options,
      input: z.strictObject({ repository: segment }),
      output: repository,
      example: { repository: "alpine" },
      errors,
      async run(context) {
        const value = repository.safeParse(
          await read(context, `${base(context.options.namespace)}/${context.input.repository}`),
        );
        if (
          !value.success ||
          value.data.namespace !== context.options.namespace ||
          value.data.name !== context.input.repository
        )
          throw invalid();
        return value.data;
      },
    }),
    defineOperation({
      name: "docker-hub.tags.list",
      contractMajor: 1,
      description:
        "Read one anonymous public tag/image-platform metadata page. No registry authentication, manifest fetch or blob download.",
      requirements,
      options,
      input: z.strictObject({ repository: segment, ...paging }),
      output: pageTag,
      example: { repository: "alpine", page: 1, pageSize: 25 },
      errors,
      async run(context) {
        const path = `${base(context.options.namespace)}/${context.input.repository}/tags`;
        const input = context.input;
        const value = z
          .object({ count, next: z.string().nullable(), results: z.array(tag).max(100) })
          .safeParse(await read(context, `${path}?page=${input.page}&page_size=${input.pageSize}`));
        if (!value.success) throw invalid();
        return {
          count: value.data.count,
          results: value.data.results,
          nextPage: nextPage(value.data.next, path, input.page, input.pageSize),
        };
      },
    }),
    defineOperation({
      name: "docker-hub.tags.get",
      contractMajor: 1,
      description:
        "Read a public tag and its platform/digest/size timestamps from Docker Hub metadata, without pulling the image.",
      requirements,
      options,
      input: z.strictObject({ repository: segment, tag: tagName }),
      output: tag,
      example: { repository: "alpine", tag: "latest" },
      errors,
      async run(context) {
        const value = tag.safeParse(
          await read(
            context,
            `${base(context.options.namespace)}/${context.input.repository}/tags/${context.input.tag}`,
          ),
        );
        if (!value.success || value.data.name !== context.input.tag) throw invalid();
        return value.data;
      },
    }),
  ],
};
