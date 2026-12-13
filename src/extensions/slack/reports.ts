import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderOperation } from "../provider.ts";

const api = "https://slack.com/api";
const empty = z.strictObject({});
const requirements = {
  apiHosts: [api],
  credentialPlacements: ["bearer"] as const,
  connection: true,
};
const fileId = z.string().regex(/^F[A-Z0-9]{1,63}$/);
const jobId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9_-]+$/);
const flags = {
  format: z.enum(["csv", "json"]).default("csv"),
  include_archived: z.boolean().default(false),
  include_threads: z.boolean().default(false),
  include_attachments: z.boolean().default(false),
};
const validFlags = (v: {
  format: string;
  include_threads: boolean;
  include_attachments: boolean;
}) => v.format === "json" || (!v.include_threads && !v.include_attachments);
const startInput = z
  .strictObject({ list_id: fileId, ...flags })
  .refine(validFlags, "Threads and attachments require JSON format");
const handle = z
  .strictObject({ list_id: fileId, job_id: jobId, ...flags })
  .refine(validFlags, "Threads and attachments require JSON format");
const httpsUrl = z
  .string()
  .min(1)
  .max(8192)
  .refine((v) => {
    try {
      const u = new URL(v);
      return u.protocol === "https:" && !u.username && !u.password && !/[\r\n\0\\]/.test(v);
    } catch {
      return false;
    }
  }, "Expected an HTTPS URL without embedded credentials");
