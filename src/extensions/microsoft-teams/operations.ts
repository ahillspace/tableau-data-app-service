import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { continuation } from "../microsoft-graph/operations.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const host = "https://graph.microsoft.com/v1.0/teams";
const empty = z.strictObject({});
const cursor = z.string().min(1).max(16384);
const teamId = z.uuid();
const channelId = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value !== "." && value !== ".." && !/[\u0000-\u001f\u007f/\\?#%]/.test(value));
const messageId = z.string().regex(/^\d{1,32}$/);
const teamOptions = z.strictObject({ teamId });
const channelOptions = teamOptions.extend({ channelId });
const time = z.string().nullable().optional();
const team = z.object({
  id: teamId,
  displayName: z.string().optional(),
  description: z.string().nullable().optional(),
  isArchived: z.boolean().optional(),
  visibility: z.string().optional(),
  createdDateTime: time,
});
const channel = z.object({
  id: channelId,
  displayName: z.string().optional(),
  description: z.string().nullable().optional(),
  membershipType: z.string().optional(),
  createdDateTime: time,
  isArchived: z.boolean().optional(),
  isFavoriteByDefault: z.boolean().nullable().optional(),
  tenantId: z.string().optional(),
});
const message = z.object({
  id: messageId,
  replyToId: messageId.nullable().optional(),
  messageType: z.string().optional(),
  createdDateTime: time,
  lastModifiedDateTime: time,
  lastEditedDateTime: time,
  deletedDateTime: time,
  importance: z.string().optional(),
  locale: z.string().optional(),
  etag: z.string().optional(),
  channelIdentity: z.object({ teamId, channelId }).nullable().optional(),
  reactions: z.array(z.object({ reactionType: z.string(), createdDateTime: time })).optional(),
});
const readRequirements = {
  apiHosts: [host],
  authentication: ["authorization_code", "client_credentials"],
  credentialPlacements: ["bearer"],
  connection: true,
} as const;
const sendRequirements = { ...readRequirements, authentication: ["authorization_code"] } as const;
const errors = [
  "teams-http-error",
  "teams-rate-limited",
  "teams-invalid-response",
  "teams-response-too-large",
  "invalid-input",
];
function invalid(confirmedId?: string) {
  return new ServiceError(
    502,
    "teams-invalid-response",
    "Teams returned unexpected metadata; delivery was not retried",
    {
      upstream: "may-have-been-sent",
      ...(confirmedId ? { confirmedResource: { kind: "teams-message", id: confirmedId } } : {}),
    },
  );
}
const teamPath = (options: z.output<typeof teamOptions>) => `/${options.teamId}`;
const channelPath = (options: z.output<typeof channelOptions>) =>
  `${teamPath(options)}/channels/${encodeURIComponent(options.channelId)}`;
function validateMessage(
  value: z.output<typeof message>,
  options: z.output<typeof channelOptions>,
  expectedId?: string,
  parent?: string,
) {
  if (
    (expectedId && value.id !== expectedId) ||
    (parent && value.replyToId !== undefined && value.replyToId !== parent) ||
    (value.channelIdentity &&
      (value.channelIdentity.teamId.toLowerCase() !== options.teamId.toLowerCase() ||
        value.channelIdentity.channelId !== options.channelId))
  )
    throw invalid(value.id);
  return value;
}
// Graph can vary percent-encoding of channel IDs. Compare the decoded fixed path, then reuse
// the existing Graph query/token guard with the canonical bound path.
function page(
  next: string,
  path: string,
  parameters: URLSearchParams,
  source: "input" | "response" = "input",
) {
  try {
    const url = new URL(next);
    if (decodeURIComponent(url.pathname) !== decodeURIComponent(`/v1.0${path}`)) throw Error();
    url.pathname = `/v1.0${path}`;
    // Teams continuation tokens may carry the page size without echoing $top.
    const expected = new URLSearchParams(parameters);
    if (!url.searchParams.has("$top") && url.searchParams.get("$skiptoken"))
      expected.delete("$top");
    return continuation(url.href, path, expected);
  } catch {
    if (source === "response") throw invalid();
    throw new ServiceError(
      400,
      "invalid-input",
      "Expected Teams pagination for the same bound resource",
      { upstream: "not-sent" },
    );
  }
}
function samePage(next: string, previous: string) {
  const current = new URL(next).searchParams;
  const prior = new URL(previous).searchParams;
  return ["$skiptoken", "$skip"].every((key) => current.get(key) === prior.get(key));
}

async function read(context: ProviderContext, path: string) {
  return readProviderJson(
    await context.upstream.request({
      host,
      path,
      method: "GET",
      headers: [["accept", "application/json"]],
    }),
    "Teams",
  );
}
function single<I extends z.ZodType, O extends z.ZodType, C extends z.ZodType>(
  name: string,
  input: I,
  output: O,
  options: C,
  path: (input: z.output<I>, config: z.output<C>) => string,
  validate: (value: z.output<O>, input: z.output<I>, config: z.output<C>) => void,
) {
  return defineOperation({
    name: `microsoft-teams.${name}`,
    contractMajor: 1,
    description:
      "Read projected Teams metadata from the exact operator-bound team/channel; no message content, attachments or user addresses",
    requirements: readRequirements,
    input,
    output,
    options,
    example:
      name === "messages.get"
        ? { messageId: "1700000000000" }
        : name === "replies.get"
          ? { messageId: "1700000000000", replyId: "1700000000001" }
          : {},
    errors,
    async run(context) {
      const parsed = output.safeParse(await read(context, path(context.input, context.options)));
      if (!parsed.success) throw invalid();
      validate(parsed.data, context.input, context.options);
      return parsed.data as z.input<O>;
    },
  });
}
const pageInput = {
  top: z.int().min(1).max(50).default(20),
  cursor: cursor.optional(),
};
const operations = [
  single(
    "team.get",
    empty,
    team,
    teamOptions,
    (_, options) => teamPath(options),
    (value, _, options) => {
      if (value.id.toLowerCase() !== options.teamId.toLowerCase()) throw invalid();
    },
  ),
  single(
    "channel.get",
    empty,
    channel,
    channelOptions,
    (_, options) => channelPath(options),
    (value, _, options) => {
      if (value.id !== options.channelId) throw invalid();
    },
  ),
  single(
    "messages.get",
    z.strictObject({ messageId }),
    message,
    channelOptions,
    (input, options) => `${channelPath(options)}/messages/${input.messageId}`,
    (value, input, options) => {
      validateMessage(value, options, input.messageId);
    },
  ),
  single(
    "replies.get",
    z.strictObject({ messageId, replyId: messageId }),
    message,
    channelOptions,
    (input, options) =>
      `${channelPath(options)}/messages/${input.messageId}/replies/${input.replyId}`,
    (value, input, options) => {
      validateMessage(value, options, input.replyId, input.messageId);
    },
  ),
];
function messages(replies: boolean) {
  const input = z.strictObject({ ...pageInput, ...(replies ? { messageId } : {}) });
  return defineOperation({
    name: `microsoft-teams.${replies ? "replies" : "messages"}.list`,
    contractMajor: 1,
    description:
      "Read one native-order Teams message metadata page without bodies, replies expansion, attachments or sender addresses",
    requirements: readRequirements,
    options: channelOptions,
    input,
    output: z.object({ value: z.array(message).max(50), next: cursor.nullable() }),
    example: replies ? { messageId: "1700000000000", top: 20 } : { top: 20 },
    errors,
    async run(context) {
      const path = `${channelPath(context.options)}/messages${replies ? `/${context.input.messageId}/replies` : ""}`;
      const params = new URLSearchParams({ $top: String(context.input.top) });
      const target = context.input.cursor
        ? page(context.input.cursor, `/teams${path}`, params).replace(/^\/teams/, "")
        : `${path}?${params}`;
      const parsed = z
        .object({
          value: z.array(message).max(context.input.top),
          "@odata.nextLink": cursor.optional(),
        })
        .safeParse(await read(context, target));
      if (!parsed.success) throw invalid();
      for (const value of parsed.data.value)
        validateMessage(
          value,
          context.options,
          undefined,
          replies ? (context.input.messageId as string) : undefined,
        );
      const next = parsed.data["@odata.nextLink"] ?? null;
      if (next) {
        page(next, `/teams${path}`, params, "response");
        if (context.input.cursor && samePage(next, context.input.cursor)) throw invalid();
      }
      return { value: parsed.data.value, next };
    },
  });
}
const reportText = z
  .string()
  .min(1)
  .max(4000)
  .refine(
    (value) =>
      value.trim().length > 0 &&
      Buffer.byteLength(value) <= 16384 &&
      !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value),
  );
