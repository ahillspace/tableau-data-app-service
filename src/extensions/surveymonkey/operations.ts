import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderContext, type ProviderPackage } from "../provider.ts";

const host = "https://api.surveymonkey.com/v3";
const id = z.string().regex(/^\d{1,30}$/);
const wireId = z.union([id, z.int().nonnegative()]);
const options = z.strictObject({
  surveyId: id,
  minimumCellCount: z.int().min(1).max(100).default(5),
  questionIds: z
    .array(id)
    .min(1)
    .max(50)
    .refine((v) => new Set(v).size === v.length),
});
const choice = z.object({ id, text: z.string().optional() });
const question = z.object({
  id,
  family: z.string(),
  subtype: z.string(),
  headings: z.array(z.object({ heading: z.string() })).optional(),
  answers: z.object({ choices: z.array(choice).max(1000).optional() }).optional(),
});
const details = z.object({
  id,
  title: z.string(),
  response_count: z.int().nonnegative().optional(),
  question_count: z.int().nonnegative().optional(),
  date_created: z.string().optional(),
  date_modified: z.string().optional(),
  pages: z.array(z.object({ id, questions: z.array(question).max(10000) })).max(1000),
});
const requirements = {
  authentication: ["static"] as const,
  credentialPlacements: ["bearer"] as const,
  apiHosts: [host],
  connection: true,
};
const errors = [
  "provider-http-error",
  "provider-rate-limited",
  "provider-invalid-response",
  "provider-response-too-large",
  "surveymonkey-unsupported-question",
];
function invalid(): never {
  throw new ServiceError(
    502,
    "provider-invalid-response",
    "SurveyMonkey returned an invalid survey or response page",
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
    details,
    await readProviderJson(
      await c.upstream.request({
        host,
        path: `/surveys/${o.surveyId}/details`,
        method: "GET",
        headers: [["accept", "application/json"]],
      }),
    ),
  );
  if (p.id !== o.surveyId) invalid();
  const ids = p.pages.flatMap((page) => page.questions.map((q) => q.id));
  if (new Set(ids).size !== ids.length) invalid();
  return p;
}
// SurveyMonkey documents these filter strings without offsets and defines its API date strings as UTC.
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/)
  .refine((v) => z.iso.datetime().safeParse(v + "Z").success);
