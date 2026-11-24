import { z } from "zod";
import { googleOperation, queryString } from "./rest.ts";

const host = "https://www.googleapis.com/calendar/v3";
const calendarId = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[\p{L}\p{N}_@.+#-]+$/u)
  .refine((id) => id !== "." && id !== "..");
const eventId = z.string().regex(/^[a-zA-Z0-9_-]{1,1024}$/);
const token = z.string().min(1).max(8192);
const instant = z.iso.datetime({ offset: true });
const zone = z.string().min(1).max(128);
const paging = { pageToken: token.optional(), maxResults: z.int().min(1).max(250).default(100) };
const timeRange = { timeMin: instant, timeMax: instant };
function ascending(input: { timeMin: string; timeMax: string }) {
  return Date.parse(input.timeMin) < Date.parse(input.timeMax);
}
const calendar = z.object({
  id: z.string(),
  summary: z.string().optional(),
  timeZone: z.string().optional(),
  description: z.string().optional(),
  location: z.string().optional(),
  etag: z.string().optional(),
});
const entry = calendar.extend({
  primary: z.boolean().optional(),
  accessRole: z.string().optional(),
  deleted: z.boolean().optional(),
  selected: z.boolean().optional(),
  hidden: z.boolean().optional(),
  summaryOverride: z.string().optional(),
});
const when = z.object({
  date: z.string().optional(),
  dateTime: z.string().optional(),
  timeZone: z.string().optional(),
});
const event = z.object({
  id: z.string(),
  status: z.string().optional(),
  etag: z.string().optional(),
  summary: z.string().optional(),
  start: when.optional(),
  end: when.optional(),
  endTimeUnspecified: z.boolean().optional(),
  recurringEventId: z.string().optional(),
  originalStartTime: when.optional(),
  recurrence: z.array(z.string()).optional(),
  updated: z.string().optional(),
  created: z.string().optional(),
  iCalUID: z.string().optional(),
  sequence: z.int().optional(),
  visibility: z.string().optional(),
  transparency: z.string().optional(),
  eventType: z.string().optional(),
  location: z.string().optional(),
});
const eventFields = Object.keys(event.shape).join(",");
const page = z.object({
  kind: z.literal("calendar#events"),
  summary: z.string().optional(),
  timeZone: z.string().optional(),
  updated: z.string().optional(),
  accessRole: z.string().optional(),
  items: z.array(event).optional(),
  nextPageToken: token.optional(),
  nextSyncToken: token.optional(),
});
const listFields =
  "kind,summary,timeZone,updated,accessRole,items(" + eventFields + "),nextPageToken,nextSyncToken";
const calendarPath = (id: string) => "/calendars/" + encodeURIComponent(id);
const example = { calendarId: "primary" };
const dates = { timeMin: "2026-03-01T00:00:00Z", timeMax: "2026-03-08T00:00:00Z" };
const itemErrors = z
  .array(z.object({ reason: z.string(), domain: z.string().optional() }))
  .optional();
export const calendarOperations = [
  googleOperation(
    host,
    "calendar.calendars.list",
    "List subscribed calendars and the caller's access role.",
    z.strictObject({ ...paging, showHidden: z.boolean().optional() }),
    z.object({
      kind: z.literal("calendar#calendarList"),
      items: z.array(entry).optional(),
      nextPageToken: token.optional(),
    }),
    {},
    (o) => ({
      path:
        "/users/me/calendarList" +
        queryString({
          ...o,
          fields: "kind,nextPageToken,items(" + Object.keys(entry.shape).join(",") + ")",
        }),
    }),
  ),
  googleOperation(
    host,
    "calendar.calendars.get",
    "Read one calendar's descriptive metadata and time zone.",
    z.strictObject({ calendarId }),
    calendar,
    example,
    ({ calendarId }) => ({
      path:
        calendarPath(calendarId) + queryString({ fields: Object.keys(calendar.shape).join(",") }),
    }),
  ),
  googleOperation(
    host,
    "calendar.events.get",
    "Read timing, recurrence and status for a calendar event.",
    z.strictObject({ calendarId, eventId, timeZone: zone.optional() }),
    event,
    { ...example, eventId: "exampleevent" },
    ({ calendarId, eventId, timeZone }) => ({
      path:
        calendarPath(calendarId) +
        "/events/" +
        eventId +
        queryString({ timeZone, fields: eventFields }),
    }),
  ),
  googleOperation(
    host,
    "calendar.events.list",
    "List time-ordered event instances overlapping an explicit time interval.",
    z
      .strictObject({
        calendarId,
        ...timeRange,
        ...paging,
        q: z.string().min(1).max(4096).optional(),
        timeZone: zone.optional(),
      })
      .refine(ascending, "timeMax must follow timeMin"),
    page,
    { ...example, ...dates },
    ({ calendarId, ...o }) => ({
      path:
        calendarPath(calendarId) +
        "/events" +
        queryString({ ...o, singleEvents: true, orderBy: "startTime", fields: listFields }),
    }),
  ),
  googleOperation(
    host,
    "calendar.events.sync",
    "Read a full or incremental event page, including cancellations and the next sync checkpoint.",
    z.strictObject({ calendarId, ...paging, syncToken: token.optional() }),
    page.refine(
      (p) => Boolean(p.nextPageToken) !== Boolean(p.nextSyncToken),
      "A continuation or final checkpoint is required",
    ),
    example,
    ({ calendarId, ...o }) => ({
      path:
        calendarPath(calendarId) +
        "/events" +
        queryString({ ...o, singleEvents: false, showDeleted: true, fields: listFields }),
    }),
  ),
  googleOperation(
    host,
    "calendar.freebusy.query",
    "Check busy intervals and per-calendar or group failures in one time window.",
    z
      .strictObject({
        ...timeRange,
        calendarIds: z.array(calendarId).min(1).max(50),
        timeZone: zone.optional(),
      })
      .refine(ascending, "timeMax must follow timeMin"),
    z.object({
      kind: z.literal("calendar#freeBusy"),
      timeMin: z.string(),
      timeMax: z.string(),
      calendars: z
        .record(
          z.string(),
          z.object({
            errors: itemErrors,
            busy: z.array(z.object({ start: z.string(), end: z.string() })).optional(),
          }),
        )
        .optional(),
      groups: z
        .record(
          z.string(),
          z.object({ errors: itemErrors, calendars: z.array(z.string()).optional() }),
        )
        .optional(),
    }),
    { ...dates, calendarIds: ["primary"] },
    ({ calendarIds, ...o }) => ({
      method: "POST",
      path: "/freeBusy",
      body: { ...o, calendarExpansionMax: 50, items: calendarIds.map((id) => ({ id })) },
    }),
  ),
];
