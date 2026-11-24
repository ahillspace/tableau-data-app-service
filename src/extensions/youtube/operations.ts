import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";
export const youtubeDataHost = "https://youtube.googleapis.com/youtube/v3";
export const youtubeAnalyticsHost = "https://youtubeanalytics.googleapis.com/v2";
const channelId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const options = z.strictObject({
  channelIds: z.array(channelId).max(100).default([]),
  contentOwnerId: z
    .string()
    .regex(/^[A-Za-z0-9_+-]{1,128}$/)
    .optional(),
});
const paging = {
  maxResults: z.number().int().min(1).max(50).default(50),
  pageToken: z.string().min(1).max(8192).optional(),
};
const integer = z.string().regex(/^\d+$/);
const channels = z.object({
  items: z
    .array(
      z.object({
        id: channelId,
        snippet: z
          .object({ title: z.string().optional(), publishedAt: z.string().optional() })
          .optional(),
        statistics: z
          .object({
            viewCount: integer.optional(),
            subscriberCount: integer.optional(),
            hiddenSubscriberCount: z.boolean().optional(),
            videoCount: integer.optional(),
          })
          .optional(),
        contentDetails: z
          .object({ relatedPlaylists: z.object({ uploads: z.string().optional() }).optional() })
          .optional(),
      }),
    )
    .max(50)
    .default([]),
  nextPageToken: z.string().optional(),
  prevPageToken: z.string().optional(),
  pageInfo: z
    .object({
      totalResults: z.number().int().optional(),
      resultsPerPage: z.number().int().optional(),
    })
    .optional(),
});
const metrics = [
  "views",
  "estimatedMinutesWatched",
  "averageViewDuration",
  "likes",
  "comments",
  "shares",
  "subscribersGained",
  "subscribersLost",
] as const;
const reportInput = z
  .strictObject({
    channelId,
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    startIndex: z.number().int().min(1).max(1000000).default(1),
    maxResults: z.number().int().min(1).max(1000).default(366),
  })
  .refine(
    (v) =>
      v.startDate <= v.endDate && Date.parse(v.endDate) - Date.parse(v.startDate) <= 365 * 86400000,
    "Use at most 366 ordered inclusive days",
  );
