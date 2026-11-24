import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { continuation } from "../microsoft-graph/operations.ts";
import {
  API_MAJOR,
  defineOperation,
  type ProviderContext,
  type ProviderPackage,
} from "../provider.ts";

const host = "https://graph.microsoft.com/v1.0/planner";
const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const options = z.strictObject({ planId: id });
const requirements = {
  apiHosts: [host],
  authentication: ["authorization_code", "client_credentials"],
  credentialPlacements: ["bearer"],
  connection: true,
} as const;
const time = z.string().nullable().optional();
const plan = z.object({
  id,
  title: z.string(),
  createdDateTime: time,
  container: z.object({ containerId: z.string(), type: z.string() }).optional(),
  "@odata.etag": z.string().optional(),
});
const bucket = z.object({
  id,
  name: z.string(),
  planId: id,
  orderHint: z.string().optional(),
  "@odata.etag": z.string().optional(),
});
const task = z.object({
  id,
  planId: id,
  bucketId: z.string().optional(),
  title: z.string(),
  percentComplete: z.int().min(0).max(100),
  priority: z.int().min(0).max(10).optional(),
  createdDateTime: time,
  startDateTime: time,
  dueDateTime: time,
  completedDateTime: time,
  hasDescription: z.boolean().optional(),
  checklistItemCount: z.int().nonnegative().optional(),
  activeChecklistItemCount: z.int().nonnegative().optional(),
  referenceCount: z.int().nonnegative().optional(),
  "@odata.etag": z.string().optional(),
});
const input = z.strictObject({ cursor: z.string().min(1).max(16384).optional() });
const errors = [
  "planner-http-error",
  "planner-rate-limited",
  "planner-invalid-response",
  "planner-response-too-large",
  "invalid-input",
];
function invalid() {
  return new ServiceError(
    502,
    "planner-invalid-response",
    "Planner returned unexpected or out-of-plan reporting data",
    { upstream: "may-have-been-sent" },
  );
}
async function read(context: ProviderContext, path: string) {
  return readProviderJson(
    await context.upstream.request({
      host,
      path,
      method: "GET",
      headers: [["accept", "application/json"]],
    }),
    "Planner",
  );
}
async function page<S extends z.ZodObject>(
  context: ProviderContext,
  planId: string,
  kind: "tasks" | "buckets",
  cursor: string | undefined,
  schema: S,
) {
  const path = `/plans/${planId}/${kind}`,
    parameters = new URLSearchParams();
  const target = cursor
    ? continuation(cursor, `/planner${path}`, parameters).replace(/^\/planner/, "")
    : path;
  const parsed = z
    .object({ value: z.array(schema).max(5000), "@odata.nextLink": z.string().optional() })
    .safeParse(await read(context, target));
  if (!parsed.success || parsed.data.value.some((row) => row.planId !== planId)) throw invalid();
  const next = parsed.data["@odata.nextLink"] ?? null;
  if (next) {
    continuation(next, `/planner${path}`, parameters);
    if (next === cursor) throw invalid();
  }
  return { value: parsed.data.value as z.input<S>[], next };
}
export const microsoftPlannerProvider: ProviderPackage = {
  id: "microsoft-planner",
  version: "1.0.0",
  apiMajor: API_MAJOR,
  operations: [
    defineOperation({
      name: "microsoft-planner.plan.get",
      contractMajor: 1,
      description:
        "Read native identity/title/container metadata for one operator-bound Planner plan",
      requirements,
      options,
      input: z.strictObject({}),
      output: plan,
      example: {},
      errors,
      async run(context) {
        const parsed = plan.safeParse(await read(context, `/plans/${context.options.planId}`));
        if (!parsed.success || parsed.data.id !== context.options.planId) throw invalid();
        return parsed.data;
      },
    }),
    ...(["tasks", "buckets"] as const).map((resource) =>
      defineOperation({
        name: `microsoft-planner.${resource}.list`,
        contractMajor: 1,
        description: `Read one bounded native ${resource} page within the operator-bound plan, preserving progress/order/version metadata`,
        requirements,
        options,
        input,
        output: z.object({
          value: z.array(resource === "tasks" ? task : bucket).max(5000),
          next: z.string().nullable(),
        }),
        example: {},
        errors,
        async run(context) {
          return page(
            context,
            context.options.planId,
            resource,
            context.input.cursor,
            resource === "tasks" ? task : bucket,
          );
        },
      }),
    ),
    defineOperation({
      name: "microsoft-planner.progress.get",
      contractMajor: 1,
      description:
        "Count task progress on one bounded plan page; completion explicitly distinguishes a full first page from a page-local summary",
      requirements,
      options,
      input,
      output: z.object({
        planId: id,
        observedTasks: z.int().nonnegative(),
        notStarted: z.int().nonnegative(),
        inProgress: z.int().nonnegative(),
        completed: z.int().nonnegative(),
        next: z.string().nullable(),
        coverage: z.enum(["complete-plan", "one-page"]),
      }),
      example: {},
      errors,
      async run(context) {
        const result = await page(
          context,
          context.options.planId,
          "tasks",
          context.input.cursor,
          task,
        );
        const values = result.value as z.output<typeof task>[];
        return {
          planId: context.options.planId,
          observedTasks: values.length,
          notStarted: values.filter((row) => row.percentComplete === 0).length,
          inProgress: values.filter((row) => row.percentComplete > 0 && row.percentComplete < 100)
            .length,
          completed: values.filter((row) => row.percentComplete === 100).length,
          next: result.next,
          coverage:
            !context.input.cursor && !result.next
              ? ("complete-plan" as const)
              : ("one-page" as const),
        };
      },
    }),
  ],
};
