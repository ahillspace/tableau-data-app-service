import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";

const id = z.string().regex(/^[A-Za-z0-9_=-]{1,512}$/);
const page = {
  max: z.number().int().min(1).max(100).default(25),
  nextPage: z.string().url().max(8192).optional(),
};
const room = z.object({
  id: z.string(),
  title: z.string(),
  type: z.string(),
  isLocked: z.boolean().optional(),
  teamId: z.string().optional(),
  lastActivity: z.string().optional(),
  created: z.string().optional(),
  isAnnouncementOnly: z.boolean().optional(),
  isReadOnly: z.boolean().optional(),
  isPublic: z.boolean().optional(),
});
const meeting = z.object({
  id: z.string(),
  meetingSeriesId: z.string().optional(),
  scheduledMeetingId: z.string().optional(),
  title: z.string().optional(),
  meetingType: z.string().optional(),
  state: z.string().optional(),
  timezone: z.string().optional(),
  start: z.string().optional(),
  end: z.string().optional(),
  hasRecording: z.boolean().optional(),
  hasTranscription: z.boolean().optional(),
});
const participant = z.object({
  id: z.string(),
  meetingId: z.string().optional(),
  host: z.boolean().optional(),
  coHost: z.boolean().optional(),
  state: z.string().optional(),
  joinedTime: z.string().nullable().optional(),
  leftTime: z.string().nullable().optional(),
  meetingStartTime: z.string().optional(),
});
function continuation(value: string, baseline: URL): URL {
  const u = new URL(value);
  if (
    u.origin !== baseline.origin ||
    u.pathname !== baseline.pathname ||
    u.username ||
    u.password ||
    u.hash
  )
    throw new ServiceError(
      400,
      "webex-invalid-continuation",
      "Webex continuation must retain the approved endpoint",
    );
  for (const key of new Set([...u.searchParams.keys(), ...baseline.searchParams.keys()])) {
    if (
      u.searchParams.getAll(key).length > 1 ||
      (!["before", "after"].includes(key) &&
        u.searchParams.get(key) !== baseline.searchParams.get(key))
    )
      throw new ServiceError(
        400,
        "webex-invalid-continuation",
        "Webex continuation changed a report filter",
      );
  }
  if (!u.searchParams.has("before") && !u.searchParams.has("after"))
    throw new ServiceError(
      400,
      "webex-invalid-continuation",
      "Webex continuation omitted a pagination cursor",
    );
  return u;
}
function invalidLink() {
  return new ServiceError(
    502,
    "webex-invalid-continuation",
    "Webex returned an unsafe continuation",
    { upstream: "may-have-been-sent" },
  );
}
function nextLinks(headers: [string, string][]): string[] {
  const links: string[] = [];
  for (const [key, value] of headers) {
    if (key.toLowerCase() !== "link") continue;
    let rest = value.trim();
    while (rest) {
      const target = /^<([^<>\r\n]*)>[ \t]*/.exec(rest);
      if (!target) throw invalidLink();
      rest = rest.slice(target[0].length);
      let relation: string | undefined;
      let anchored = false;
      while (rest && rest[0] !== ",") {
        const parameter =
          /^;[ \t]*([-!#$%&'*+.^_`|~0-9A-Za-z]+)(?:[ \t]*=[ \t]*("(?:[^"\\\r\n]|\\[^\r\n])*"|[^;\s,"\\]+))?[ \t]*/.exec(
            rest,
          );
        if (!parameter) throw invalidLink();
        rest = rest.slice(parameter[0].length);
        const name = parameter[1]!.toLowerCase();
        // RFC 5988 uses the first rel parameter and permits quoted relation lists.
        if (name === "rel" && relation === undefined) {
          const raw = parameter[2];
          if (!raw) throw invalidLink();
          relation = raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(.)/g, "$1") : raw;
          if (!relation) throw invalidLink();
        }
        if (name === "anchor") anchored = true;
      }
      if (relation?.toLowerCase().split(/ +/).includes("next")) {
        // An anchor changes the link context and is outside this report contract.
        if (anchored) throw invalidLink();
        links.push(target[1]!);
      }
      rest = rest.slice(1).trimStart();
    }
  }
  return links;
}
function operation(name: "rooms.list" | "meetings.list" | "participants.list") {
  const rooms = name === "rooms.list",
    attendance = name === "participants.list";
  const input = rooms
    ? z.strictObject({ ...page, type: z.enum(["direct", "group"]).optional() })
    : attendance
      ? z.strictObject(page)
      : z
          .strictObject({
            ...page,
            from: z.iso.datetime({ offset: true }),
            to: z.iso.datetime({ offset: true }),
            meetingType: z
              .enum(["meetingSeries", "scheduledMeeting", "meeting"])
              .default("meeting"),
            state: z
              .enum([
                "active",
                "scheduled",
                "ready",
                "lobby",
                "inProgress",
                "ended",
                "missed",
                "expired",
              ])
              .optional(),
          })
          .refine(
            (v) =>
              Date.parse(v.from) <= Date.parse(v.to) &&
              Date.parse(v.to) - Date.parse(v.from) <= 31 * 86400000,
            "Use an ordered window of at most 31 days",
          );
  const options = rooms
    ? z.strictObject({ teamId: id.optional() })
    : attendance
      ? z.strictObject({ meetingId: id })
      : z.strictObject({});
  const result = z.object({
    items: z.array(rooms ? room : attendance ? participant : meeting).max(100),
  });
  return defineOperation({
    name: `webex.${name}`,
    contractMajor: 1,
    description:
      "Read one approved bounded Webex metadata page without meeting passwords, host keys, participant identities or content.",
    requirements: {
      apiHosts: ["https://webexapis.com/v1"],
      authentication: ["authorization_code"],
      credentialPlacements: ["bearer"],
      connection: true,
    },
    input,
    options,
    output: z.object({ httpStatus: z.number().int(), result, nextPage: z.string().nullable() }),
    example:
      rooms || attendance ? {} : { from: "2026-01-01T00:00:00Z", to: "2026-01-15T00:00:00Z" },
    async run({ input, options, upstream }) {
      const v = input as Record<string, unknown>,
        o = options as Record<string, unknown>;
      const endpoint = rooms ? "rooms" : attendance ? "meetingParticipants" : "meetings";
      const baseline = new URL(`https://webexapis.com/v1/${endpoint}`);
      for (const [k, value] of Object.entries({ ...v, ...o }))
        if (value !== undefined && k !== "nextPage") baseline.searchParams.set(k, String(value));
      const url = v.nextPage ? continuation(String(v.nextPage), baseline) : baseline;
      const response = await upstream.request({
        host: "https://webexapis.com/v1",
        path: `/${endpoint}${url.search}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      });
      const parsed = result.safeParse(await readProviderJson(response, "Webex"));
      if (!parsed.success || parsed.data.items.length > Number(v.max))
        throw new ServiceError(
          502,
          "webex-invalid-response",
          "Webex returned an unexpected bounded metadata page",
          { upstream: "may-have-been-sent" },
        );
      const links = nextLinks(response.headers);
      let nextPage: string | null = null;
      if (links.length === 1) {
        try {
          const next = continuation(links[0]!, baseline);
          if (next.href === url.href) throw new Error("Nonadvancing continuation");
          nextPage = next.href;
        } catch {
          throw invalidLink();
        }
      }
      if (links.length > 1)
        throw new ServiceError(
          502,
          "webex-invalid-continuation",
          "Webex returned ambiguous continuation",
          { upstream: "may-have-been-sent" },
        );
      return { httpStatus: response.status, result: parsed.data, nextPage };
    },
  });
}
export const webexProvider: ProviderPackage = {
  id: "webex",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [operation("rooms.list"), operation("meetings.list"), operation("participants.list")],
};
