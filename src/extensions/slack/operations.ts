import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { API_MAJOR, defineOperation, type ProviderPackage } from "../provider.ts";
import { slackAnalyticsExport } from "./analytics.ts";
import { slackEnterpriseOperations } from "./enterprise.ts";
import reference from "./index-data.json" with { type: "json" };
import { slackPublicOperations } from "./public.ts";
import { slackReportOperations } from "./reports.ts";
import { slackReportUpload } from "./upload.ts";
import { slackIncomingWebhook } from "./webhook.ts";

type Method = (typeof reference.methods)[number];
const reserved =
  /^(?:token|access_token|refresh_token|client_secret|client_id|authorization|headers|host)$/i;
const publicErrorCodes = new Set([
  "channel_not_found",
  "user_not_found",
  "message_not_found",
  "thread_not_found",
  "not_in_channel",
  "missing_scope",
  "not_authed",
  "invalid_auth",
  "token_expired",
  "token_revoked",
  "account_inactive",
  "no_permission",
  "not_allowed_token_type",
  "not_an_admin",
  "invalid_arguments",
  "invalid_arg_name",
  "invalid_array_arg",
  "invalid_blocks",
  "invalid_metadata",
  "invalid_form_data",
  "invalid_post_type",
  "missing_argument",
  "is_archived",
  "name_taken",
  "already_reacted",
  "no_reaction",
  "cant_delete_message",
  "edit_window_closed",
  "restricted_action",
  "ratelimited",
  "rate_limited",
  "request_timeout",
  "service_unavailable",
  "internal_error",
  "fatal_error",
  "unknown_method",
  "method_not_supported_for_channel_type",
  "data_not_available_for_date",
  "enterprise_is_restricted",
  "team_not_on_org",
  "team_access_not_granted",
]);
const administrativeReads = new Set([
  "admin.apps.activities.list",
  "admin.apps.approved.list",
  "admin.apps.config.lookup",
  "admin.apps.mcp.servers.list",
  "admin.apps.mcp.servers.permissions.list",
  "admin.apps.permissions.list",
  "admin.apps.requests.list",
  "admin.apps.restricted.list",
  "admin.users.list",
  "admin.users.getExpiration",
  "admin.teams.list",
  "admin.teams.admins.list",
  "admin.teams.owners.list",
  "admin.teams.settings.info",
  "admin.conversations.search",
  "admin.conversations.lookup",
  "admin.conversations.ekm.listOriginalConnectedChannelInfo",
  "admin.conversations.getConversationPrefs",
  "admin.conversations.getCustomRetention",
  "admin.conversations.getTeams",
  "admin.conversations.restrictAccess.listGroups",
  "admin.emoji.list",
  "admin.usergroups.listChannels",
  "admin.usergroups.fetch",
  "admin.roles.listAssignments",
  "admin.inviteRequests.list",
  "admin.inviteRequests.approved.list",
  "admin.inviteRequests.denied.list",
  "admin.functions.list",
  "admin.functions.permissions.lookup",
  "admin.workflows.search",
  "admin.workflows.permissions.lookup",
  "admin.workflows.triggers.types.permissions.lookup",
  "admin.slackbot.skills.list",
]);

export function slackOperationName(method: string): string {
  return `slack.${method
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replaceAll("_", "-")
    .toLowerCase()}`;
}

/** Classification describes only named operations; native provider routing remains independent. */
export function slackMethodCoverage(method: Method): { supported: boolean; reason: string } {
  if (method.deprecated) return { supported: false, reason: "deprecated" };
  if (Object.hasOwn(slackReportOperations, method.name))
    return {
      supported: true,
      reason: method.name.startsWith("slackLists.")
        ? "typed-export-job-metadata-no-download"
        : "bounded-remote-report-reference",
    };
  if (method.name === "admin.analytics.getFile")
    return { supported: true, reason: "bounded-gzip-jsonl-export" };
  if (method.name === "admin.users.unsupportedVersions.export")
    return { supported: false, reason: "asynchronous-export-delivery-native-only" };
  if (
    /^(?:auth|oauth|openid|migration)\./.test(method.name) ||
    method.name.startsWith("apps.auth.") ||
    method.name === "apps.connections.open"
  )
    return { supported: false, reason: "credential-or-special-authorization-protocol" };
  if (
    /^admin\.(?:auth|audit|barriers)\./.test(method.name) ||
    method.name.startsWith("admin.users.session.")
  )
    return { supported: false, reason: "workspace-security-or-session-controls" };
  if (
    method.name.startsWith("admin.") &&
    !method.name.startsWith("admin.analytics.") &&
    !administrativeReads.has(method.name)
  )
    return { supported: false, reason: "administrative-operation-native-only" };
  if (
    method.name.startsWith("apps.") &&
    !method.name.startsWith("apps.datastore.") &&
    !["apps.activities.list", "apps.event.authorizations.list"].includes(method.name)
  )
    return { supported: false, reason: "application-configuration-native-only" };
  if (/^(?:api|tooling)\./.test(method.name))
    return { supported: false, reason: "platform-tooling-native-only" };
  if (
    /^files\.(?:upload|getUploadURLExternal|completeUploadExternal)$/.test(method.name) ||
    method.name.startsWith("rtm.") ||
    method.name === "users.setPhoto"
  )
    return { supported: false, reason: "special-transport-or-external-session" };
  if (!/^(GET|POST)$/.test(method.httpMethod ?? ""))
    return { supported: false, reason: "undocumented-http-method" };
  if (
    method.arguments.some((argument) => argument.name !== "token" && reserved.test(argument.name))
  )
    return { supported: false, reason: "credential-argument" };
  if (!method.contentTypes.some((type) => /application\/(?:json|x-www-form-urlencoded)/.test(type)))
    return { supported: false, reason: "unsupported-content-type" };
  return { supported: true, reason: "single-request-json-response" };
}

