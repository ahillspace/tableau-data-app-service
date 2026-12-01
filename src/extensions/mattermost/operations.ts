import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { numericContinuation } from "../numeric-continuation.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const pageRange = z.number().int().min(0).max(10000);
const id = z.string().regex(/^[a-z0-9]{26}$/);
const server = z
  .string()
  .url()
  .refine((value) => {
    try {
      const u = new URL(value);
      return (
        u.protocol === "https:" &&
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        u.pathname === "/" &&
        u.origin === value
      );
    } catch {
      return false;
    }
  }, "Use an exact HTTPS origin without trailing slash");
const options = z.strictObject({
  server,
  teamId: id,
  channelId: id,
  allowDelivery: z.boolean().default(false),
});
const channel = z.object({
  id,
  team_id: id,
  type: z.enum(["O", "P"]),
  name: z.string(),
  display_name: z.string(),
  create_at: z.number().int(),
  update_at: z.number().int(),
  delete_at: z.literal(0),
  total_msg_count: z.number().int().nonnegative().optional(),
});
const post = z.object({
  id,
  channel_id: id,
  create_at: z.number().int(),
  update_at: z.number().int(),
  edit_at: z.number().int(),
  delete_at: z.number().int(),
  root_id: z.union([id, z.literal("")]),
  type: z.string(),
  is_pinned: z.boolean().optional(),
});
function invalid(): never {
  throw new ServiceError(
    502,
    "mattermost-invalid-response",
    "Mattermost returned unexpected destination metadata",
    { upstream: "may-have-been-sent" },
  );
}
function operation(kind: "channel.get" | "posts.list" | "report.send") {
  const input =
    kind === "posts.list"
      ? z.strictObject({
          page: pageRange.default(0),
          per_page: z.number().int().min(1).max(100).default(50),
        })
      : kind === "report.send"
        ? z.strictObject({
            text: z
              .string()
              .min(1)
              .max(2000)
              .refine((v) => !v.includes("@"), "Reports cannot contain @ mention syntax"),
          })
        : z.strictObject({});
  return defineOperation({
    name: `mattermost.${kind}`,
    contractMajor: 1,
    description:
      "Read channel/post metadata or explicitly deliver a mention-free report in one approved team channel.",
    requirements: {
      authentication: ["static"],
      credentialPlacements: ["bearer"],
      ownership: ["shared"],
      connection: true,
    },
    options,
    input,
    example: kind === "report.send" ? { text: "Report ready." } : {},
    output: z.object({
      httpStatus: z.number().int(),
      channel: channel.optional(),
      posts: z.array(post).max(100).optional(),
      post: post.optional(),
      nextPage: z.number().int().nullable().optional(),
      limitReached: z.boolean().optional(),
    }),
    async run({ input, options, upstream }) {
      const v = input as { page?: number; per_page?: number; text?: string };
      if (kind === "report.send" && !options.allowDelivery)
        throw new ServiceError(
          403,
          "mattermost-delivery-disabled",
          "Operator must enable delivery for this destination",
          { upstream: "not-sent" },
        );
      const host = `${options.server}/api/v4`,
        headers: [string, string][] = [["accept", "application/json"]];
      const preflight = await upstream.request({
        host,
        path: `/channels/${options.channelId}`,
        method: "GET",
        headers,
      });
      const c = channel.safeParse(await readProviderJson(preflight, "Mattermost"));
      if (!c.success || c.data.id !== options.channelId || c.data.team_id !== options.teamId)
        invalid();
      if (kind === "channel.get") return { httpStatus: preflight.status, channel: c.data };
      const q = new URLSearchParams({ page: String(v.page), per_page: String(v.per_page) });
      const response = await upstream.request({
        host,
        path:
          kind === "report.send"
            ? "/posts?silent=true&set_online=false"
            : `/channels/${options.channelId}/posts?${q}`,
        method: kind === "report.send" ? "POST" : "GET",
        headers: [...headers, ["content-type", "application/json"]],
        ...(kind === "report.send"
          ? { body: JSON.stringify({ channel_id: options.channelId, message: v.text }) }
          : {}),
      });
      const raw = await readProviderJson(response, "Mattermost");
      if (kind === "report.send") {
        const r = post.safeParse(raw);
        if (!r.success || r.data.channel_id !== options.channelId) invalid();
        return { httpStatus: response.status, post: r.data };
      }
      const r = z
        .object({ order: z.array(id).max(v.per_page!), posts: z.record(id, post) })
        .safeParse(raw);
      if (
        !r.success ||
        Object.keys(r.data.posts).length > v.per_page! ||
        new Set(r.data.order).size !== r.data.order.length ||
        Object.entries(r.data.posts).some(
          ([key, p]) => key !== p.id || p.channel_id !== options.channelId,
        ) ||
        r.data.order.some((key) => !r.data.posts[key])
      )
        invalid();
      const continuation = numericContinuation(
        r.data.order.length === v.per_page ? v.page! + 1 : null,
        pageRange,
      );
      return {
        httpStatus: response.status,
        posts: r.data.order.map((key) => r.data.posts[key]!),
        nextPage: continuation.cursor,
        limitReached: continuation.limitReached,
      };
    },
  });
}
export const mattermostProvider: ProviderPackage = {
  id: "mattermost",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [operation("channel.get"), operation("posts.list"), operation("report.send")],
};
