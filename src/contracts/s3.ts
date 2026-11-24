import { z } from "zod";

export const s3Bucket = z
  .string()
  .min(3)
  .max(63)
  .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/)
  .refine(
    (v) =>
      !v.startsWith("xn--") &&
      !v.startsWith("sthree-") &&
      !v.startsWith("amzn-s3-demo-") &&
      !["-s3alias", "--ol-s3", "--x-s3", "--table-s3"].some((s) => v.endsWith(s)),
  );
export const s3Region = z
  .string()
  .regex(
    /^(?:us|eu|ap|sa|ca|me|af|il|mx)-(?:east|west|central|north|south|northeast|northwest|southeast|southwest)-[1-9]\d?$/,
  );
