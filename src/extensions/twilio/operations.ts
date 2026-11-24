import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

export const twilioMessagingRegions = {
  us1: "https://api.twilio.com/2010-04-01",
  ie1: "https://api.dublin.ie1.twilio.com/2010-04-01",
} as const;
const account = z.string().regex(/^AC[0-9a-fA-F]{32}$/);
const messageId = z.string().regex(/^(SM|MM)[0-9a-fA-F]{32}$/);
const token = z
  .string()
  .min(1)
  .max(4096)
  .refine((v) => !/[\r\n\0]/.test(v));
const options = z.strictObject({
  region: z.enum(["us1", "ie1"]).default("us1"),
  accountSid: account,
});
const pageInput = {
  pageSize: z.number().int().min(1).max(1000).default(50),
  pageToken: token.optional(),
};
const message = z.object({
  sid: messageId,
  account_sid: account,
  status: z.string(),
  direction: z.string(),
  date_created: z.string().nullable(),
  date_sent: z.string().nullable(),
  date_updated: z.string().nullable(),
  num_segments: z.string().nullable().optional(),
  num_media: z.string().nullable().optional(),
  price: z.string().nullable().optional(),
  price_unit: z.string().nullable().optional(),
  error_code: z.number().int().nullable().optional(),
  messaging_service_sid: z.string().nullable().optional(),
});
const media = z.object({
  sid: z.string().regex(/^ME[0-9a-fA-F]{32}$/),
  parent_sid: messageId,
  account_sid: account,
  content_type: z.string(),
  date_created: z.string().nullable(),
  date_updated: z.string().nullable(),
});
const page = z.object({
  page: z.number().int().nonnegative(),
  page_size: z.number().int().positive(),
  start: z.number().int(),
  end: z.number().int(),
  next_page_uri: z.string().nullable(),
});
const failure = (message: string) =>
  new ServiceError(502, "twilio-invalid-response", message, { upstream: "may-have-been-sent" });