const table = z.object({
  kind: z.literal("youtubeAnalytics#resultTable"),
  columnHeaders: z
    .array(
      z.object({
        name: z.string(),
        columnType: z.enum(["DIMENSION", "METRIC"]),
        dataType: z.enum(["STRING", "INTEGER", "FLOAT"]),
      }),
    )
    .length(9),
  rows: z
    .array(z.array(z.union([z.string(), z.number()])).length(9))
    .max(1000)
    .default([]),
});
function fail(code: string, message: string): never {
  throw new ServiceError(400, `youtube-${code}`, message);
}
function data<I extends z.ZodType>(
  name: string,
  input: I,
  build: (v: z.output<I>, o: z.output<typeof options>) => Record<string, string>,
  example: z.JSONType,
) {
  return defineOperation({
    name: `youtube.${name}`,
    contractMajor: 1,
    description:
      "Read a projected YouTube channel metadata page without descriptions, contact information or audit details.",
    requirements: {
      apiHosts: [youtubeDataHost],
      authentication: ["authorization_code"],
      connection: true,
    },
    input,
    options,
    output: z.object({ httpStatus: z.number().int(), result: channels }),
    example,
    async run({ input, options, upstream }) {
      const params = new URLSearchParams({
        part: "snippet,statistics,contentDetails",
        fields:
          "items(id,snippet(title,publishedAt),statistics,contentDetails(relatedPlaylists(uploads))),nextPageToken,prevPageToken,pageInfo",
        ...build(input, options),
      });
      const response = await upstream.request({
        host: youtubeDataHost,
        path: `/channels?${params}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const raw = await readProviderJson(response, "YouTube");
      const parsed = channels.safeParse(raw);
      if (!parsed.success || (raw && typeof raw === "object" && "error" in raw))
        throw new ServiceError(
          502,
          "youtube-invalid-response",
          "YouTube returned an unexpected channel response",
          { upstream: "may-have-been-sent" },
        );
      return { httpStatus: response.status, result: parsed.data };
    },
  });
}
function analytics(owner: boolean) {
  return defineOperation({
    name: `youtube.analytics.${owner ? "owner" : "channel"}-daily`,
    contractMajor: 1,
    description:
      "Read one bounded daily activity report for an allowlisted channel; no financial, demographic or individual-user data.",
    requirements: {
      apiHosts: [youtubeAnalyticsHost],
      authentication: ["authorization_code"],
      connection: true,
    },
    options,
    input: reportInput,
    output: z.object({
      httpStatus: z.number().int(),
      result: table,
      nextStartIndex: z.number().int().nullable(),
    }),
    example: { channelId: "UCexample", startDate: "2026-01-01", endDate: "2026-01-31" },
    async run({ input, options, upstream }) {
      if (!options.channelIds.includes(input.channelId))
        fail("channel-not-allowed", "Bind this channel ID before reporting");
      if (owner && !options.contentOwnerId)
        fail("owner-required", "Bind the CMS content owner before owner reporting");
      const params = new URLSearchParams({
        ids: owner ? `contentOwner==${options.contentOwnerId}` : `channel==${input.channelId}`,
        startDate: input.startDate,
        endDate: input.endDate,
        dimensions: "day",
        metrics: metrics.join(","),
        sort: "day",
        startIndex: String(input.startIndex),
        maxResults: String(input.maxResults),
        ...(owner ? { filters: `channel==${input.channelId}` } : {}),
      });
      const response = await upstream.request({
        host: youtubeAnalyticsHost,
        path: `/reports?${params}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const raw = await readProviderJson(response, "YouTube");
      const parsed = table.safeParse(raw);
      if (
        !parsed.success ||
        (raw && typeof raw === "object" && ("error" in raw || "errors" in raw))
      )
        throw new ServiceError(
          502,
          "youtube-invalid-report",
          "YouTube returned an error or unexpected report",
          { upstream: "may-have-been-sent" },
        );
      const expected = ["day", ...metrics];
      if (
        parsed.data.columnHeaders.some(
          (h, i) => h.name !== expected[i] || h.columnType !== (i === 0 ? "DIMENSION" : "METRIC"),
        ) ||
        parsed.data.rows.length > input.maxResults ||
        parsed.data.rows.some(
          (r) =>
            !z.iso.date().safeParse(r[0]).success || r.slice(1).some((v) => typeof v !== "number"),
        )
      )
        throw new ServiceError(
          502,
          "youtube-invalid-report",
          "YouTube report columns or rows differ from the requested contract",
          { upstream: "may-have-been-sent" },
        );
      return {
        httpStatus: response.status,
        result: parsed.data,
        nextStartIndex:
          parsed.data.rows.length === input.maxResults
            ? input.startIndex + parsed.data.rows.length
            : null,
      };
    },
  });
}
export const youtubeProvider: ProviderPackage = {
  id: "youtube",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    data(
      "channels.mine",
      z.strictObject(paging),
      (v) => ({
        mine: "true",
        maxResults: String(v.maxResults),
        ...(v.pageToken ? { pageToken: v.pageToken } : {}),
      }),
      {},
    ),
    data(
      "channels.get",
      z.strictObject({ channelId }),
      (v, o) => {
        if (!o.channelIds.includes(v.channelId))
          fail("channel-not-allowed", "Bind this channel ID before reading");
        return { id: v.channelId };
      },
      { channelId: "UCexample" },
    ),
    data(
      "channels.managed",
      z.strictObject(paging),
      (v, o) => {
        if (!o.contentOwnerId)
          fail("owner-required", "Bind the CMS content owner before discovery");
        return {
          managedByMe: "true",
          onBehalfOfContentOwner: o.contentOwnerId,
          maxResults: String(v.maxResults),
          ...(v.pageToken ? { pageToken: v.pageToken } : {}),
        };
      },
      {},
    ),
    analytics(false),
    analytics(true),
  ],
};