function send(reply: boolean) {
  return defineOperation({
    name: `microsoft-teams.${reply ? "replies" : "messages"}.post-report`,
    contractMajor: 1,
    description:
      "Post one explicit plain-text report to the bound channel as the delegated user; no automatic replay or migration/app-only delivery",
    requirements: sendRequirements,
    options: channelOptions,
    input: z.strictObject({ text: reportText, ...(reply ? { messageId } : {}) }),
    output: message,
    example: reply
      ? { messageId: "1700000000000", text: "Report refreshed: 12 open opportunities." }
      : { text: "Weekly report: 12 open opportunities." },
    errors,
    async run(context) {
      const path = `${channelPath(context.options)}/messages${reply ? `/${context.input.messageId}/replies` : ""}`;
      const response = await context.upstream.request({
        host,
        path,
        method: "POST",
        headers: [
          ["accept", "application/json"],
          ["content-type", "application/json"],
        ],
        body: JSON.stringify({ body: { contentType: "text", content: context.input.text } }),
      });
      const value = await readProviderJson(response, "Teams");
      const confirmed = messageId.safeParse(
        value && typeof value === "object" && "id" in value ? value.id : undefined,
      );
      const parsed = message.safeParse(value);
      if (!parsed.success || response.status !== 201)
        throw invalid(confirmed.success ? confirmed.data : undefined);
      return validateMessage(
        parsed.data,
        context.options,
        undefined,
        reply ? (context.input.messageId as string) : undefined,
      );
    },
  });
}
export const microsoftTeamsProvider: ProviderPackage = {
  id: "microsoft-teams",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    ...operations,
    defineOperation({
      name: "microsoft-teams.channels.list",
      contractMajor: 1,
      description:
        "List channel metadata within the exact bound team; private/shared visibility follows Graph permissions and membership",
      requirements: readRequirements,
      options: teamOptions,
      input: z.strictObject({ cursor: cursor.optional() }),
      output: z.object({ value: z.array(channel).max(1000), next: cursor.nullable() }),
      example: {},
      errors,
      async run(context) {
        const path = `${teamPath(context.options)}/channels`,
          params = new URLSearchParams();
        const target = context.input.cursor
          ? page(context.input.cursor, `/teams${path}`, params).replace(/^\/teams/, "")
          : path;
        const parsed = z
          .object({ value: z.array(channel).max(1000), "@odata.nextLink": cursor.optional() })
          .safeParse(await read(context, target));
        if (!parsed.success) throw invalid();
        const next = parsed.data["@odata.nextLink"] ?? null;
        if (next) {
          page(next, `/teams${path}`, params, "response");
          if (context.input.cursor && samePage(next, context.input.cursor)) throw invalid();
        }
        return { value: parsed.data.value, next };
      },
    }),
    messages(false),
    messages(true),
    send(false),
    send(true),
  ],
};
