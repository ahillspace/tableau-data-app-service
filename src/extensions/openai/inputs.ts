import { z } from "zod";

export const model = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9_.:-]+$/)
  .refine((value) => value !== "." && value !== "..");
export const responseId = z.string().regex(/^resp_[A-Za-z0-9_-]+$/);
const textContent = z.union([
  z.string(),
  z.array(z.strictObject({ type: z.literal("input_text"), text: z.string() })),
]);
const input = z.union([
  z.string(),
  z.array(
    z.strictObject({
      type: z.literal("message").optional(),
      role: z.enum(["user", "assistant", "system", "developer"]),
      content: textContent,
      phase: z.enum(["commentary", "final_answer"]).nullable().optional(),
    }),
  ),
]);
const format = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text") }),
  z.strictObject({ type: z.literal("json_object") }),
  z.strictObject({
    type: z.literal("json_schema"),
    name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    schema: z.record(z.string(), z.json()),
    strict: z.boolean().nullable().optional(),
    description: z.string().optional(),
  }),
]);
const text = z.strictObject({
  format: format.optional(),
  verbosity: z.enum(["low", "medium", "high"]).optional(),
});
const reasoning = z.strictObject({
  effort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
  summary: z.enum(["auto", "concise", "detailed"]).nullable().optional(),
});
export const common = {
  model,
  input,
  instructions: z.string().optional(),
  previous_response_id: responseId.optional(),
  text: text.optional(),
  reasoning: reasoning.optional(),
  truncation: z.enum(["auto", "disabled"]).optional(),
};
export const embeddingInput = z.strictObject({
  model,
  input: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(128)]),
  dimensions: z.int().positive().max(65536).optional(),
});

export const generationInput = z.strictObject({
  ...common,
  max_output_tokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  store: z.boolean().default(false),
  metadata: z
    .record(z.string().max(64), z.string().max(512))
    .refine((value) => Object.keys(value).length <= 16)
    .optional(),
});

export function generationBody(input: z.output<typeof generationInput>) {
  return { ...input, stream: false, background: false, tools: [], tool_choice: "none" };
}
export function embeddingBody(input: z.output<typeof embeddingInput>) {
  return { ...input, encoding_format: "float" };
}
