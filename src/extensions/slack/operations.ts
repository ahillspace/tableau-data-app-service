import { API_MAJOR, type ProviderPackage } from "../provider.ts";
import { slackAnalyticsExport } from "./analytics.ts";
import { slackReportOperations } from "./reports.ts";
import { slackReportUpload } from "./upload.ts";
import { slackIncomingWebhook } from "./webhook.ts";

const webApiOperations = new Map([
  ...Object.entries(slackReportOperations),
  ["admin.analytics.getFile", slackAnalyticsExport],
]);

export function slackMethodCoverage(method: { name: string; deprecated: boolean }): {
  operation: string | null;
  reason: string;
} {
  if (method.deprecated) return { operation: null, reason: "deprecated" };
  const operation = webApiOperations.get(method.name);
  return operation
    ? { operation: operation.name, reason: "named-operation" }
    : { operation: null, reason: "reference-only" };
}

export const slackProvider: ProviderPackage = {
  id: "slack",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [...webApiOperations.values(), slackIncomingWebhook, slackReportUpload],
};
