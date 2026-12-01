import type { z } from "zod";

/** A provider supplies the candidate; its input range decides whether it is reusable. */
export function numericContinuation(candidate: number | null, range: z.ZodType<number>) {
  if (candidate === null) return { cursor: null, limitReached: false };
  const parsed = range.safeParse(candidate);
  return parsed.success
    ? { cursor: parsed.data, limitReached: false }
    : { cursor: null, limitReached: true };
}
