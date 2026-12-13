import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const slug = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/);
const uuid = z
  .string()
  .regex(/^\{?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}?$/);
const options = z.strictObject({ workspace: slug, repository: slug.optional() });
const paging = {
  pagelen: z.number().int().min(10).max(100).default(25),
  nextPage: z.string().url().max(8192).optional(),
};
const repository = z.object({
  uuid: z.string(),
  name: z.string(),
  slug: z.string().optional(),
  full_name: z.string(),
  is_private: z.boolean(),
  created_on: z.string().optional(),
  updated_on: z.string().optional(),
  size: z.number().int().optional(),
  language: z.string().optional(),
  mainbranch: z.object({ name: z.string() }).nullable().optional(),
});
const ref = z.object({
  branch: z.object({ name: z.string() }).optional(),
  commit: z.object({ hash: z.string() }).optional(),
  repository: z
    .object({ uuid: z.string().optional(), full_name: z.string().optional() })
    .optional(),
});
const pullrequest = z.object({
  id: z.number().int(),
  title: z.string(),
  state: z.string(),
  created_on: z.string().optional(),
  updated_on: z.string().optional(),
  comment_count: z.number().int().optional(),
  task_count: z.number().int().optional(),
  source: ref.optional(),
  destination: ref.optional(),
  merge_commit: z.object({ hash: z.string() }).nullable().optional(),
});
const state = z.object({
  type: z.string().optional(),
  name: z.string().optional(),
  result: z.object({ type: z.string().optional(), name: z.string().optional() }).optional(),
});
const pipeline = z.object({
  uuid: z.string(),
  build_number: z.number().int().optional(),
  created_on: z.string().optional(),
  completed_on: z.string().optional(),
  build_seconds_used: z.number().int().optional(),
  state: state.optional(),
  target: z
    .object({
      type: z.string().optional(),
      ref_type: z.string().optional(),
      ref_name: z.string().optional(),
      commit: z.object({ hash: z.string() }).optional(),
    })
    .optional(),
});
const environment = z.object({ uuid: z.string(), name: z.string() });
const deployment = z.object({
  uuid: z.string(),
  state: state.optional(),
  environment: environment.optional(),
  release: z
    .object({
      uuid: z.string().optional(),
      name: z.string().optional(),
      created_on: z.string().optional(),
      commit: z.object({ hash: z.string() }).optional(),
    })
    .optional(),
});
const selections = {
  repository:
    "uuid,name,slug,full_name,is_private,created_on,updated_on,size,language,mainbranch.name",
  pullrequest:
    "id,title,state,created_on,updated_on,comment_count,task_count,source.branch.name,source.commit.hash,source.repository.uuid,source.repository.full_name,destination.branch.name,destination.commit.hash,destination.repository.uuid,destination.repository.full_name,merge_commit.hash",
  pipeline:
    "uuid,build_number,created_on,completed_on,build_seconds_used,state.type,state.name,state.result.type,state.result.name,target.type,target.ref_type,target.ref_name,target.commit.hash",
  deployment:
    "uuid,state.type,state.name,state.result.type,state.result.name,environment.uuid,environment.name,release.uuid,release.name,release.created_on,release.commit.hash",
  environment: "uuid,name",
};
function continuation(value: string, base: URL): URL {
  const u = new URL(value);
  if (
    u.origin !== base.origin ||
    u.pathname !== base.pathname ||
    u.username ||
    u.password ||
    u.hash
  )
    throw new ServiceError(
      400,
      "bitbucket-invalid-continuation",
      "Bitbucket continuation changed the approved endpoint",
    );
  for (const key of new Set([...u.searchParams.keys(), ...base.searchParams.keys()]))
    if (
      u.searchParams.getAll(key).length > 1 ||
      (!["page", "cursor", "after", "before"].includes(key) &&
        u.searchParams.get(key) !== base.searchParams.get(key))
    )
      throw new ServiceError(
        400,
        "bitbucket-invalid-continuation",
        "Bitbucket continuation changed a report filter",
      );
  if (!["page", "cursor", "after", "before"].some((k) => u.searchParams.has(k)))
    throw new ServiceError(
      400,
      "bitbucket-invalid-continuation",
      "Bitbucket continuation has no supported pagination marker",
    );
  return u;
}
function operation(
  name:
    | "repositories.list"
    | "repositories.get"
    | "pullrequests.list"
    | "pullrequests.get"
    | "pipelines.list"
    | "pipelines.get"
    | "deployments.list"
    | "environments.list",
) {
  const list = name.endsWith("list"),
    family = name.split(".")[0]!,
    row =
      family === "repositories"
        ? repository
        : family === "pullrequests"
          ? pullrequest
          : family === "pipelines"
            ? pipeline
            : family === "deployments"
              ? deployment
              : environment;
  const input =
    name === "pullrequests.get"
      ? z.strictObject({ pullrequestId: z.number().int().positive() })
      : name === "pipelines.get"
        ? z.strictObject({ pipelineUuid: uuid })
        : name === "pullrequests.list"
          ? z.strictObject({
              ...paging,
              state: z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]).default("OPEN"),
            })
          : name === "pipelines.list"
            ? z.strictObject({
                ...paging,
                status: z
                  .enum([
                    "PARSING",
                    "PENDING",
                    "PAUSED",
                    "HALTED",
                    "BUILDING",
                    "ERROR",
                    "PASSED",
                    "FAILED",
                    "STOPPED",
                    "UNKNOWN",
                  ])
                  .optional(),
                branch: z.string().min(1).max(255).optional(),
              })
            : list
              ? z.strictObject(paging)
              : z.strictObject({});
  const page = z.object({
    values: z.array(row).max(100),
    pagelen: z.number().int().nonnegative().optional(),
    page: z.number().int().positive().optional(),
    size: z.number().int().nonnegative().optional(),
    next: z.string().url().max(8192).optional(),
  });
  return defineOperation({
    name: `bitbucket.${name}`,
    contractMajor: 1,
    description:
      "Read one fixed-workspace/repository Bitbucket Cloud metadata report without source, credentials, logs, variables or mutable actions.",
    requirements: {
      apiHosts: ["https://api.bitbucket.org/2.0"],
      authentication: ["static", "authorization_code"],
      credentialPlacements: ["basic", "bearer"],
      connection: true,
    },
    options: options.refine(
      (v) => name === "repositories.list" || !!v.repository,
      "Bind one repository",
    ),
    input,
    output: z.object({
      httpStatus: z.number().int(),
      result: z.union([row, page.omit({ next: true })]),
      nextPage: z.string().nullable(),
    }),
    example:
      name === "pullrequests.get"
        ? { pullrequestId: 1 }
        : name === "pipelines.get"
          ? { pipelineUuid: "11111111-1111-4111-8111-111111111111" }
          : {},
    async run({ input, options, upstream }) {
      const v = input as Record<string, unknown>;
      let path = `/repositories/${encodeURIComponent(options.workspace)}`;
      if (name !== "repositories.list") path += `/${encodeURIComponent(options.repository!)}`;
      if (family !== "repositories") path += `/${family}`;
      if (name === "pullrequests.get") path += `/${v.pullrequestId}`;
      if (name === "pipelines.get") path += `/${encodeURIComponent(String(v.pipelineUuid))}`;
      const base = new URL(`https://api.bitbucket.org/2.0${path}`),
        key =
          family === "repositories"
            ? "repository"
            : family === "pullrequests"
              ? "pullrequest"
              : family === "pipelines"
                ? "pipeline"
                : family === "deployments"
                  ? "deployment"
                  : "environment",
        fields = selections[key].split(",");
      base.searchParams.set(
        "fields",
        list
          ? ["next", "pagelen", "page", "size", ...fields.map((f) => `values.${f}`)].join(",")
          : fields.join(","),
      );
      if (list) base.searchParams.set("pagelen", String(v.pagelen));
      if (v.state) base.searchParams.set("state", String(v.state));
      if (v.status) base.searchParams.set("status", String(v.status));
      if (v.branch) {
        base.searchParams.set("target.ref_type", "BRANCH");
        base.searchParams.set("target.ref_name", String(v.branch));
      }
      const url = v.nextPage ? continuation(String(v.nextPage), base) : base;
      const response = await upstream.request({
        host: "https://api.bitbucket.org/2.0",
        path: `${path}${url.search}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const raw = await readProviderJson(response, "Bitbucket");
      if (!list) {
        const parsed = row.safeParse(raw);
        if (!parsed.success)
          throw new ServiceError(
            502,
            "bitbucket-invalid-response",
            "Bitbucket returned unexpected metadata",
            { upstream: "may-have-been-sent" },
          );
        const r = parsed.data;
        if (
          (name === "pullrequests.get" && "id" in r && r.id !== v.pullrequestId) ||
          (name === "pipelines.get" &&
            "uuid" in r &&
            r.uuid.replace(/[{}]/g, "").toLowerCase() !==
              String(v.pipelineUuid).replace(/[{}]/g, "").toLowerCase()) ||
          (name === "repositories.get" &&
            "full_name" in r &&
            typeof r.full_name === "string" &&
            r.full_name.toLowerCase() !==
              `${options.workspace}/${options.repository}`.toLowerCase())
        )
          throw new ServiceError(
            502,
            "bitbucket-binding-mismatch",
            "Bitbucket returned another resource identity",
            { upstream: "may-have-been-sent" },
          );
        return { httpStatus: response.status, result: parsed.data, nextPage: null };
      }
      const parsed = page.safeParse(raw);
      if (!parsed.success || parsed.data.values.length > Number(v.pagelen))
        throw new ServiceError(
          502,
          "bitbucket-invalid-response",
          "Bitbucket returned an unexpected bounded page",
          { upstream: "may-have-been-sent" },
        );
      const { next, ...result } = parsed.data;
      let nextPage: string | null = null;
      if (next) {
        try {
          const n = continuation(next, base);
          if (n.href === url.href) throw new Error();
          nextPage = n.href;
        } catch {
          throw new ServiceError(
            502,
            "bitbucket-invalid-continuation",
            "Bitbucket returned an unsafe or unsupported continuation",
            { upstream: "may-have-been-sent" },
          );
        }
      }
      return { httpStatus: response.status, result, nextPage };
    },
  });
}
export const bitbucketProvider: ProviderPackage = {
  id: "bitbucket",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation("repositories.list"),
    operation("repositories.get"),
    operation("pullrequests.list"),
    operation("pullrequests.get"),
    operation("pipelines.list"),
    operation("pipelines.get"),
    operation("deployments.list"),
    operation("environments.list"),
  ],
};