const knownErrors = new Set([
  "missing_scope",
  "invalid_auth",
  "token_expired",
  "token_revoked",
  "not_allowed_token_type",
  "no_permission",
  "permission_denied",
  "access_denied",
  "list_not_found",
  "file_not_found",
  "invalid_arguments",
  "invalid_external_id",
  "invalid_url",
  "invalid_title",
  "invalid_type",
  "bad_image",
  "file_too_large",
  "not_authed",
  "ratelimited",
  "rate_limited",
  "service_unavailable",
  "internal_error",
  "fatal_error",
  "request_timeout",
]);
const errors = [
  "slack-http-error",
  "slack-rate-limited",
  "slack-response-too-large",
  "slack-invalid-response",
  "slack-api-error",
  "slack-report-unconfirmed",
  "slack-report-too-large",
];
function invalid(confirmedResource?: { kind: string; id: string }) {
  return new ServiceError(
    502,
    "slack-report-unconfirmed",
    "Slack returned a report response that could not be confirmed; inspect the known handle before repeating the operation",
    { upstream: "may-have-been-sent", ...(confirmedResource ? { confirmedResource } : {}) },
  );
}
async function call(
  c: ProviderContext,
  method: string,
  body: string | Buffer,
  type: string,
  confirmedResource?: { kind: string; id: string },
) {
  try {
    const response = await c.upstream.request({
      host: api,
      path: `/${method}`,
      method: "POST",
      headers: [["content-type", type]],
      body,
    });
    const value = await readProviderJson(response, "Slack");
    const envelope = z
      .object({
        ok: z.boolean(),
        error: z.string().optional(),
        job_id: jobId.optional(),
        file: z.object({ id: fileId }).optional(),
      })
      .safeParse(value);
    if (!envelope.success) throw invalid(confirmedResource);
    const confirmed =
      confirmedResource ??
      (method.startsWith("slackLists.") && envelope.data.job_id
        ? { kind: "slack-list-export", id: envelope.data.job_id }
        : method.startsWith("files.remote.") && envelope.data.file?.id
          ? { kind: "slack-file", id: envelope.data.file.id }
          : undefined);
    if (!envelope.data.ok) {
      const code = knownErrors.has(envelope.data.error ?? "")
        ? envelope.data.error
        : "unknown_error";
      throw new ServiceError(502, "slack-api-error", `Slack report method failed: ${code}`, {
        upstream: "may-have-been-sent",
        ...(confirmed ? { confirmedResource: confirmed } : {}),
      });
    }
    return value;
  } catch (error) {
    if (confirmedResource && !(error instanceof ServiceError)) throw invalid(confirmedResource);
    if (confirmedResource && error instanceof ServiceError && !error.confirmedResource)
      throw new ServiceError(error.status, error.code, error.message, {
        upstream: error.upstream ?? "may-have-been-sent",
        ...(error.upstreamStatus !== undefined ? { upstreamStatus: error.upstreamStatus } : {}),
        ...(error.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: error.retryAfterSeconds }
          : {}),
        confirmedResource,
      });
    throw error;
  }
}
const downloadStart = defineOperation({
  name: "slack.slack-lists.download.start",
  contractMajor: 1,
  description:
    "Start one paid-plan List export and return a confirmed handle carrying matching CSV/JSON flags; no polling/replay",
  requirements,
  options: empty,
  input: startInput,
  output: z.object({ handle }),
  example: { list_id: "F1234567", format: "json", include_threads: true },
  errors,
  async run(c) {
    const raw = await call(
      c,
      "slackLists.download.start",
      JSON.stringify(c.input),
      "application/json",
    );
    const parsed = z.object({ ok: z.literal(true), job_id: jobId }).safeParse(raw);
    if (!parsed.success) throw invalid();
    return { handle: { ...c.input, job_id: parsed.data.job_id } };
  },
});
const downloadGet = defineOperation({
  name: "slack.slack-lists.download.get",
  contractMajor: 1,
  description:
    "Read one List export status using the unchanged start handle; download_url is untrusted metadata, never fetched or sent credentials",
  requirements,
  options: empty,
  input: z.strictObject({ handle }),
  output: z.object({
    handle,
    status: z.string(),
    ready: z.boolean(),
    download_url: httpsUrl.optional(),
  }),
  example: {
    handle: {
      list_id: "F1234567",
      job_id: "LeF1234567",
      format: "csv",
      include_archived: false,
      include_threads: false,
      include_attachments: false,
    },
  },
  errors,
  async run(c) {
    const confirmed = { kind: "slack-list-export", id: c.input.handle.job_id };
    const parsed = z
      .object({
        ok: z.literal(true),
        status: z.string().min(1).max(128),
        download_url: httpsUrl.optional(),
      })
      .safeParse(
        await call(
          c,
          "slackLists.download.get",
          JSON.stringify(c.input.handle),
          "application/json",
          confirmed,
        ),
      );
    if (!parsed.success || (parsed.data.status === "COMPLETED" && !parsed.data.download_url))
      throw invalid(confirmed);
    return {
      handle: c.input.handle,
      status: parsed.data.status,
      ready: parsed.data.status === "COMPLETED",
      ...(parsed.data.download_url ? { download_url: parsed.data.download_url } : {}),
    };
  },
});
const origin = z
  .string()
  .max(2048)
  .refine((v) => {
    try {
      const u = new URL(v);
      return u.protocol === "https:" && u.origin === v && !u.username && !u.password;
    } catch {
      return false;
    }
  }, "Expected a literal HTTPS origin without a path");
const remoteOptions = z.strictObject({
  allowedOrigins: z.array(origin).min(1).max(20),
  externalIdPrefix: z
    .string()
    .min(1)
    .max(128)
    .refine((v) => !/[\r\n\0]/.test(v)),
});
const maxPreview = 1024 * 1024,
  maxSearch = 64 * 1024;
