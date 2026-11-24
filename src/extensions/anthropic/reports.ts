import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";

const maxFile = 2 * 1024 * 1024;
const data = z
  .string()
  .min(1)
  .max(4 * Math.ceil(maxFile / 3))
  .refine(
    (value) =>
      /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value) &&
      Buffer.from(value, "base64").length <= maxFile &&
      Buffer.from(value, "base64").toString("base64") === value,
    "Use canonical base64 up to 2 MiB decoded",
  );
const source = z.strictObject({
  type: z.literal("base64"),
  media_type: z.enum(["image/png", "image/jpeg", "application/pdf"]),
  data,
});
const image = z.strictObject({
  type: z.literal("image"),
  source: source.extend({ media_type: z.enum(["image/png", "image/jpeg"]) }),
});
const document = z.strictObject({
  type: z.literal("document"),
  source: source.extend({ media_type: z.literal("application/pdf") }),
  title: z.string().min(1).max(200).optional(),
  citations: z.strictObject({ enabled: z.boolean() }).optional(),
});
export const reportMessages = z
  .array(
    z.strictObject({
      role: z.literal("user"),
      content: z
        .array(
          z.discriminatedUnion("type", [
            z.strictObject({ type: z.literal("text"), text: z.string().min(1).max(65536) }),
            image,
            document,
          ]),
        )
        .min(1)
        .max(16),
    }),
  )
  .min(1)
  .max(8);
export function reportBounds(
  value: {
    messages: z.output<typeof reportMessages>;
    output_config?: unknown;
    system?: string | undefined;
  },
  context: z.RefinementCtx,
) {
  const blocks = value.messages.flatMap((message) => message.content);
  const media = blocks.filter((block) => block.type !== "text");
  let bytes = 0,
    valid = true;
  for (const block of media) {
    const buffer = Buffer.from(block.source.data, "base64");
    bytes += buffer.length;
    valid &&=
      block.source.media_type === "application/pdf"
        ? buffer.subarray(0, 5).toString() === "%PDF-"
        : block.source.media_type === "image/png"
          ? buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          : buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255;
  }
  if (
    !valid ||
    media.length < 1 ||
    media.length > 8 ||
    bytes > 4 * 1024 * 1024 ||
    Buffer.byteLength(JSON.stringify(value)) > 6 * 1024 * 1024 ||
    blocks.reduce(
      (sum, block) => sum + (block.type === "text" ? Buffer.byteLength(block.text) : 0),
      Buffer.byteLength(value.system ?? ""),
    ) > 65536
  )
    context.addIssue({
      code: "custom",
      message:
        "Report requires 1-8 PNG/JPEG/PDF blocks, 4 MiB decoded media, 64 KiB text and 6 MiB JSON maximum",
    });
  if (
    value.output_config &&
    media.some((block) => block.type === "document" && block.citations?.enabled)
  )
    context.addIssue({
      code: "custom",
      message: "Claude document citations cannot be combined with structured outputs",
    });
}
export function approveReportModel(model: string, allowed?: string[]) {
  if (!allowed?.includes(model))
    throw new ServiceError(
      403,
      "anthropic-model-not-allowed",
      "The operator has not approved this model for report analysis",
      { upstream: "not-sent" },
    );
}
export const reportExample = {
  model: "CHOOSE_AN_APPROVED_VISION_MODEL",
  messages: [
    {
      role: "user",
      content: [
        {
          type: "document",
          source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjcKJSVFT0YK" },
        },
        { type: "text", text: "Summarize the report, and identify uncertainty." },
      ],
    },
  ],
};
