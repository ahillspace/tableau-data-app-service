import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const options = z.strictObject({ dataCenter: z.string().regex(/^us[1-9][0-9]{0,2}$/) });
const id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const page = {
  count: z.int().min(1).max(100).default(50),
  offset: z.int().nonnegative().default(0),
};
const audience = z.object({
  id,
  name: z.string(),
  date_created: z.string().optional(),
  stats: z
    .object({
      member_count: z.number().optional(),
      unsubscribe_count: z.number().optional(),
      cleaned_count: z.number().optional(),
      campaign_count: z.number().optional(),
      open_rate: z.number().optional(),
      click_rate: z.number().optional(),
    })
    .optional(),
});
const campaign = z.object({
  id,
  type: z.string().optional(),
  status: z.string(),
  create_time: z.string().optional(),
  send_time: z.string().optional(),
  emails_sent: z.number().optional(),
  recipients: z
    .object({
      list_id: z.string().optional(),
      list_name: z.string().optional(),
      recipient_count: z.number().optional(),
    })
    .optional(),
  settings: z
    .object({ title: z.string().optional(), subject_line: z.string().optional() })
    .optional(),
});
const report = z.object({
  id,
  campaign_title: z.string().optional(),
  type: z.string().optional(),
  emails_sent: z.number().optional(),
  send_time: z.string().optional(),
  abuse_reports: z.number().optional(),
  unsubscribed: z.number().optional(),
  bounces: z
    .object({
      hard_bounces: z.number().optional(),
      soft_bounces: z.number().optional(),
      syntax_errors: z.number().optional(),
    })
    .optional(),
  opens: z
    .object({
      opens_total: z.number().optional(),
      unique_opens: z.number().optional(),
      open_rate: z.number().optional(),
      last_open: z.string().optional(),
    })
    .optional(),
  clicks: z
    .object({
      clicks_total: z.number().optional(),
      unique_clicks: z.number().optional(),
      unique_subscriber_clicks: z.number().optional(),
      click_rate: z.number().optional(),
      last_click: z.string().optional(),
    })
    .optional(),
});
const audienceFields =
  "id,name,date_created,stats.member_count,stats.unsubscribe_count,stats.cleaned_count,stats.campaign_count,stats.open_rate,stats.click_rate";
const campaignFields =
  "id,type,status,create_time,send_time,emails_sent,recipients.list_id,recipients.list_name,recipients.recipient_count,settings.title,settings.subject_line";
const reportFields =
  "id,campaign_title,type,emails_sent,send_time,abuse_reports,unsubscribed,bounces,opens,clicks";
function operation<I extends z.ZodType, O extends z.ZodType>(c: {
  name: string;
  description: string;
  input: I;
  output: O;
  example: z.JSONType;
  path(i: z.output<I>): string;
  expectedId?(i: z.output<I>): string;
}) {
  return defineOperation({
    name: c.name,
    description: c.description,
    contractMajor: 1,
    requirements: { authentication: ["static"], connection: true },
    options,
    input: c.input,
    output: c.output,
    example: c.example,
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(context) {
      const value = await readProviderJson(
        await context.upstream.request({
          host: `https://${context.options.dataCenter}.api.mailchimp.com/3.0`,
          path: c.path(context.input),
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
      );
      const p = c.output.safeParse(value);
      if (
        !p.success ||
        (c.expectedId && (p.data as { id: string }).id !== c.expectedId(context.input))
      )
        throw new ServiceError(
          502,
          "provider-invalid-response",
          "Mailchimp returned an unexpected reporting response",
          { upstream: "may-have-been-sent" },
        );
      return p.data as z.input<O>;
    },
  });
}
function pagedQuery(
  i: { count: number; offset: number },
  key: string,
  fields: string,
  extra: Record<string, string> = {},
) {
  return new URLSearchParams({
    count: String(i.count),
    offset: String(i.offset),
    fields: `${fields
      .split(",")
      .map((f) => `${key}.${f}`)
      .join(",")},total_items`,
    ...extra,
  });
}
export const mailchimpProvider: ProviderPackage = {
  id: "mailchimp",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "mailchimp.audiences.list",
      description: "Read one compact audience list page without subscriber/contact data.",
      input: z.strictObject(page),
      output: z.object({ lists: z.array(audience), total_items: z.int().nonnegative() }),
      example: { count: 50 },
      path: (i) => `/lists?${pagedQuery(i, "lists", audienceFields)}`,
    }),
    operation({
      name: "mailchimp.audiences.get",
      description: "Get one audience's identity and aggregate statistics.",
      input: z.strictObject({ audienceId: id }),
      output: audience,
      example: { audienceId: "audience-1" },
      path: (i) => `/lists/${i.audienceId}?fields=${audienceFields}`,
      expectedId: (i) => i.audienceId,
    }),
    operation({
      name: "mailchimp.campaigns.list",
      description:
        "Read one campaign metadata page, optionally filtered by audience/status, without sending.",
      input: z.strictObject({
        ...page,
        audienceId: id.optional(),
        status: z.enum(["save", "paused", "schedule", "sending", "sent"]).optional(),
      }),
      output: z.object({ campaigns: z.array(campaign), total_items: z.int().nonnegative() }),
      example: { status: "sent", count: 50 },
      path: (i) =>
        `/campaigns?${pagedQuery(i, "campaigns", campaignFields, { ...(i.audienceId === undefined ? {} : { list_id: i.audienceId }), ...(i.status === undefined ? {} : { status: i.status }) })}`,
    }),
    operation({
      name: "mailchimp.campaigns.get",
      description: "Read one campaign's actual provider status and compact metadata.",
      input: z.strictObject({ campaignId: id }),
      output: campaign,
      example: { campaignId: "campaign-1" },
      path: (i) => `/campaigns/${i.campaignId}?fields=${campaignFields}`,
      expectedId: (i) => i.campaignId,
    }),
    operation({
      name: "mailchimp.reports.list",
      description: "Read one page of aggregate campaign delivery/open/click reports.",
      input: z.strictObject(page),
      output: z.object({ reports: z.array(report), total_items: z.int().nonnegative() }),
      example: { count: 50 },
      path: (i) => `/reports?${pagedQuery(i, "reports", reportFields)}`,
    }),
    operation({
      name: "mailchimp.reports.get",
      description:
        "Read one campaign's aggregate report without member-level activity or message content.",
      input: z.strictObject({ campaignId: id }),
      output: report,
      example: { campaignId: "campaign-1" },
      path: (i) => `/reports/${i.campaignId}?fields=${reportFields}`,
      expectedId: (i) => i.campaignId,
    }),
  ],
};
