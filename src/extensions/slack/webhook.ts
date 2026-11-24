import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderText } from "../http-json.ts";
import { defineOperation } from "../provider.ts";

const host = "https://hooks.slack.com/services";
export const slackIncomingWebhook = defineOperation({
  name: "slack.webhooks.post",
  description:
    "Post a text or Block Kit message to the webhook's installed Slack channel and report the acknowledgment.",
  contractMajor: 1,
  requirements: {
    apiHosts: [host],
    authentication: ["static"],
    credentialPlacements: ["webhook-url"],
    connection: true,
  },
  input: z.strictObject({
    text: z.string().min(1).max(40000),
    blocks: z
      .array(z.object({ type: z.string().min(1) }).catchall(z.json()))
      .max(50)
      .optional(),
    thread_ts: z
      .string()
      .regex(/^\d+\.\d+$/)
      .optional(),
    unfurl_links: z.boolean().optional(),
    unfurl_media: z.boolean().optional(),
  }),
  options: z.strictObject({}),
  example: { text: "The daily report is available." },
  output: z.object({ accepted: z.literal(true) }),
  errors: [
    "slack-http-error",
    "slack-rate-limited",
    "slack-response-too-large",
    "slack-invalid-response",
  ],
  async run({ input, upstream }) {
    const response = await upstream.request({
      method: "POST",
      host,
      path: "/",
      headers: [
        ["content-type", "application/json"],
        ["accept", "text/plain"],
      ],
      body: JSON.stringify(input),
    });
    const text = await readProviderText(response, "Slack");
    if (response.status !== 200 || text.trim() !== "ok")
      throw new ServiceError(
        502,
        "slack-invalid-response",
        "Slack returned an unexpected webhook acknowledgment",
        { upstream: "may-have-been-sent" },
      );
    return { accepted: true as const };
  },
});
