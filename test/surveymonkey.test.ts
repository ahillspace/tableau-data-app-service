import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { surveymonkeyProvider as provider } from "../src/extensions/surveymonkey/operations.ts";

const options = { surveyId: "1234", questionIds: ["10"], minimumCellCount: 1 };
const survey = {
  id: "1234",
  title: "Fixture",
  response_count: 50,
  pages: [
    {
      id: "1",
      questions: [
        {
          id: "10",
          family: "multiple_choice",
          subtype: "vertical",
          headings: [{ heading: "Choose" }],
          answers: {
            choices: [
              { id: "100", text: "Yes" },
              { id: "101", text: "No" },
            ],
          },
        },
        { id: "11", family: "open_ended", subtype: "single", headings: [{ heading: "omit-this" }] },
      ],
    },
  ],
  collect_url: "omit-this",
};
const page = {
  data: [
    {
      id: "123",
      survey_id: "1234",
      response_status: "completed",
      ip_address: "omit-this",
      recipient_id: "omit-this",
      custom_variables: { private: "omit-this" },
      pages: [
        {
          id: 1,
          questions: [
            {
              id: 10,
              answers: [
                { choice_id: 100 },
                { choice_id: "100" },
                { text: "omit-this", other_id: 200 },
              ],
            },
          ],
        },
      ],
    },
  ],
  page: 1,
  per_page: 25,
  total: 50,
  links: { next: "https://api.surveymonkey.com/v3/surveys/1234/responses/bulk?page=2" },
};
async function call(
  n: number,
  bodies: unknown[],
  input: unknown = provider.operations[n]!.example,
  status = 200,
  override: unknown = options,
) {
  const op = provider.operations[n]!;
  const requests: ProviderRequest[] = [];
  const out = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(override),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return {
          status,
          headers: [],
          body: Readable.from([JSON.stringify(bodies[requests.length - 1])]),
        };
      },
    },
  });
  return { requests, output: op.output.parse(out) as Record<string, unknown> };
}
test("SurveyMonkey static Bearer template/discovery projects fixed question/choice metadata", async () => {
  new Extensions({ providerPackages: [provider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/surveymonkey.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.equal(t.definition.credentialPlacement.kind, "bearer");
  const p = await call(0, [survey]);
  assert.equal(p.requests[0]!.path, "/surveys/1234/details");
  assert.equal(p.output.responseCount, 50);
  assert.ok(!JSON.stringify(p.output).includes("omit-this"));
});
test("SurveyMonkey preflight and UTC/date/page wire filters yield page-only unique choice counts, never respondent text/IDs", async () => {
  const p = await call(1, [survey, page]);
  assert.equal(p.requests.length, 2);
  const q = new URL(p.requests[1]!.path, "https://api.surveymonkey.com").searchParams;
  assert.equal(q.get("start_created_at"), "2025-01-01T00:00:00");
  assert.equal(q.get("simple"), "false");
  assert.equal(q.get("status"), "completed");
  assert.equal(p.output.scope, "returned-page-only");
  assert.equal(p.output.nextPage, 2);
  const suppressed = await call(1, [survey, page], undefined, 200, {
    ...options,
    minimumCellCount: 5,
  });
  assert.equal(
    (suppressed.output.questions as { choiceCounts: { count: number | null }[] }[])[0]!
      .choiceCounts[0]!.count,
    null,
  );

  assert.deepEqual(p.output.questions, [
    {
      questionId: "10",
      responsesWithChoice: 1,
      omittedAnswerCount: 1,
      choiceCounts: [
        { choiceId: "100", count: 1 },
        { choiceId: "101", count: 0 },
      ],
    },
  ]);
  assert.ok(!JSON.stringify(p.output).includes("omit-this"));
  assert.ok(!JSON.stringify(p.output).includes("recipient"));
  assert.ok(!JSON.stringify(p.output).includes("https://"));
});
test("SurveyMonkey preflight prevents unsupported free-text summaries and rejects mixed identities/pages/unknown choices/status", async () => {
  await assert.rejects(
    call(1, [
      {
        ...survey,
        pages: [
          { id: "1", questions: [{ ...survey.pages[0]!.questions[0], family: "open_ended" }] },
        ],
      },
    ]),
    { code: "surveymonkey-unsupported-question" },
  );
  await assert.rejects(call(0, [{ ...survey, id: "999" }]), { code: "provider-invalid-response" });
  await assert.rejects(call(1, [survey, { ...page, page: 2 }]), {
    code: "provider-invalid-response",
  });
  await assert.rejects(
    call(1, [survey, { ...page, data: [{ ...page.data[0], survey_id: "999" }] }]),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(
    call(1, [
      survey,
      {
        ...page,
        data: [
          {
            id: "123",
            pages: [{ id: "1", questions: [{ id: "10", answers: [{ choice_id: "999" }] }] }],
          },
        ],
      },
    ]),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(call(0, [{}], undefined, 402), { code: "provider-http-error" });
  await assert.rejects(call(0, [{}], undefined, 429), { code: "provider-rate-limited" });
  assert.throws(() =>
    provider.operations[1]!.input.parse({
      ...(provider.operations[1]!.example as Record<string, unknown>),
      createdBefore: "2027-01-01T00:00:00",
    }),
  );
});
