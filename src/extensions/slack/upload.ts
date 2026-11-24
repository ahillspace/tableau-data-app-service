import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderText } from "../http-json.ts";
import { defineOperation, type ProviderContext } from "../provider.ts";
import { slackUploadTarget } from "./upload-url.ts";

const api = "https://slack.com/api",
  files = "https://files.slack.com";
const fileId = z.string().regex(/^F[A-Z0-9]{1,63}$/);
const maxBytes = 2 * 1024 * 1024;
const content = z.discriminatedUnion("encoding", [
  z.strictObject({ encoding: z.literal("utf8"), data: z.string().min(1).max(maxBytes) }),
  z.strictObject({
    encoding: z.literal("base64"),
    data: z
      .base64()
      .min(4)
      .max(4 * Math.ceil(maxBytes / 3)),
  }),
]);
const input = z
  .strictObject({
    filename: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .regex(/^[^/\\\r\n\0]+$/),
    content,
    title: z.string().max(255).optional(),
    channel_id: z
      .string()
      .regex(/^[CDG][A-Z0-9]{1,63}$/)
      .optional(),
    initial_comment: z.string().max(4000).optional(),
    thread_ts: z
      .string()
      .regex(/^\d{1,16}\.\d{1,12}$/)
      .optional(),
  })
  .refine(
    (x) => Boolean(x.channel_id) || (!x.thread_ts && !x.initial_comment),
    "A thread or introduction requires a channel",
  );
const result = z.object({ file_id: fileId, title: z.string().optional() });
const prepared = z.object({ ok: z.literal(true), file_id: fileId, upload_url: z.unknown() });
const completed = z.object({
  ok: z.literal(true),
  files: z.array(z.object({ id: fileId, title: z.string().optional() })),
});

async function slackCall(ctx: ProviderContext, path: string, body: string, type: string) {
  const raw = await ctx.upstream.request({
    host: api,
    path,
    method: "POST",
    headers: [
      ["accept", "application/json"],
      ["content-type", type],
    ],
    body,
  });
  const value = await readProviderJson(raw, "Slack");
  if (value && typeof value === "object" && "ok" in value && value.ok === false)
    throw new ServiceError(502, "slack-api-error", "Slack declined the file operation", {
      upstream: "may-have-been-sent",
      upstreamStatus: raw.status,
    });
  return value;
}
export const slackReportUpload = defineOperation({
  name: "slack.files.upload-report",
  contractMajor: 1,
  description:
    "Upload and complete one text or base64 report (up to 2 MiB). Optional channel, introduction and thread. A failed later step preserves the allocated Slack file ID; no automatic retries.",
  requirements: { apiHosts: [api, files], credentialPlacements: ["bearer"], connection: true },
  input,
  output: result,
  options: z.strictObject({}),
  example: {
    filename: "report.csv",
    content: { encoding: "utf8", data: "Stage,Count\nOpen,3\n" },
    channel_id: "C123",
  },
  errors: [
    "slack-upload-too-large",
    "slack-http-error",
    "slack-api-error",
    "slack-rate-limited",
    "slack-response-too-large",
    "slack-invalid-response",
    "slack-upload-destination-invalid",
    "slack-upload-transfer-unconfirmed",
    "slack-upload-completion-unconfirmed",
  ],
  async run(ctx) {
    const x = ctx.input;
    const bytes = Buffer.from(x.content.data, x.content.encoding);
    if (bytes.length > maxBytes)
      throw new ServiceError(
        413,
        "slack-upload-too-large",
        "Encoded file exceeds the 2 MiB limit",
        { upstream: "not-sent" },
      );
    const start = prepared.safeParse(
      await slackCall(
        ctx,
        "/files.getUploadURLExternal",
        new URLSearchParams({ filename: x.filename, length: String(bytes.length) }).toString(),
        "application/x-www-form-urlencoded",
      ),
    );
    if (!start.success)
      throw new ServiceError(
        502,
        "slack-invalid-response",
        "Slack did not supply a valid upload identity",
        { upstream: "may-have-been-sent" },
      );
    const id = start.data.file_id,
      confirmedResource = { kind: "slack-file", id };
    const target = slackUploadTarget(start.data.upload_url);
    if (!target)
      throw new ServiceError(
        502,
        "slack-upload-destination-invalid",
        "Slack allocated a file but returned an unsupported upload destination",
        { confirmedResource, upstream: "may-have-been-sent" },
      );
    let phase: "transfer" | "completion" = "transfer";
    try {
      const sent = await ctx.upstream.request({
        host: files,
        path: target,
        method: "POST",
        credentials: "omit",
        headers: [["content-type", "application/octet-stream"]],
        body: bytes,
      });
      await readProviderText(sent, "Slack");
      if (sent.status !== 200)
        throw new ServiceError(502, "slack-invalid-response", "Unexpected upload acknowledgement", {
          upstreamStatus: sent.status,
        });
      phase = "completion";
      const reply = completed.safeParse(
        await slackCall(
          ctx,
          "/files.completeUploadExternal",
          JSON.stringify({
            files: [{ id, ...(x.title === undefined ? {} : { title: x.title }) }],
            ...(x.channel_id ? { channel_id: x.channel_id } : {}),
            ...(x.thread_ts ? { thread_ts: x.thread_ts } : {}),
            ...(x.initial_comment === undefined ? {} : { initial_comment: x.initial_comment }),
          }),
          "application/json",
        ),
      );
      const file = reply.success && reply.data.files.find((file) => file.id === id);
      if (!file)
        throw new ServiceError(
          502,
          "slack-invalid-response",
          "Slack did not confirm the allocated file",
        );
      return { file_id: id, ...(file.title === undefined ? {} : { title: file.title }) };
    } catch (error) {
      const cause = error instanceof ServiceError ? error : undefined;
      throw new ServiceError(
        cause?.status ?? 502,
        `slack-upload-${phase}-unconfirmed`,
        `Slack file ${phase} was not confirmed. Inspect the allocated file before another upload.`,
        {
          confirmedResource,
          upstream: "may-have-been-sent",
          ...(cause?.upstreamStatus === undefined ? {} : { upstreamStatus: cause.upstreamStatus }),
          ...(cause?.retryAfterSeconds === undefined
            ? {}
            : { retryAfterSeconds: cause.retryAfterSeconds }),
        },
      );
    }
  },
});
