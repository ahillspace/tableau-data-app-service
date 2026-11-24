import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const options = z.strictObject({
  apiOrigin: z.enum(["https://api.assemblyai.com", "https://api.eu.assemblyai.com"]),
});
const uploadUrl = z
  .string()
  .regex(/^https:\/\/cdn\.assemblyai\.com\/upload\/[A-Za-z0-9_-]{1,200}$/);
const id = z.uuid();
const word = z.object({
  text: z.string(),
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
  confidence: z.number().min(0).max(1),
  speaker: z.string().nullish(),
});
const transcript = z.object({
  id,
  status: z.enum(["queued", "processing", "completed", "error"]),
  text: z.string().nullish(),
  confidence: z.number().nullish(),
  audio_duration: z.number().nonnegative().nullish(),
  language_code: z.string().nullish(),
  language_confidence: z.number().nullish(),
  speech_model_used: z.string().nullish(),
  words: z.array(word).nullish(),
  error: z.string().nullish(),
});
const output = z.strictObject({
  id,
  status: transcript.shape.status,
  text: z.string().nullable(),
  textTruncated: z.boolean(),
  confidence: z.number().nullable(),
  audioDurationSeconds: z.number().nullable(),
  languageCode: z.string().nullable(),
  languageConfidence: z.number().nullable(),
  speechModelUsed: z.string().nullable(),
  words: z.array(word),
  wordsTruncated: z.boolean(),
  error: z.object({ code: z.literal("transcription-failed") }).nullable(),
});
const create = z
  .strictObject({
    uploadUrl,
    speechModels: z
      .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/))
      .min(1)
      .max(3),
    audioEndAtMs: z.int().min(1).max(600000),
    audioStartFromMs: z.int().nonnegative().optional(),
    languageCode: z
      .string()
      .regex(/^[a-z]{2,3}(?:_[a-z]{2})?$/)
      .optional(),
    speakerLabels: z.boolean().default(false),
  })
  .refine((i) => i.audioStartFromMs === undefined || i.audioStartFromMs < i.audioEndAtMs);
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "AssemblyAI returned an unexpected upload or transcript envelope",
    { upstream: "may-have-been-sent" },
  );
}
function project(value: unknown) {
  const p = transcript.safeParse(value);
  if (!p.success) throw invalid();
  const v = p.data;
  if (v.status === "completed" && v.text == null) throw invalid();
  return {
    id: v.id,
    status: v.status,
    text: v.text?.slice(0, 100000) ?? null,
    textTruncated: (v.text?.length ?? 0) > 100000,
    confidence: v.confidence ?? null,
    audioDurationSeconds: v.audio_duration ?? null,
    languageCode: v.language_code ?? null,
    languageConfidence: v.language_confidence ?? null,
    speechModelUsed: v.speech_model_used ?? null,
    words: (v.words ?? []).slice(0, 5000),
    wordsTruncated: (v.words?.length ?? 0) > 5000,
    error: v.status === "error" ? { code: "transcription-failed" as const } : null,
  };
}
function operation<I extends z.ZodType, O extends z.ZodType>(c: {
  name: string;
  description: string;
  input: I;
  output: O;
  example: z.JSONType;
  path(i: z.output<I>): string;
  body?(i: z.output<I>): string | Buffer;
  binary?: boolean;
  project?(v: unknown): unknown;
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
      const body = c.body?.(context.input);
      const v = await readProviderJson(
        await context.upstream.request({
          host: context.options.apiOrigin,
          path: c.path(context.input),
          method: body === undefined ? "GET" : "POST",
          headers: [
            ["accept", "application/json"],
            ...(body === undefined
              ? []
              : [
                  ["content-type", c.binary ? "application/octet-stream" : "application/json"] as [
                    string,
                    string,
                  ],
                ]),
          ],
          ...(body === undefined ? {} : { body }),
        }),
      );
      const p = c.output.safeParse(c.project ? c.project(v) : v);
      if (!p.success) throw invalid();
      if (
        c.name === "assemblyai.transcripts.get" &&
        (p.data as { id: string }).id !== (context.input as { transcriptId: string }).transcriptId
      )
        throw invalid();
      return p.data as z.input<O>;
    },
  });
}
export const assemblyaiProvider: ProviderPackage = {
  id: "assemblyai",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "assemblyai.audio.upload",
      description:
        "Upload at most 1 MiB of base64-encoded audio as native bytes; larger files use native fetch.",
      input: z.strictObject({
        audioBase64: z
          .string()
          .min(4)
          .max(1398104)
          .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/)
          .refine((v) => Buffer.from(v, "base64").length <= 1048576),
      }),
      output: z.object({ upload_url: uploadUrl }),
      example: { audioBase64: "UklGRg==" },
      path: () => "/v2/upload",
      binary: true,
      body: (i) => Buffer.from(i.audioBase64, "base64"),
    }),
    operation({
      name: "assemblyai.transcripts.create",
      description:
        "Submit one explicitly clipped prerecorded job using only a previously uploaded AssemblyAI asset URL; may incur charges.",
      input: create,
      output,
      example: {
        uploadUrl: "https://cdn.assemblyai.com/upload/asset-from-upload",
        speechModels: ["assemblyai-stt-3-7"],
        audioEndAtMs: 60000,
      },
      path: () => "/v2/transcript",
      body: (i) =>
        JSON.stringify({
          audio_url: i.uploadUrl,
          speech_models: i.speechModels,
          audio_end_at: i.audioEndAtMs,
          ...(i.audioStartFromMs === undefined ? {} : { audio_start_from: i.audioStartFromMs }),
          ...(i.languageCode === undefined
            ? { language_detection: true }
            : { language_code: i.languageCode }),
          speaker_labels: i.speakerLabels,
        }),
      project,
    }),
    operation({
      name: "assemblyai.transcripts.get",
      description:
        "Read one job/status/result with bounded text and timestamped words; never poll or resubmit automatically.",
      input: z.strictObject({ transcriptId: id }),
      output,
      example: { transcriptId: "12345678-1234-4234-8234-123456789abc" },
      path: (i) => `/v2/transcript/${i.transcriptId}`,
      project,
    }),
  ],
};
