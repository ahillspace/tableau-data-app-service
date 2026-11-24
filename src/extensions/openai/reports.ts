import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { common, generationInput } from "./inputs.ts";
import { operation, request } from "./protocol.ts";
import { response } from "./results.ts";

const maxFile = 2 * 1024 * 1024;
const maxEncoded = 4 * Math.ceil(maxFile / 3);
function inline(value: string, mime: string): boolean {
  const prefix = `data:${mime};base64,`;
  if (!value.startsWith(prefix)) return false;
  const data = value.slice(prefix.length);
  if (
    !data ||
    data.length > maxEncoded ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)
  )
    return false;
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > maxFile || bytes.toString("base64") !== data) return false;
  return mime === "application/pdf"
    ? bytes.subarray(0, 5).toString() === "%PDF-"
    : mime === "image/png"
      ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
}
const dataImage = z
  .string()
  .max(maxEncoded + 64)
  .refine(
    (value) => inline(value, "image/png") || inline(value, "image/jpeg"),
    "Use canonical base64 PNG/JPEG data URL up to 2 MiB decoded",
  );
const dataPdf = z
  .string()
  .max(maxEncoded + 64)
  .refine(
    (value) => inline(value, "application/pdf"),
    "Use canonical base64 PDF data URL up to 2 MiB decoded",
  );
const messages = z
  .array(
    z.strictObject({
      role: z.literal("user"),
      content: z
        .array(
          z.discriminatedUnion("type", [
            z.strictObject({ type: z.literal("input_text"), text: z.string().min(1).max(65536) }),
            z.strictObject({
              type: z.literal("input_image"),
              image_url: dataImage,
              detail: z.enum(["auto", "low", "high"]).default("auto"),
            }),
            z.strictObject({
              type: z.literal("input_file"),
              filename: z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}\.pdf$/),
              file_data: dataPdf,
            }),
          ]),
        )
        .min(1)
        .max(16),
    }),
  )
  .min(1)
  .max(8);
function bounded(
  value: { input: z.output<typeof messages>; instructions?: string | undefined },
  context: z.RefinementCtx,
) {
  const blocks = value.input.flatMap((message) => message.content);
  const media = blocks.filter((block) => block.type !== "input_text");
  const bytes = media.reduce(
    (sum, block) =>
      sum +
      Buffer.from(
        (block.type === "input_image" ? block.image_url : block.file_data).split(",")[1] ?? "",
        "base64",
      ).length,
    0,
  );
  if (
    media.length < 1 ||
    media.length > 8 ||
    bytes > 4 * 1024 * 1024 ||
    Buffer.byteLength(JSON.stringify(value)) > 6 * 1024 * 1024 ||
    blocks.reduce(
      (sum, block) => sum + (block.type === "input_text" ? Buffer.byteLength(block.text) : 0),
      Buffer.byteLength(value.instructions ?? ""),
    ) > 65536
  )
    context.addIssue({
      code: "custom",
      message:
        "Report requires 1-8 media blocks, at most 4 MiB decoded media, 64 KiB text and 6 MiB JSON",
    });
}
const reportInput = generationInput
  .omit({ previous_response_id: true })
  .extend({
    input: messages,
    max_output_tokens: z.int().min(1).max(8192).default(2048),
    store: z.literal(false).default(false),
  })
  .superRefine(bounded);
const countInput = z
  .strictObject(common)
  .omit({ previous_response_id: true })
  .extend({ input: messages })
  .superRefine(bounded);
function approve(model: string, allowed?: string[]) {
  if (!allowed?.includes(model))
    throw new ServiceError(
      403,
      "openai-model-not-allowed",
      "The operator has not approved this model for report analysis",
      { upstream: "not-sent" },
    );
}
const example = {
  model: "CHOOSE_AN_APPROVED_VISION_MODEL",
  input: [
    {
      role: "user",
      content: [
        { type: "input_text", text: "Summarize the report, and identify uncertainty." },
        {
          type: "input_file",
          filename: "report.pdf",
          file_data: "data:application/pdf;base64,JVBERi0xLjcKJSVFT0YK",
        },
      ],
    },
  ],
};
export const reportOperations = [
  operation({
    name: "responses.analyze-report",
    description:
      "Analyze caller-supplied bounded inline PNG/JPEG/PDF report blocks with an operator-approved model; no URLs, hosted files or tools",
    input: reportInput,
    output: response,
    example,
    errors: ["openai-model-not-allowed"],
    run(context, input, config) {
      approve(input.model, config.allowedModels);
      return request(context, config, "/responses", {
        ...input,
        stream: false,
        background: false,
        tools: [],
        tool_choice: "none",
      });
    },
  }),
  operation({
    name: "responses.count-report-tokens",
    description:
      "Count the same bounded native report input without generating a response; not a final cost prediction",
    input: countInput,
    output: z
      .object({ object: z.literal("response.input_tokens"), input_tokens: z.int().nonnegative() })
      .catchall(z.json()),
    example,
    errors: ["openai-model-not-allowed"],
    run(context, input, config) {
      approve(input.model, config.allowedModels);
      return request(context, config, "/responses/input_tokens", {
        ...input,
        tools: [],
        tool_choice: "none",
      });
    },
  }),
];