const summary = z.object({
  questionId: id,
  responsesWithChoice: z.int().nonnegative().nullable(),
  omittedAnswerCount: z.int().nonnegative().nullable(),
  choiceCounts: z.array(z.object({ choiceId: id, count: z.int().nonnegative().nullable() })),
});
export const surveymonkeyProvider: ProviderPackage = {
  id: "surveymonkey",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    defineOperation({
      name: "surveymonkey.survey.get",
      contractMajor: 1,
      description:
        "Fixed survey metadata and selected question/choice definitions; no contacts, respondent variables or collector URLs.",
      requirements,
      options,
      input: z.strictObject({}),
      output: z.object({
        id,
        title: z.string(),
        responseCount: z.int().optional(),
        questions: z.array(question).max(50),
        missingQuestionIds: z.array(id),
      }),
      example: {},
      errors,
      async run(c) {
        const p = await getSurvey(c, c.options),
          qs = p.pages.flatMap((p) => p.questions);
        if (new Set(qs.map((q) => q.id)).size !== qs.length) invalid();
        return {
          id: p.id,
          title: p.title,
          ...(p.response_count !== undefined ? { responseCount: p.response_count } : {}),
          questions: qs.filter((q) => c.options.questionIds.includes(q.id)),
          missingQuestionIds: c.options.questionIds.filter((id) => !qs.some((q) => q.id === id)),
        };
      },
    }),
    defineOperation({
      name: "surveymonkey.responses.summarize-page",
      contractMajor: 1,
      description:
        "Preflight selected closed-choice questions then count choice IDs on one explicitly dated bulk page; no respondent rows or free text.",
      requirements,
      options,
      input: z
        .strictObject({
          createdAfter: date,
          createdBefore: date,
          page: z.int().min(1).max(1000).default(1),
          perPage: z.int().min(1).max(100).default(25),
          status: z
            .enum(["completed", "partial", "overquota", "disqualified"])
            .default("completed"),
        })
        .refine(
          (i) =>
            Date.parse(i.createdBefore + "Z") >= Date.parse(i.createdAfter + "Z") &&
            Date.parse(i.createdBefore + "Z") - Date.parse(i.createdAfter + "Z") <= 366 * 86400000,
        ),
      output: z.object({
        surveyId: id,
        page: z.int(),
        perPage: z.int(),
        returnedResponses: z.int(),
        totalMatchingResponses: z.int().optional(),
        nextPage: z.int().nullable(),
        pageLimitReached: z.boolean(),
        scope: z.literal("returned-page-only"),
        questions: z.array(summary).max(50),
      }),
      example: {
        createdAfter: "2025-01-01T00:00:00",
        createdBefore: "2025-01-31T23:59:59",
        page: 1,
        perPage: 25,
        status: "completed",
      },
      errors,
      async run(c) {
        const i = c.input,
          o = c.options,
          s = await getSurvey(c, o);
        const qs = o.questionIds.map((id) =>
          s.pages.flatMap((p) => p.questions).find((q) => q.id === id),
        );
        if (qs.some((q) => !q || !["single_choice", "multiple_choice"].includes(q.family)))
          throw new ServiceError(
            400,
            "surveymonkey-unsupported-question",
            "Only selected single/multiple-choice questions support this privacy-preserving page summary",
            { upstream: "may-have-been-sent" },
          );
        const q = new URLSearchParams({
          start_created_at: i.createdAfter,
          end_created_at: i.createdBefore,
          page: String(i.page),
          per_page: String(i.perPage),
          status: i.status,
          simple: "false",
        });
        const p = parse(
          z.object({
            data: z
              .array(
                z.object({
                  id,
                  survey_id: id.optional(),
                  response_status: z.string().optional(),
                  pages: z.array(
                    z.object({
                      id: wireId,
                      questions: z.array(
                        z.object({
                          id: wireId,
                          answers: z.array(z.object({ choice_id: wireId.optional() })),
                        }),
                      ),
                    }),
                  ),
                }),
              )
              .max(i.perPage),
            page: z.int(),
            per_page: z.int(),
            total: z.int().nonnegative().optional(),
            links: z.object({ next: z.string().optional() }).optional(),
          }),
          await readProviderJson(
            await c.upstream.request({
              host,
              path: `/surveys/${o.surveyId}/responses/bulk?${q}`,
              method: "GET",
              headers: [["accept", "application/json"]],
            }),
          ),
        );
        if (
          p.page !== i.page ||
          p.per_page !== i.perPage ||
          new Set(p.data.map((r) => r.id)).size !== p.data.length ||
          p.data.some(
            (r) =>
              (r.survey_id && r.survey_id !== o.surveyId) ||
              (r.response_status && r.response_status !== i.status),
          )
        )
          invalid();
        const summaries = qs.map((q) => ({
          questionId: q!.id,
          responsesWithChoice: 0,
          omittedAnswerCount: 0,
          choiceCounts: (q!.answers?.choices ?? []).map((ch) => ({ choiceId: ch.id, count: 0 })),
        }));
        for (const r of p.data) {
          const answers = r.pages.flatMap((p) => p.questions);
          for (const s of summaries) {
            const matches = answers.filter((a) => String(a.id) === s.questionId);
            if (matches.length > 1) invalid();
            const selected = new Set(
              matches[0]?.answers.flatMap((a) =>
                a.choice_id !== undefined ? [String(a.choice_id)] : [],
              ) ?? [],
            );
            if ([...selected].some((id) => !s.choiceCounts.some((c) => c.choiceId === id)))
              invalid();
            s.omittedAnswerCount +=
              matches[0]?.answers.filter((a) => a.choice_id === undefined).length ?? 0;
            if (selected.size) s.responsesWithChoice++;
            for (const choice of s.choiceCounts) if (selected.has(choice.choiceId)) choice.count++;
          }
        }
        const more = !!p.links?.next;
        return {
          surveyId: o.surveyId,
          page: p.page,
          perPage: p.per_page,
          returnedResponses: p.data.length,
          ...(p.total !== undefined ? { totalMatchingResponses: p.total } : {}),
          nextPage: more && i.page < 1000 ? i.page + 1 : null,
          pageLimitReached: more && i.page === 1000,
          scope: "returned-page-only" as const,
          questions: summaries.map((summary) => ({
            ...summary,
            responsesWithChoice:
              summary.responsesWithChoice > 0 && summary.responsesWithChoice < o.minimumCellCount
                ? null
                : summary.responsesWithChoice,
            omittedAnswerCount:
              summary.omittedAnswerCount > 0 && summary.omittedAnswerCount < o.minimumCellCount
                ? null
                : summary.omittedAnswerCount,
            choiceCounts: summary.choiceCounts.map((choice) => ({
              ...choice,
              count: choice.count > 0 && choice.count < o.minimumCellCount ? null : choice.count,
            })),
          })),
        };
      },
    }),
  ],
};