const preview = z.strictObject({
  encoding: z.literal("base64"),
  data: z
    .base64()
    .min(4)
    .max(4 * Math.ceil(maxPreview / 3)),
});
const remoteInput = z.strictObject({
  external_id: z
    .string()
    .min(1)
    .max(255)
    .refine((v) => !/[\r\n\0]/.test(v)),
  external_url: httpsUrl,
  title: z.string().trim().min(1).max(255),
  filetype: z
    .string()
    .regex(/^[a-z0-9_-]{1,64}$/)
    .optional(),
  search_text: z.string().max(maxSearch).optional(),
  preview_image: preview.optional(),
});
const remoteFile = z.object({
  id: fileId,
  title: z.string().optional(),
  external_id: z.string(),
  mode: z.string().optional(),
  is_external: z.boolean().optional(),
  has_rich_preview: z.boolean().optional(),
  has_preview_image: z.boolean().optional(),
});
function remoteBody(input: z.output<typeof remoteInput>) {
  const fields: { name: string; bytes: Buffer; filename?: string; type?: string }[] =
    Object.entries(input)
      .filter(([k]) => k !== "search_text" && k !== "preview_image")
      .map(([name, v]) => ({ name, bytes: Buffer.from(String(v)) }));
  if (input.search_text !== undefined) {
    const bytes = Buffer.from(input.search_text, "utf8");
    if (bytes.length > maxSearch)
      throw new ServiceError(413, "slack-report-too-large", "Search text exceeds 64 KiB", {
        upstream: "not-sent",
      });
    fields.push({
      name: "indexable_file_contents",
      bytes,
      filename: "search.txt",
      type: "text/plain; charset=utf-8",
    });
  }
  if (input.preview_image) {
    const bytes = Buffer.from(input.preview_image.data, "base64");
    if (bytes.length > maxPreview)
      throw new ServiceError(413, "slack-report-too-large", "Preview exceeds 1 MiB", {
        upstream: "not-sent",
      });
    if (
      bytes.length < 33 ||
      !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      bytes.toString("ascii", 12, 16) !== "IHDR" ||
      bytes.readUInt32BE(16) < 800 ||
      bytes.readUInt32BE(20) < 400 ||
      bytes.readUInt32BE(16) > 4096 ||
      bytes.readUInt32BE(20) > 4096
    )
      throw new ServiceError(
        400,
        "invalid-input",
        "Preview must be a PNG from 800x400 through 4096x4096 pixels",
        { upstream: "not-sent" },
      );
    fields.push({ name: "preview_image", bytes, filename: "preview.png", type: "image/png" });
  }
  if (!fields.some((f) => f.filename))
    return {
      body: new URLSearchParams(fields.map((f) => [f.name, f.bytes.toString("utf8")])).toString(),
      type: "application/x-www-form-urlencoded",
    };
  const boundary = `tdas-${randomUUID()}`;
  const parts: Buffer[] = [];
  for (const f of fields) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"${f.filename ? `; filename="${f.filename}"` : ""}\r\n${f.type ? `Content-Type: ${f.type}\r\n` : ""}\r\n`,
      ),
      f.bytes,
      Buffer.from("\r\n"),
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
}
function remote(method: "add" | "update") {
  return defineOperation({
    name: `slack.files.remote.${method}`,
    contractMajor: 1,
    description: `${method === "add" ? "Upsert" : "Update"} one external report reference within operator-bound URL origins/ID prefix; optional 64 KiB search file and 1 MiB PNG; does not share or fetch the report`,
    requirements,
    options: remoteOptions,
    input: remoteInput,
    output: z.object({ ok: z.literal(true), file: remoteFile }),
    example: {
      external_id: "report:monthly",
      external_url: "https://reports.example.com/monthly",
      title: "Monthly report",
    },
    errors,
    async run(c) {
      const url = new URL(c.input.external_url);
      if (
        !c.options.allowedOrigins.includes(url.origin) ||
        !c.input.external_id.startsWith(c.options.externalIdPrefix)
      )
        throw new ServiceError(
          400,
          "invalid-input",
          "Remote report URL or external ID is outside the configured scope",
          { upstream: "not-sent" },
        );
      const payload = remoteBody(c.input);
      const raw = await call(c, `files.remote.${method}`, payload.body, payload.type);
      const confirmed = z.object({ file: z.object({ id: fileId }) }).safeParse(raw);
      const parsed = z.object({ ok: z.literal(true), file: remoteFile }).safeParse(raw);
      if (!parsed.success || parsed.data.file.external_id !== c.input.external_id)
        throw invalid(
          confirmed.success ? { kind: "slack-file", id: confirmed.data.file.id } : undefined,
        );
      return parsed.data;
    },
  });
}
/** Method-specific transports replace the generic Web API adapters and drive factual index coverage. */
export const slackReportOperations: Record<string, ProviderOperation> = {
  "slackLists.download.start": downloadStart,
  "slackLists.download.get": downloadGet,
  "files.remote.add": remote("add"),
  "files.remote.update": remote("update"),
};
