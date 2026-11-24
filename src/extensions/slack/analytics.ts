import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { parseProviderJsonLines, readProviderBytes, readProviderJson } from "../http-json.ts";
import { defineOperation } from "../provider.ts";

const unpack = promisify(gunzip);
const day = z.iso.date(),
  id = z.string().min(1);
const daily = z.strictObject({
  type: z.enum(["member", "public_channel"]),
  date: day,
  metadata_only: z.literal(false).optional(),
});
const input = z.union([
  daily,
  z.strictObject({ type: z.literal("public_channel"), metadata_only: z.literal(true) }),
]);
const count = z.int().nonnegative().optional(),
  flag = z.boolean().optional();
const member = z.object({
  enterprise_id: id,
  user_id: id,
  date: day,
  is_guest: flag,
  is_billable_seat: flag,
  is_active: flag,
  is_active_ios: flag,
  is_active_android: flag,
  is_active_desktop: flag,
  is_active_apps: flag,
  is_active_workflows: flag,
  is_active_slack_connect: flag,
  reactions_added_count: count,
  messages_posted_count: count,
  channel_messages_posted_count: count,
  files_added_count: count,
  total_calls_count: count,
  slack_calls_count: count,
  slack_huddles_count: count,
  search_count: count,
  date_claimed: count,
});
const channel = z.object({
  enterprise_id: id,
  team_id: id,
  channel_id: id,
  date: day,
  date_created: count,
  date_last_active: count,
  total_members_count: count,
  full_members_count: count,
  guest_member_count: count,
  messages_posted_count: count,
  messages_posted_by_members_count: count,
  members_who_viewed_count: count,
  members_who_posted_count: count,
  reactions_added_count: count,
  visibility: z.string().optional(),
  channel_type: z.string().optional(),
  is_shared_externally: flag,
});
const metadata = z.object({ channel_id: id, name: z.string(), date: day });
const output = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("member"), date: day, rows: z.array(member) }),
  z.object({ kind: z.literal("public_channel"), date: day, rows: z.array(channel) }),
  z.object({ kind: z.literal("channel_metadata"), rows: z.array(metadata) }),
]);
function invalid(): never {
  throw new ServiceError(
    502,
    "slack-invalid-response",
    "Slack returned an invalid analytics export",
    { upstream: "may-have-been-sent" },
  );
}
function records<T extends z.ZodType>(schema: T, values: unknown[]) {
  const parsed = z.array(schema).safeParse(values);
  if (!parsed.success) return invalid();
  return parsed.data;
}
export const slackAnalyticsExport = defineOperation({
  name: "slack.admin.analytics.get-file",
  contractMajor: 1,
  description:
    "Read a Slack Enterprise daily member or public-channel analytics export, or channel ID/name metadata. Returns selected columns from one complete gzip JSONL file (8 MiB decoded, 10,000 rows). Requires an organization user grant with admin.analytics:read.",
  requirements: { apiHosts: ["https://slack.com/api"], connection: true },
  options: z.strictObject({}),
  input,
  output,
  example: { type: "public_channel", date: "2026-01-15" },
  errors: [
    "slack-http-error",
    "slack-api-error",
    "slack-rate-limited",
    "slack-invalid-response",
    "slack-response-too-large",
  ],
  async run({ input, upstream }): Promise<z.input<typeof output>> {
    const q = new URLSearchParams({ type: input.type });
    if (input.metadata_only) q.set("metadata_only", "true");
    else q.set("date", input.date);
    const response = await upstream.request({
      host: "https://slack.com/api",
      path: "/admin.analytics.getFile?" + q,
      method: "GET",
      headers: [["accept", "application/gzip, application/json"]],
    });
    const type = response.headers
      .find(([k]) => k.toLowerCase() === "content-type")?.[1]
      .split(";")[0]
      ?.trim()
      .toLowerCase();
    if (type === "application/json") {
      const data = await readProviderJson(response, "Slack");
      if (data && typeof data === "object" && "ok" in data && data.ok === false) {
        const code =
          "error" in data &&
          typeof data.error === "string" &&
          [
            "missing_scope",
            "not_an_admin",
            "data_not_available_for_date",
            "org_level_email_display_disabled",
            "feature_not_enabled",
            "invalid_auth",
          ].includes(data.error)
            ? data.error
            : "request_refused";
        throw new ServiceError(
          502,
          "slack-api-error",
          "Slack analytics export failed (" + code + ")",
          { upstream: "may-have-been-sent" },
        );
      }
      return invalid();
    }
    const compressed = await readProviderBytes(response, "Slack");
    if (type !== "application/gzip") return invalid();
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(
        await unpack(compressed, { maxOutputLength: 8 * 1024 * 1024 }),
      );
    } catch (e) {
      if (e && typeof e === "object" && "code" in e && e.code === "ERR_BUFFER_TOO_LARGE")
        throw new ServiceError(
          502,
          "slack-response-too-large",
          "Slack analytics exceeds the 8 MiB decoded limit",
          { upstream: "may-have-been-sent" },
        );
      return invalid();
    }
    const rows = parseProviderJsonLines(text, 10000, "Slack");
    if (input.metadata_only) return { kind: "channel_metadata", rows: records(metadata, rows) };
    if (input.type === "member") {
      const selected = records(member, rows);
      if (selected.some((row) => row.date !== input.date)) return invalid();
      return { kind: "member", date: input.date, rows: selected };
    }
    const selected = records(channel, rows);
    if (selected.some((row) => row.date !== input.date)) return invalid();
    return { kind: "public_channel", date: input.date, rows: selected };
  },
});
