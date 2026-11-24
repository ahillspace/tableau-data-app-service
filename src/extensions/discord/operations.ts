import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const id = z
  .string()
  .regex(/^[1-9][0-9]{0,19}$/)
  .refine((v) => BigInt(v) <= 18446744073709551615n);
const options = z.strictObject({
  guildId: id,
  channelId: id,
  allowDelivery: z.boolean().default(false),
});
const channel = z.object({
  id,
  guild_id: id,
  type: z.literal(0),
  name: z.string(),
  last_message_id: id.nullable().optional(),
  parent_id: id.nullable().optional(),
});
const message = z.object({
  id,
  channel_id: id,
  timestamp: z.string(),
  edited_timestamp: z.string().nullable(),
  type: z.number().int(),
  pinned: z.boolean(),
  flags: z.number().int().optional(),
});
function invalid(): never {
  throw new ServiceError(
    502,
    "discord-invalid-response",
    "Discord returned unexpected destination metadata",
    { upstream: "may-have-been-sent" },
  );
}
function operation(kind: "channel.get" | "messages.list" | "report.send") {
  const input =
    kind === "messages.list"
      ? z.strictObject({
          limit: z.number().int().min(1).max(100).default(50),
          before: id.optional(),
        })
      : kind === "report.send"
        ? z.strictObject({ text: z.string().min(1).max(2000) })
        : z.strictObject({});
  return defineOperation({
    name: `discord.${kind}`,
    contractMajor: 1,
    description:
      "Read metadata or deliver an explicitly requested report in one approved guild text channel.",
    requirements: {
      authentication: ["static"],
      credentialPlacements: ["header"],
      ownership: ["shared"],
      connection: true,
    },
    options,
    input,
    output: z.object({
      httpStatus: z.number().int(),
      channel: channel.optional(),
      messages: z.array(message).max(100).optional(),
      message: message.optional(),
      before: id.nullable().optional(),
    }),
    example: kind === "report.send" ? { text: "Report ready." } : {},
    async run({ input, options, upstream }) {
      const v = input as { limit?: number; before?: string; text?: string };
      if (kind === "report.send" && !options.allowDelivery)
        throw new ServiceError(
          403,
          "discord-delivery-disabled",
          "Operator must enable delivery for this destination",
          { upstream: "not-sent" },
        );
      const base = {
        host: "https://discord.com/api/v10/channels",
        headers: [["accept", "application/json"]] as [string, string][],
      };
      const preflight = await upstream.request({
        ...base,
        path: `/${options.channelId}`,
        method: "GET",
      });
      const c = channel.safeParse(await readProviderJson(preflight, "Discord"));
      if (!c.success || c.data.id !== options.channelId || c.data.guild_id !== options.guildId)
        invalid();
      if (kind === "channel.get") return { httpStatus: preflight.status, channel: c.data };
      const q = new URLSearchParams();
      if (v.limit) q.set("limit", String(v.limit));
      if (v.before) q.set("before", v.before);
      const response = await upstream.request({
        ...base,
        path: `/${options.channelId}/messages${kind === "messages.list" ? `?${q}` : ""}`,
        method: kind === "report.send" ? "POST" : "GET",
        headers: [...base.headers, ["content-type", "application/json"]],
        ...(kind === "report.send"
          ? {
              body: JSON.stringify({
                content: v.text,
                allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
                tts: false,
                flags: 4 | 4096,
              }),
            }
          : {}),
      });
      const raw = await readProviderJson(response, "Discord");
      if (kind === "report.send") {
        const r = message.safeParse(raw);
        if (!r.success || r.data.channel_id !== options.channelId) invalid();
        return { httpStatus: response.status, message: r.data };
      }
      const r = z.array(message).max(v.limit!).safeParse(raw);
      if (
        !r.success ||
        r.data.some(
          (x) =>
            x.channel_id !== options.channelId || (v.before && BigInt(x.id) >= BigInt(v.before)),
        )
      )
        invalid();
      return {
        httpStatus: response.status,
        messages: r.data,
        before: r.data.length
          ? r.data.reduce((a, b) => (BigInt(a.id) < BigInt(b.id) ? a : b)).id
          : null,
      };
    },
  });
}
export const discordProvider: ProviderPackage = {
  id: "discord",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [operation("channel.get"), operation("messages.list"), operation("report.send")],
};
