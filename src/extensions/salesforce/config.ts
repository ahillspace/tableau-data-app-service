import { z } from "zod";

const tenantOrigin = z
  .string()
  .regex(/^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.(?:(?:sandbox|develop)\.)?my\.salesforce\.com$/);
export const salesforceOptions = z.strictObject({
  tenantOrigin,
  apiVersion: z.enum(["66.0", "67.0", "68.0"]).default("68.0"),
});
