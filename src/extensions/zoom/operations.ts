import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const meetingId = z.string().regex(/^\d{9,11}$/);
const meetingUuid = z
  .string()
  .regex(/^[A-Za-z0-9+/=_-]{1,256}$/)
  .refine(
    (v) => !meetingId.safeParse(v).success,
    "Use an occurrence UUID from past.instances instead of a reusable meeting number",
  );
const paging = {
  page_size: z.number().int().min(1).max(300).default(30),
  next_page_token: z.string().min(1).max(4096).optional(),
};
const dates = { from: z.iso.date(), to: z.iso.date() };
const window = z
  .strictObject({ ...dates, ...paging })
  .refine(
    (v) =>
      v.from.slice(0, 7) === v.to.slice(0, 7) &&
      v.from <= v.to &&
      Date.parse(v.to) - Date.parse(v.from) <= 30 * 86400000,
    "Use an ordered window of at most 31 inclusive days",
  );
const meeting = z.object({
  id: z.union([z.number().int(), z.string()]),
  uuid: z.string(),
  topic: z.string().optional(),
  start_time: z.string().optional(),
  duration: z.number().optional(),
  participants_count: z.number().int().optional(),
  total_minutes: z.number().optional(),
});
const recording = meeting.extend({
  recording_count: z.number().int().optional(),
  total_size: z.number().optional(),
  recording_files: z
    .array(
      z.object({
        id: z.string(),
        recording_start: z.string().optional(),
        recording_end: z.string().optional(),
        file_type: z.string().optional(),
        file_extension: z.string().optional(),
        file_size: z.number().optional(),
        status: z.string().optional(),
        recording_type: z.string().optional(),
      }),
    )
    .max(1000)
    .optional(),
});
const participant = z.object({
  id: z.string().optional(),
  user_id: z.string().optional(),
  join_time: z.string().optional(),
  leave_time: z.string().optional(),
  duration: z.number().optional(),
});
function operation<I extends z.ZodType>(
  name: string,
  input: I,
  options: z.ZodType,
  key: string,
  row: z.ZodType,
  path: (v: z.output<I>, o: Record<string, unknown>) => string,
  example: z.JSONType,
) {
  const result = z.object({
    [key]: z.array(row).max(name === "past.instances" ? 1000 : 300),
    next_page_token: z.string().max(4096).optional(),
    total_records: z.number().int().nonnegative().optional(),
    page_size: z.number().int().optional(),
    from: z.string().optional(),
    to: z.string().optional(),
  });
  return defineOperation({
    name: `zoom.${name}`,
    contractMajor: 1,
    description:
      "Read one bounded Zoom reporting response with metadata projections and no recording download secrets.",
    requirements: {
      apiHosts: ["https://api.zoom.us/v2"],
      authentication: ["authorization_code"],
      credentialPlacements: ["bearer"],
      connection: true,
    },
    input,
    options,
    output: z.object({ httpStatus: z.number().int(), result }),
    example,
    async run({ input, options, upstream }) {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(input as Record<string, unknown>))
        if (v !== undefined && k !== "meetingId" && k !== "meetingUuid") q.set(k, String(v));
      const response = await upstream.request({
        host: "https://api.zoom.us/v2",
        path: `${path(input, options as Record<string, unknown>)}${q.size ? `?${q}` : ""}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const parsed = result.safeParse(await readProviderJson(response, "Zoom"));
      const pageSize = (input as { page_size?: number }).page_size;
      if (
        !parsed.success ||
        (pageSize !== undefined && (parsed.data[key] as unknown[]).length > pageSize)
      )
        throw new ServiceError(
          502,
          "zoom-invalid-response",
          "Zoom returned an unexpected bounded report",
          { upstream: "may-have-been-sent" },
        );
      return { httpStatus: response.status, result: parsed.data };
    },
  });
}
export const zoomProvider: ProviderPackage = {
  id: "zoom",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    operation(
      "past.instances",
      z.strictObject({ meetingId }),
      z.strictObject({}),
      "meetings",
      z.object({ uuid: z.string(), start_time: z.string(), occurrence_id: z.string().optional() }),
      (v) => `/past_meetings/${v.meetingId}/instances`,
      { meetingId: "12345678901" },
    ),
    operation(
      "past.participants",
      z.strictObject({ meetingUuid, ...paging }),
      z.strictObject({}),
      "participants",
      participant,
      (v) =>
        `/past_meetings/${encodeURIComponent(v.meetingUuid.includes("/") ? encodeURIComponent(v.meetingUuid) : v.meetingUuid)}/participants`,
      { meetingUuid: "exampleUUID==" },
    ),
    operation(
      "recordings.list",
      window,
      z.strictObject({ userId: identifier.default("me") }),
      "meetings",
      recording,
      (_v, o) => `/users/${encodeURIComponent(String(o.userId))}/recordings`,
      { from: "2026-01-01", to: "2026-01-15" },
    ),
    operation(
      "reports.meetings",
      window,
      z.strictObject({ userId: identifier }),
      "meetings",
      meeting,
      (_v, o) => `/report/users/${encodeURIComponent(String(o.userId))}/meetings`,
      { from: "2026-01-01", to: "2026-01-15" },
    ),
  ],
};
