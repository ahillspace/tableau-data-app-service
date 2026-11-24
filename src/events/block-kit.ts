import { z } from "zod";
import type { BlockKitResponses } from "../contracts/operator.ts";
import { ServiceError } from "../platform/errors.ts";

const identifier = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const unique = (values: readonly string[]) => new Set(values).size === values.length;
const value = z.string().min(1).max(150);
const common = { blockId: identifier, actionId: identifier, error: z.string().min(1).max(150) };
export const blockKitResponsesSchema = z.strictObject({
  appId: z.string().regex(/^A[A-Z0-9]{2,63}$/),
  teamIds: z
    .array(z.string().regex(/^T[A-Z0-9]{2,63}$/))
    .min(1)
    .max(100)
    .refine(unique, "Workspace IDs must be unique"),
  menus: z
    .array(
      z.strictObject({
        actionId: identifier,
        options: z
          .array(z.strictObject({ label: z.string().min(1).max(75), value }))
          .min(1)
          .max(100)
          .refine(
            (options) => unique(options.map((option) => option.value)),
            "Option values must be unique",
          ),
      }),
    )
    .max(100)
    .refine(
      (menus) => unique(menus.map((menu) => menu.actionId)),
      "Menu action IDs must be unique",
    ),
  views: z
    .array(
      z.strictObject({
        callbackId: identifier,
        fields: z
          .array(
            z.discriminatedUnion("kind", [
              z
                .strictObject({
                  ...common,
                  kind: z.literal("text"),
                  minLength: z.number().int().min(0).max(3000),
                  maxLength: z.number().int().min(1).max(3000),
                })
                .refine(
                  (field) => field.minLength <= field.maxLength,
                  "Invalid text length bounds",
                ),
              z.strictObject({
                ...common,
                kind: z.literal("choice"),
                values: z
                  .array(value)
                  .min(1)
                  .max(100)
                  .refine(unique, "Choice values must be unique"),
              }),
            ]),
          )
          .min(1)
          .max(100)
          .refine(
            (fields) => unique(fields.map((field) => field.blockId)),
            "Use one configured field per block ID",
          ),
      }),
    )
    .max(100)
    .refine(
      (views) => unique(views.map((view) => view.callbackId)),
      "View callback IDs must be unique",
    ),
}) satisfies z.ZodType<BlockKitResponses>;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function own(value: unknown, key: string): unknown {
  const object = record(value);
  return object && Object.hasOwn(object, key) ? object[key] : undefined;
}
function invalid() {
  return new ServiceError(
    400,
    "slack-invalid-interaction",
    "Slack interaction does not match the configured response contract",
  );
}

/** Called only after signature/timestamp verification, before payload projection or event emission. */
export function blockKitResponse(
  config: BlockKitResponses,
  payload: unknown,
): { body: string } | null {
  if (
    own(payload, "api_app_id") !== config.appId ||
    !config.teamIds.includes(own(own(payload, "team"), "id") as string)
  ) {
    throw new ServiceError(
      403,
      "slack-interaction-forbidden",
      "Slack interaction app or workspace is not allowed",
    );
  }
  const type = own(payload, "type");
  if (type === "block_suggestion") {
    const actionId = own(payload, "action_id");
    const search = own(payload, "value");
    if (typeof actionId !== "string" || typeof search !== "string" || search.length > 3000)
      throw invalid();
    const needle = search.toLowerCase();
    const options = (config.menus.find((menu) => menu.actionId === actionId)?.options ?? [])
      .filter(
        (option) =>
          option.label.toLowerCase().includes(needle) ||
          option.value.toLowerCase().includes(needle),
      )
      .slice(0, 100)
      .map((option) => ({ text: { type: "plain_text", text: option.label }, value: option.value }));
    return { body: JSON.stringify({ options }) };
  }
  if (type !== "view_submission") return null;
  const view = own(payload, "view");
  const configured = config.views.find((entry) => entry.callbackId === own(view, "callback_id"));
  if (!configured) throw invalid();
  const values = own(own(view, "state"), "values");
  const errors: Record<string, string> = Object.create(null);
  for (const field of configured.fields) {
    const state = own(own(values, field.blockId), field.actionId);
    let valid = false;
    if (field.kind === "text") {
      const text = own(state, "value");
      const length = typeof text === "string" ? [...text].length : -1;
      valid =
        own(state, "type") === "plain_text_input" &&
        typeof text === "string" &&
        length >= field.minLength &&
        length <= field.maxLength;
    } else {
      const choice = own(own(state, "selected_option"), "value");
      valid =
        ["static_select", "external_select", "radio_buttons", "overflow"].includes(
          own(state, "type") as string,
        ) &&
        typeof choice === "string" &&
        field.values.includes(choice);
    }
    if (!valid) errors[field.blockId] = field.error;
  }
  return Object.keys(errors).length
    ? { body: JSON.stringify({ response_action: "errors", errors }) }
    : null;
}
