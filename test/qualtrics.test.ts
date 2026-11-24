import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { definitionTemplateSchema } from "../src/connections/validation.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { qualtricsProvider as provider } from "../src/extensions/qualtrics/operations.ts";

const options = {
  apiBase: "https://iad1.qualtrics.com/API/v3",
  surveyId: "SV_12345678901",
  questionIds: ["QID1"],
  responseIds: ["R_12345678901"],
};
const meta = { httpStatus: "200 - OK", requestId: "fixture" };
const survey = {
  result: {
    id: options.surveyId,
    name: "Fixture",
    isActive: true,
    responseCounts: { auditable: 100, generated: 5, deleted: 2 },
    questions: {
      QID1: {
        questionText: "Choose",
        questionType: { type: "MC", selector: "SAVR" },
        choices: {
          "1": { choiceText: "Yes", recode: "1" },
          "2": { choiceText: "No", recode: "2" },
        },
      },
      QID2: { questionText: "omit-this", questionType: { type: "TE" } },
    },
    ownerId: "omit-this",
  },
  meta,
};
const response = {
  result: {
    responseId: "R_12345678901",
    values: {
      endDate: "2025-01-15T12:00:00Z",
      finished: 1,
      QID1: 1,
      QID1_TEXT: "omit-this",
      recipientEmail: "omit-this",
      ipAddress: "omit-this",
    },
    labels: { QID1: "omit-this" },
  },
  meta,
};
async function call(
  n: number,
  bodies: unknown[],
  input: unknown = provider.operations[n]!.example,
  statuses: number[] = [],
) {
  const op = provider.operations[n]!;
  const requests: ProviderRequest[] = [];
  const out = await op.run({
    input: op.input.parse(input),
    options: op.options.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        const index = requests.length - 1;
        return {
          status: statuses[index] ?? 200,
          headers: [],
          body: Readable.from([bodies[index] === undefined ? "" : JSON.stringify(bodies[index])]),
        };
      },
    },
  });
  return { requests, output: op.output.parse(out) as Record<string, unknown> };
}
test("Qualtrics template/discovery fixed survey/questions retain count semantics without respondent data", async () => {
  new Extensions({ providerPackages: [provider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/qualtrics.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  assert.deepEqual(t.definition.credentialPlacement, { kind: "header", name: "X-API-TOKEN" });
  const p = await call(0, [survey]);
  assert.equal(p.requests[0]!.path, "/surveys/SV_12345678901");
  assert.deepEqual(p.output.responseCounts, { auditable: 100, generated: 5, deleted: 2 });
  assert.ok(!JSON.stringify(p.output).includes("omit-this"));
  assert.equal((p.output.questions as unknown[]).length, 1);
});
test("Qualtrics allowlisted single-response GET preflights MC then locally bounds dates/coded answers, preserving pending", async () => {
  const p = await call(1, [survey, response]);
  assert.equal(p.requests.length, 2);
  assert.equal(p.requests[1]!.path, "/surveys/SV_12345678901/responses/R_12345678901");
  assert.deepEqual(p.output.answers, [{ questionId: "QID1", codes: [1] }]);
  assert.equal(p.output.included, true);
  const unanswered = await call(1, [
    survey,
    {
      ...response,
      result: { ...response.result, values: { ...response.result.values, QID1: [] } },
    },
  ]);
  assert.deepEqual(unanswered.output.unansweredQuestionIds, ["QID1"]);

  assert.ok(!JSON.stringify(p.output).includes("omit-this"));
  const out = await call(1, [survey, response], {
    ...(provider.operations[1]!.example as Record<string, unknown>),
    endDateFrom: "2024-01-01T00:00:00Z",
    endDateTo: "2024-01-31T00:00:00Z",
  });
  assert.equal(out.output.included, false);
  assert.deepEqual(out.output.answers, []);
  const pending = await call(1, [survey, undefined], undefined, [200, 202]);
  assert.equal(pending.output.availability, "pending");
  assert.deepEqual(pending.output.answers, []);
});
test("Qualtrics wrong identity/type, free text in coded value, auth/throttle/date violations fail explicitly", async () => {
  await assert.rejects(
    call(0, [{ ...survey, result: { ...survey.result, id: "SV_99999999999" } }]),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(
    call(1, [
      {
        ...survey,
        result: { ...survey.result, questions: { QID1: { questionType: { type: "TE" } } } },
      },
    ]),
    { code: "qualtrics-unsupported-question" },
  );
  await assert.rejects(
    call(1, [
      survey,
      {
        ...response,
        result: {
          ...response.result,
          values: { ...response.result.values, QID1: "private answer text" },
        },
      },
    ]),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(
    call(1, [], {
      ...(provider.operations[1]!.example as Record<string, unknown>),
      responseId: "R_99999999999",
    }),
    { code: "invalid-input" },
  );
  await assert.rejects(call(0, [{}], undefined, [401]), { code: "provider-http-error" });
  await assert.rejects(call(0, [{}], undefined, [429]), { code: "provider-rate-limited" });
  assert.throws(() =>
    provider.operations[1]!.input.parse({
      ...(provider.operations[1]!.example as Record<string, unknown>),
      endDateTo: "2027-01-01T00:00:00Z",
    }),
  );
});