function argumentContract(argument: Method["arguments"][number]): [z.ZodType, z.JSONType] {
  switch (argument.type) {
    case "boolean":
      return [z.boolean(), true];
    case "integer":
      return [z.number().int(), 1];
    case "number":
      return [z.number(), 1];
    case "string":
      return [z.string(), "example"];
    case "object":
      return [z.record(z.string(), z.json()), {}];
    case "array":
      if ("encoding" in argument && argument.encoding === "comma-separated")
        return [z.array(z.string()), ["example"]];
      return [z.array(z.json()), []];
    default:
      return [z.json(), "example"];
  }
}

function operation(method: Method) {
  const shape: Record<string, z.ZodType> = {};
  const example: Record<string, z.JSONType> = {};
  for (const argument of method.arguments) {
    if (argument.name === "token") continue;
    const [schema, value] = argumentContract(argument);
    shape[argument.name] = argument.required ? schema : schema.optional();
    if (argument.required) example[argument.name] = value;
  }
  return defineOperation({
    name: slackOperationName(method.name),
    contractMajor: 1,
    description: `${method.purpose ?? `Call Slack ${method.name}.`} Slack method ${method.name}. Returns one native JSON response page up to 8 MiB; pass pagination arguments explicitly. No automatic retries. Reference: ${method.docsUrl}`,
    requirements: { apiHosts: ["https://slack.com/api"], connection: true },
    options: z.strictObject({}),
    input: z.strictObject(shape),
    output: z.object({ ok: z.literal(true) }).catchall(z.json()),
    example,
    errors: [
      "slack-api-error",
      "slack-http-error",
      "slack-rate-limited",
      "slack-invalid-response",
      "slack-response-too-large",
    ],
    async run({ upstream, input }) {
      const json = method.contentTypes.includes("application/json") && method.httpMethod === "POST";
      const parameters = new URLSearchParams();
      for (const [key, value] of Object.entries(input)) {
        if (reserved.test(key))
          throw new ServiceError(400, "invalid-request", "Reserved Slack argument");
        if (value !== undefined) {
          const argument = method.arguments.find((entry) => entry.name === key);
          const commaSeparated =
            argument && "encoding" in argument && argument.encoding === "comma-separated";
          parameters.set(
            key,
            commaSeparated && Array.isArray(value)
              ? value.join(",")
              : typeof value === "object"
                ? JSON.stringify(value)
                : String(value),
          );
        }
      }
      const response = await upstream.request({
        host: "https://slack.com/api",
        method: method.httpMethod,
        path: `/${method.name}${method.httpMethod === "GET" && parameters.size ? `?${parameters}` : ""}`,
        ...(method.httpMethod === "POST"
          ? {
              headers: [
                [
                  "content-type",
                  json ? "application/json; charset=utf-8" : "application/x-www-form-urlencoded",
                ],
              ] as [string, string][],
              body: json ? JSON.stringify(input) : parameters.toString(),
            }
          : {}),
      });
      const result = await readProviderJson(response, "Slack");
      if (
        !result ||
        typeof result !== "object" ||
        !("ok" in result) ||
        typeof result.ok !== "boolean"
      )
        throw new ServiceError(
          502,
          "slack-invalid-response",
          "Slack returned an invalid Web API response",
          { upstream: "may-have-been-sent" },
        );
      if (!result.ok) {
        const error =
          "error" in result &&
          typeof result.error === "string" &&
          publicErrorCodes.has(result.error)
            ? result.error
            : "unknown_error";
        throw new ServiceError(502, "slack-api-error", `Slack Web API error: ${error}`, {
          upstream: "may-have-been-sent",
        });
      }
      return result as { ok: true; [key: string]: z.JSONType };
    },
  });
}

export const slackCoverage = reference.methods.map((method) => {
  const coverage = slackMethodCoverage(method);
  return {
    name: method.name,
    ...coverage,
    operation: coverage.supported ? slackOperationName(method.name) : null,
  };
});
export const slackProvider: ProviderPackage = {
  id: "slack",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    ...reference.methods
      .filter((method) => slackMethodCoverage(method).supported)
      .map(
        (method) =>
          slackReportOperations[method.name] ??
          (method.name === "admin.analytics.getFile" ? slackAnalyticsExport : operation(method)),
      ),
    ...slackEnterpriseOperations,
    ...slackPublicOperations,
    slackIncomingWebhook,
    slackReportUpload,
  ],
};
