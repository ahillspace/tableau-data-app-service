import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderBytes, readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";

const surveyId = z.string().regex(/^SV_[A-Za-z0-9]{11,15}$/),
  responseId = z.string().regex(/^R_[A-Za-z0-9]{11,15}$/),
  qid = z.string().regex(/^QID[A-Za-z0-9]+$/);
const options = z.strictObject({
  apiBase: z.string().regex(/^https:\/\/[a-z0-9][a-z0-9-]*\.qualtrics\.com\/API\/v3$/),
  surveyId,
  questionIds: z
    .array(qid)
    .min(1)
    .max(50)
    .refine((v) => new Set(v).size === v.length),
  responseIds: z
    .array(responseId)
    .min(1)
    .max(50)
    .refine((v) => new Set(v).size === v.length),
});
const question = z.object({
  questionName: z.string().optional(),
  questionText: z.string().optional(),
  questionType: z.object({
    type: z.string(),
    selector: z.string().optional(),
    subSelector: z.string().optional(),
  }),
  choices: z
    .record(
      z.string(),
      z.object({ choiceText: z.string().optional(), recode: z.string().optional() }),
    )
    .optional(),
});
const survey = z.object({
  id: surveyId,
  name: z.string(),
  isActive: z.boolean().optional(),
  lastModifiedDate: z.string().optional(),
  responseCounts: z
    .object({
      auditable: z.int().nonnegative(),
      generated: z.int().nonnegative(),
      deleted: z.int().nonnegative(),
    })
    .optional(),
  questions: z.record(qid, question),
});
const meta = z.object({ httpStatus: z.string(), requestId: z.string().optional() });
const requirements = {
  authentication: ["static"] as const,
  credentialPlacements: ["header"] as const,
  connection: true,
};
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
  "invalid-input",
  "qualtrics-unsupported-question",
];
function invalid(): never {
  throw new ServiceError(
    502,
    "provider-invalid-response",
    "Qualtrics returned an invalid survey or response envelope",
    { upstream: "may-have-been-sent" },
  );
}
function parse<T>(s: z.ZodType<T>, v: unknown): T {
  const p = s.safeParse(v);
  if (!p.success) invalid();
  return p.data;
}
async function getSurvey(c: ProviderContext, o: z.output<typeof options>) {
  const p = parse(
    z.object({ result: survey, meta }),
    await readProviderJson(
      await c.upstream.request({
        host: o.apiBase,
        path: `/surveys/${o.surveyId}`,
        method: "GET",
        headers: [["accept", "application/json"]],
      }),
    ),
  );
  if (p.result.id !== o.surveyId || !p.meta.httpStatus.startsWith("200")) invalid();
  return p.result;
}
const selectedQuestion = z.object({ questionId: qid, question: question });
const code = z.union([z.number().finite(), z.string().regex(/^-?\d+(?:\.\d+)?$/)]);
const codes = z.union([code, z.array(code).max(100)]);
const date = z.iso.datetime({ offset: true });
export const qualtricsProvider: ProviderPackage = {
  id: "qualtrics",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "qualtrics.survey.get",
      contractMajor: 1,
      description:
        "Fixed survey design/question projection and documented auditable/generated/deleted response counts; no respondent values.",
      requirements,
      options,
      input: z.strictObject({}),
      output: z.object({
        id: surveyId,
        name: z.string(),
        isActive: z.boolean().optional(),
        lastModifiedDate: z.string().optional(),
        responseCounts: survey.shape.responseCounts,
        questions: z.array(selectedQuestion).max(50),
        missingQuestionIds: z.array(qid),
      }),
      example: {},
      errors,
      async run(c) {
        const p = await getSurvey(c, c.options);
        return {
          id: p.id,
          name: p.name,
          ...(p.isActive !== undefined ? { isActive: p.isActive } : {}),
          ...(p.lastModifiedDate ? { lastModifiedDate: p.lastModifiedDate } : {}),
          ...(p.responseCounts ? { responseCounts: p.responseCounts } : {}),
          questions: c.options.questionIds.flatMap((id) =>
            p.questions[id] ? [{ questionId: id, question: p.questions[id] }] : [],
          ),
          missingQuestionIds: c.options.questionIds.filter((id) => !p.questions[id]),
        };
      },
    }),
    defineOperation({
      name: "qualtrics.response.get",
      contractMajor: 1,
      description:
        "Preflight selected MC questions then retrieve one allowlisted response and return only numeric coded answers within an explicit end-date window; no export/PII/text.",
      requirements,
      options,
      input: z
        .strictObject({ responseId, endDateFrom: date, endDateTo: date })
        .refine(
          (i) =>
            Date.parse(i.endDateTo) >= Date.parse(i.endDateFrom) &&
            Date.parse(i.endDateTo) - Date.parse(i.endDateFrom) <= 366 * 86400000,
        ),
      output: z.object({
        surveyId,
        responseId,
        availability: z.enum(["pending", "available"]),
        included: z.boolean(),
        endDate: date.optional(),
        finished: z.boolean().optional(),
        answers: z.array(z.object({ questionId: qid, codes: z.array(code).max(100) })).max(50),
        unansweredQuestionIds: z.array(qid),
      }),
      example: {
        responseId: "R_12345678901",
        endDateFrom: "2025-01-01T00:00:00Z",
        endDateTo: "2025-01-31T23:59:59Z",
      },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options;
        if (!o.responseIds.includes(i.responseId))
          throw new ServiceError(
            400,
            "invalid-input",
            "Response ID is outside the reviewed fixed selection",
            { upstream: "not-sent" },
          );
        const s = await getSurvey(c, o);
        if (o.questionIds.some((id) => s.questions[id]?.questionType.type !== "MC"))
          throw new ServiceError(
            400,
            "qualtrics-unsupported-question",
            "Only configured multiple-choice questions support this coded-answer projection",
            { upstream: "may-have-been-sent" },
          );
        const r = await c.upstream.request({
          host: o.apiBase,
          path: `/surveys/${o.surveyId}/responses/${i.responseId}`,
          method: "GET",
          headers: [["accept", "application/json"]],
        });
        if (r.status === 202) {
          await readProviderBytes(r, "Provider");
          return {
            surveyId: o.surveyId,
            responseId: i.responseId,
            availability: "pending" as const,
            included: false,
            answers: [],
            unansweredQuestionIds: [],
          };
        }
        const p = parse(
          z.object({
            result: z.object({ responseId, values: z.record(z.string(), z.unknown()) }),
            meta,
          }),
          await readProviderJson(r),
        );
        if (p.result.responseId !== i.responseId || !p.meta.httpStatus.startsWith("200")) invalid();
        const context = parse(
          z.object({ endDate: date, finished: z.union([z.literal(0), z.literal(1)]) }),
          p.result.values,
        );
        const included =
          Date.parse(context.endDate) >= Date.parse(i.endDateFrom) &&
          Date.parse(context.endDate) <= Date.parse(i.endDateTo);
        const answers = included
          ? o.questionIds.flatMap((id) => {
              const value = p.result.values[id];
              if (value === undefined || value === null) return [];
              const parsed = parse(codes, value);
              if (Array.isArray(parsed) && parsed.length === 0) return [];
              return [{ questionId: id, codes: Array.isArray(parsed) ? parsed : [parsed] }];
            })
          : [];
        return {
          surveyId: o.surveyId,
          responseId: i.responseId,
          availability: "available" as const,
          included,
          endDate: context.endDate,
          finished: context.finished === 1,
          answers,
          unansweredQuestionIds: included
            ? o.questionIds.filter((id) => !answers.some((a) => a.questionId === id))
            : [],
        };
      },
    }),
  ],
};
