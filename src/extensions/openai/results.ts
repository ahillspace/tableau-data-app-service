import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";

const usage = z
  .object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    total_tokens: z.number().int().nonnegative(),
  })
  .catchall(z.json());
export const response = z
  .object({
    id: z.string(),
    object: z.literal("response"),
    status: z.string(),
    model: z.string(),
    output: z.array(z.json()),
    usage: usage.nullable().optional(),
  })
  .catchall(z.json());
export const embeddings = z.object({
  object: z.literal("list"),
  model: z.string(),
  data: z.array(
    z.object({
      object: z.literal("embedding"),
      index: z.int().nonnegative(),
      embedding: z.array(z.number()).min(1),
    }),
  ),
  usage: z.object({ prompt_tokens: z.int().nonnegative(), total_tokens: z.int().nonnegative() }),
});
export function validateEmbeddings(
  value: unknown,
  count: number,
  requestedDimensions: number | undefined,
  provider: string,
) {
  const result = embeddings.safeParse(value);

  if (result.success) {
    const { data } = result.data;
    const dimensions = requestedDimensions ?? data[0]?.embedding.length;
    if (
      data.length === count &&
      new Set(data.map((v) => v.index)).size === count &&
      data.every((v) => v.index < count && v.embedding.length === dimensions)
    )
      return result.data;
  }
  throw new ServiceError(
    502,
    provider.toLowerCase() + "-invalid-response",
    provider + " returned an incomplete or inconsistent embedding result",
    { upstream: "may-have-been-sent" },
  );
}