function nextPage(uri: string | null, host: string, path: string) {
  if (uri === null) return { nextPageToken: null, nextPage: null };
  let u: URL;
  try {
    u = new URL(uri, new URL(host).origin);
  } catch {
    throw failure("Twilio returned an invalid page reference");
  }
  const expected = new URL(`${host}${path}`);
  if (u.origin !== expected.origin || u.pathname !== expected.pathname || u.username || u.password)
    throw failure("Twilio returned a page reference outside the bound route");
  const next = u.searchParams.get("PageToken");
  if (!token.safeParse(next).success) throw failure("Twilio omitted a valid continuation token");
  const n = u.searchParams.get("Page");
  const number = n && /^\d+$/.test(n) ? Number(n) : null;
  return {
    nextPageToken: next,
    nextPage: number !== null && Number.isSafeInteger(number) ? number : null,
  };
}
const errors = [
  "twilio-http-error",
  "twilio-rate-limited",
  "twilio-invalid-response",
  "twilio-response-too-large",
];
export const twilioProvider: ProviderPackage = {
  id: "twilio",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "twilio.messaging.messages.list",
      contractMajor: 1,
      description:
        "Read one bounded sent-date page of messaging status, segment and price metadata without bodies, sender/recipient addresses or media URLs.",
      requirements: { authentication: ["static"], connection: true },
      options,
      input: z
        .strictObject({ ...pageInput, sentAfter: z.iso.date(), sentBefore: z.iso.date() })
        .refine(
          (v) =>
            v.sentAfter < v.sentBefore &&
            Date.parse(v.sentBefore) - Date.parse(v.sentAfter) <= 90 * 86400000,
          "Specify an ordered sent-date range of at most 90 days",
        ),
      output: z.object({
        httpStatus: z.number().int(),
        messages: z.array(message),
        page: z.number().int(),
        pageSize: z.number().int(),
        nextPageToken: token.nullable(),
        nextPage: z.number().int().nullable(),
      }),
      example: { sentAfter: "2026-01-01", sentBefore: "2026-01-08" },
      errors,
      async run({ upstream, input, options }) {
        const host = twilioMessagingRegions[options.region];
        const path = `/Accounts/${options.accountSid}/Messages.json`;
        const q = new URLSearchParams({
          "DateSent>": input.sentAfter,
          "DateSent<": input.sentBefore,
          PageSize: String(input.pageSize),
        });
        if (input.pageToken) q.set("PageToken", input.pageToken);
        const response = await upstream.request({
          method: "GET",
          host,
          path: `${path}?${q}`,
          headers: [["accept", "application/json"]],
        });
        const raw = await readProviderJson(response, "Twilio");
        const parsed = page
          .extend({ messages: z.array(message).max(input.pageSize) })
          .safeParse(raw);
        if (!parsed.success) throw failure("Twilio returned an unexpected message page");
        if (parsed.data.messages.some((m) => m.account_sid !== options.accountSid))
          throw failure("Twilio returned messages outside the bound account");
        const continuation = nextPage(parsed.data.next_page_uri, host, path);
        return {
          httpStatus: response.status,
          messages: parsed.data.messages,
          page: parsed.data.page,
          pageSize: parsed.data.page_size,
          ...continuation,
        };
      },
    }),
    defineOperation({
      name: "twilio.messaging.messages.get",
      contractMajor: 1,
      description:
        "Read one confirmed message SID as projected reporting metadata, preserving nullable price and delivery fields.",
      requirements: { authentication: ["static"], connection: true },
      options,
      input: z.strictObject({ messageSid: messageId }),
      output: z.object({ httpStatus: z.number().int(), message }),
      example: { messageSid: "SM00000000000000000000000000000000" },
      errors,
      async run({ upstream, input, options }) {
        const response = await upstream.request({
          method: "GET",
          host: twilioMessagingRegions[options.region],
          path: `/Accounts/${options.accountSid}/Messages/${input.messageSid}.json`,
          headers: [["accept", "application/json"]],
        });
        const raw = await readProviderJson(response, "Twilio");
        const parsed = message.safeParse(raw);
        if (
          !parsed.success ||
          parsed.data.account_sid !== options.accountSid ||
          parsed.data.sid !== input.messageSid
        )
          throw failure("Twilio returned unexpected message metadata");
        return { httpStatus: response.status, message: parsed.data };
      },
    }),
    defineOperation({
      name: "twilio.messaging.media.list",
      contractMajor: 1,
      description:
        "Read one page of US1 message-media metadata without retrieving media content or following URLs; IE1 media availability is not implied.",
      requirements: { authentication: ["static"], connection: true },
      options,
      input: z.strictObject({ ...pageInput, messageSid: messageId }),
      output: z.object({
        httpStatus: z.number().int(),
        media: z.array(media),
        page: z.number().int(),
        pageSize: z.number().int(),
        nextPageToken: token.nullable(),
        nextPage: z.number().int().nullable(),
      }),
      example: { messageSid: "SM00000000000000000000000000000000" },
      errors,
      async run({ upstream, input, options }) {
        if (options.region !== "us1")
          throw new ServiceError(
            400,
            "twilio-region-unsupported",
            "Named media reporting is bound to US1",
          );
        const host = twilioMessagingRegions[options.region];
        const path = `/Accounts/${options.accountSid}/Messages/${input.messageSid}/Media.json`;
        const q = new URLSearchParams({ PageSize: String(input.pageSize) });
        if (input.pageToken) q.set("PageToken", input.pageToken);
        const response = await upstream.request({
          method: "GET",
          host,
          path: `${path}?${q}`,
          headers: [["accept", "application/json"]],
        });
        const raw = await readProviderJson(response, "Twilio");
        const parsed = page
          .extend({ media_list: z.array(media).max(input.pageSize) })
          .safeParse(raw);
        if (
          !parsed.success ||
          parsed.data.media_list.some(
            (v) => v.account_sid !== options.accountSid || v.parent_sid !== input.messageSid,
          )
        )
          throw failure("Twilio returned unexpected media metadata");
        return {
          httpStatus: response.status,
          media: parsed.data.media_list,
          page: parsed.data.page,
          pageSize: parsed.data.page_size,
          ...nextPage(parsed.data.next_page_uri, host, path),
        };
      },
    }),
  ],
};
