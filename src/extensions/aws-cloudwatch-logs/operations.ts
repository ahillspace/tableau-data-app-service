import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson, readProviderJsonBody } from "../http-json.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const apiHost = (region: string) => `https://logs.${region}.amazonaws.com`;

const region = z.enum([
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "eu-west-1",
  "eu-central-1",
]);
const stream = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^:*\r\n\0]+$/);
const field = z
  .string()
  .min(1)
  .max(255)
  .refine((v) => !/[\r\n\0]/.test(v));
const options = z.strictObject({
  region,
  logGroupName: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[.\-_/#A-Za-z0-9]+$/),
  logStreamNames: z
    .array(stream)
    .min(1)
    .max(100)
    .refine((v) => new Set(v).size === v.length, "Stream names must be unique"),
  fields: z
    .array(field)
    .min(1)
    .max(100)
    .refine((v) => new Set(v).size === v.length, "Fields must be unique"),
  filterPattern: z.string().max(1024).optional(),
});
const timestamp = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const token = z.string().min(1).max(11584);
const window = {
  startTime: timestamp,
  endTime: timestamp,
  limit: z.number().int().min(1).max(10000).default(100),
  nextToken: token.optional(),
};
const ordered = (v: { startTime: number; endTime: number }) =>
  v.startTime < v.endTime && v.endTime - v.startTime <= 86400000;
const event = z.object({
  timestamp,
  ingestionTime: timestamp.optional(),
  eventId: z.string().optional(),
  logStreamName: z.string().optional(),
  message: z.string(),
});
const projectedEvent = z.object({
  timestamp,
  ingestionTime: timestamp.optional(),
  eventId: z.string().optional(),
  logStreamName: z.string(),
  fields: z.record(z.string(), z.json()),
  projectionStatus: z.enum(["projected", "invalid-json", "not-object"]),
  missingFields: z.array(z.string()),
});
const output = z.object({
  events: z.array(projectedEvent),
  nextToken: token.nullable(),
  partial: z.boolean(),
});
function invalid() {
  return new ServiceError(
    502,
    "aws-cloudwatch-logs-invalid-response",
    "CloudWatch Logs returned an unexpected response",
    { upstream: "may-have-been-sent" },
  );
}
async function request(context: ProviderContext, region: string, action: string, body: unknown) {
  const response = await context.upstream.request({
    host: apiHost(region),
    path: "/",
    method: "POST",
    headers: [
      ["content-type", "application/x-amz-json-1.1"],
      ["x-amz-target", `Logs_20140328.${action}`],
    ],
    body: JSON.stringify(body),
  });
  if (response.status === 429) return readProviderJson(response, "AWS-CloudWatch-Logs");
  if (response.status < 200 || response.status >= 300) {
    const parsed = z
      .object({ __type: z.string().optional() })
      .safeParse(await readProviderJsonBody(response, "AWS-CloudWatch-Logs"));
    const type = parsed.success ? parsed.data.__type?.split("#").at(-1) : undefined;
    const throttled = type === "ThrottlingException" || type === "LimitExceededException";
    throw new ServiceError(
      throttled ? 429 : 502,
      throttled ? "aws-cloudwatch-logs-rate-limited" : "aws-cloudwatch-logs-http-error",
      throttled
        ? "CloudWatch Logs throttled the read; it was not retried"
        : "CloudWatch Logs rejected the reporting read",
      { upstream: "may-have-been-sent", upstreamStatus: response.status },
    );
  }
  return readProviderJson(response, "AWS-CloudWatch-Logs");
}
function project(e: z.output<typeof event>, o: z.output<typeof options>, singleStream?: string) {
  const logStreamName = singleStream ?? e.logStreamName;
  if (!logStreamName || !o.logStreamNames.includes(logStreamName)) throw invalid();
  const { message, ...metadata } = e;
  let json: unknown;
  let projectionStatus: "projected" | "invalid-json" | "not-object" = "projected";
  try {
    json = JSON.parse(message);
  } catch {
    projectionStatus = "invalid-json";
  }
  if (
    projectionStatus === "projected" &&
    (!json || typeof json !== "object" || Array.isArray(json))
  )
    projectionStatus = "not-object";
  const object = projectionStatus === "projected" ? (json as Record<string, z.JSONType>) : {};
  let fields = Object.fromEntries(
    o.fields.filter((k) => Object.hasOwn(object, k)).map((k) => [k, object[k]!]),
  );
  const pending: { value: unknown; depth: number }[] = [{ value: fields, depth: 0 }];
  while (pending.length) {
    const entry = pending.pop()!;
    if (
      entry.depth > 32 ||
      (typeof entry.value === "number" &&
        (!Number.isFinite(entry.value) ||
          (Number.isInteger(entry.value) && !Number.isSafeInteger(entry.value))))
    ) {
      fields = {};
      projectionStatus = "invalid-json";
      break;
    }
    if (entry.value && typeof entry.value === "object")
      for (const child of Object.values(entry.value))
        pending.push({ value: child, depth: entry.depth + 1 });
  }
  return {
    ...metadata,
    logStreamName,
    fields,
    projectionStatus,
    missingFields: o.fields.filter((k) => !Object.hasOwn(fields, k)),
  };
}
const requirements = {
  awsJsonService: "logs" as const,
  authentication: ["static"] as const,
  credentialPlacements: ["aws-sigv4"] as const,
  connection: true,
};
const errors = [
  "aws-cloudwatch-logs-http-error",
  "aws-cloudwatch-logs-rate-limited",
  "aws-cloudwatch-logs-invalid-response",
  "aws-cloudwatch-logs-response-too-large",
];
const example = { startTime: 1793491200000, endTime: 1793577600000 };
export const cloudWatchLogsProvider: ProviderPackage = {
  id: "aws-cloudwatch-logs",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "aws-cloudwatch-logs.events.filter",
      contractMajor: 1,
      description:
        "Read selected JSON fields from explicitly configured same-account log group/streams in a bounded window",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: z
        .strictObject(window)
        .refine(ordered, "Require an ordered window no greater than 24 hours"),
      output,
      example,
      errors,
      async run(c) {
        const parsed = z.object({ events: z.array(event), nextToken: token.optional() }).safeParse(
          await request(c, c.options.region, "FilterLogEvents", {
            logGroupName: c.options.logGroupName,
            logStreamNames: c.options.logStreamNames,
            startTime: c.input.startTime,
            endTime: c.input.endTime,
            limit: c.input.limit,
            unmask: false,
            startFromHead: true,
            ...(c.options.filterPattern !== undefined
              ? { filterPattern: c.options.filterPattern }
              : {}),
            ...(c.input.nextToken ? { nextToken: c.input.nextToken } : {}),
          }),
        );
        if (
          !parsed.success ||
          (parsed.data.nextToken !== undefined && parsed.data.nextToken === c.input.nextToken)
        )
          throw invalid();
        const events = parsed.data.events.map((e) => project(e, c.options));
        return {
          events,
          nextToken: parsed.data.nextToken ?? null,
          partial: events.some((e) => e.projectionStatus !== "projected"),
        };
      },
    }),
    defineOperation({
      name: "aws-cloudwatch-logs.events.get",
      contractMajor: 1,
      description:
        "Read selected JSON fields from one approved log stream; forward pagination stops on the documented repeated token",
      requirements,
      requiredApiHosts: (options) => [apiHost(options.region)],
      options,
      input: z
        .strictObject({ ...window, logStreamName: stream })
        .refine(ordered, "Require an ordered window no greater than 24 hours"),
      output,
      example: { ...example, logStreamName: "reporting" },
      errors,
      async run(c) {
        if (!c.options.logStreamNames.includes(c.input.logStreamName))
          throw new ServiceError(
            400,
            "invalid-input",
            "Log stream is not configured for this operation",
            { upstream: "not-sent" },
          );
        if (c.options.filterPattern !== undefined)
          throw new ServiceError(
            400,
            "invalid-input",
            "GetLogEvents does not support the configured filter pattern; use events.filter",
            { upstream: "not-sent" },
          );
        const parsed = z
          .object({ events: z.array(event), nextForwardToken: token, nextBackwardToken: token })
          .safeParse(
            await request(c, c.options.region, "GetLogEvents", {
              logGroupName: c.options.logGroupName,
              logStreamName: c.input.logStreamName,
              startTime: c.input.startTime,
              endTime: c.input.endTime,
              limit: c.input.limit,
              unmask: false,
              startFromHead: true,
              ...(c.input.nextToken ? { nextToken: c.input.nextToken } : {}),
            }),
          );
        if (!parsed.success) throw invalid();
        const events = parsed.data.events.map((e) => project(e, c.options, c.input.logStreamName));
        return {
          events,
          nextToken:
            parsed.data.nextForwardToken === c.input.nextToken
              ? null
              : parsed.data.nextForwardToken,
          partial: events.some((e) => e.projectionStatus !== "projected"),
        };
      },
    }),
  ],
};
