import { z } from "zod";

export const bedrockRegion = z.enum([
  "us-east-1",
  "us-east-2",
  "us-west-2",
  "eu-west-1",
  "eu-central-1",
  "ap-southeast-2",
]);
export const bedrockModelId = z
  .string()
  .max(180)
  .regex(/^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?$/);
