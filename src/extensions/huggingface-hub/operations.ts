import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://huggingface.co/api";
const metadata = z.object({
  id: z.string(),
  private: z.literal(false),
  author: z.string().optional(),
  sha: z.string().optional(),
  lastModified: z.string().optional(),
  createdAt: z.string().optional(),
  downloads: z.int().nonnegative().optional(),
  likes: z.int().nonnegative().optional(),
  tags: z.array(z.string()).max(500).optional(),
  pipeline_tag: z.string().nullable().optional(),
  library_name: z.string().nullable().optional(),
  gated: z.union([z.boolean(), z.string()]).optional(),
  disabled: z.boolean().optional(),
});
const repository = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/)
  .refine((v) => !v.includes(".."));
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Unexpected public Hugging Face Hub metadata or paging boundary",
    { upstream: "may-have-been-sent" },
  );
}
const requirements = { authentication: ["none"] as const, connection: false, apiHosts: [host] };
function search(entity: "models" | "datasets") {
  return defineOperation({
    name: `huggingface-hub.${entity}.search`,
    contractMajor: 1,
    description:
      "Read one bounded anonymous Hub metadata search page; validate same-resource/fixed-query Link cursor and never download models/data or invoke inference.",
    requirements,
    options: z.strictObject({}),
    input: z.strictObject({
      search: z.string().min(2).max(200),
      limit: z.int().min(1).max(50).default(10),
      cursor: z.string().min(1).max(20000).optional(),
    }),
    output: z.object({ results: z.array(metadata).max(50), nextCursor: z.string().nullable() }),
    example: { search: entity === "models" ? "gpt2" : "squad", limit: 2 },
    async run(ctx) {
      const i = ctx.input;
      const fixed = new URLSearchParams({
        search: i.search,
        sort: "downloads",
        direction: "-1",
        limit: String(i.limit),
      });
      const q = new URLSearchParams(fixed);
      if (i.cursor) q.set("cursor", i.cursor);
      const response = await ctx.upstream.request({
        host,
        path: `/${entity}?${q}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const raw = await readProviderJson(response);
      const p = z.array(metadata).max(50).safeParse(raw);
      if (!p.success || p.data.length > i.limit) throw invalid();
      const links = response.headers
        .filter(([k]) => k.toLowerCase() === "link")
        .map(([, v]) => v)
        .join(",");
      const next = [...links.matchAll(/<([^>]+)>\s*;\s*rel=(?:"([^"]+)"|([^;,\s]+))/g)].filter(
        (m) => (m[2] ?? m[3])!.split(" ").includes("next"),
      );
      if (next.length > 1 || (links.includes("next") && next.length === 0)) throw invalid();
      let nextCursor: string | null = null;
      if (next[0]) {
        let u: URL;
        try {
          u = new URL(next[0][1]!);
        } catch {
          throw invalid();
        }
        if (
          u.origin !== "https://huggingface.co" ||
          u.pathname !== `/api/${entity}` ||
          u.hash ||
          u.username ||
          u.password
        )
          throw invalid();
        for (const [k, v] of fixed)
          if (u.searchParams.getAll(k).length !== 1 || u.searchParams.get(k) !== v) throw invalid();
        for (const k of u.searchParams.keys()) if (!fixed.has(k) && k !== "cursor") throw invalid();
        if (u.searchParams.getAll("cursor").length !== 1) throw invalid();
        nextCursor = u.searchParams.get("cursor");
        if (!nextCursor || nextCursor.length > 20000) throw invalid();
      }
      return { results: p.data, nextCursor };
    },
  });
}
function get(entity: "models" | "datasets") {
  return defineOperation({
    name: `huggingface-hub.${entity}.get`,
    contractMajor: 1,
    description:
      "Read one public Hub repository metadata record, current SHA and policy tags; omit card/config/file contents and all inference endpoints.",
    requirements,
    options: z.strictObject({}),
    input: z.strictObject({ repositoryId: repository }),
    output: metadata,
    example: { repositoryId: entity === "models" ? "openai-community/gpt2" : "rajpurkar/squad" },
    async run(ctx) {
      const raw = await readProviderJson(
        await ctx.upstream.request({
          host,
          path: `/${entity}/${ctx.input.repositoryId.split("/").map(encodeURIComponent).join("/")}`,
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
      );
      const p = metadata.safeParse(raw);
      if (!p.success || p.data.id !== ctx.input.repositoryId) throw invalid();
      return p.data;
    },
  });
}
export const huggingfacehubProvider: ProviderPackage = {
  id: "huggingface-hub",
  version: "1.0.0",
  apiMajor: 1,
  operations: [search("models"), get("models"), search("datasets"), get("datasets")],
};
