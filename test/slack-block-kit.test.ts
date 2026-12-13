import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { templates } from "../src/catalog/index.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { blockKitResponse, blockKitResponsesSchema } from "../src/events/block-kit.ts";
import { verifyDelivery } from "../src/events/verification.ts";
import surfaces from "../src/extensions/slack/surfaces.json" with { type: "json" };
import { ServiceError } from "../src/platform/errors.ts";

const config = blockKitResponsesSchema.parse({
  appId: "A123EXAMPLE",
  teamIds: ["T123EXAMPLE"],
  menus: [
    {
      actionId: "reports",
      options: [
        { label: "Revenue", value: "money" },
        { label: "Support", value: "tickets" },
      ],
    },
  ],
  views: [
    {
      callbackId: "report",
      fields: [
        {
          blockId: "title",
          actionId: "name",
          kind: "text",
          minLength: 2,
          maxLength: 4,
          error: "Use 2-4 characters.",
        },
        {
          blockId: "category",
          actionId: "pick",
          kind: "choice",
          values: ["money", "tickets"],
          error: "Choose a category.",
        },
      ],
    },
  ],
});
const base = { api_app_id: config.appId, team: { id: config.teamIds[0] } };
function submission(text: unknown = "AB", choice: unknown = "money") {
  return {
    ...base,
    type: "view_submission",
    view: {
      callback_id: "report",
      state: {
        values: {
          title: { name: { type: "plain_text_input", value: text } },
          category: { pick: { type: "external_select", selected_option: { value: choice } } },
        },
      },
    },
  };
}
test("menu suggestions use only configured fixed labels and values, including empty and unknown matches", () => {
  for (const [value, expected] of [
    ["REV", [config.menus[0]?.options[0]]],
    ["TICK", [config.menus[0]?.options[1]]],
    ["", config.menus[0]?.options],
    ["missing", []],
  ] as const) {
    const result = blockKitResponse(config, {
      ...base,
      type: "block_suggestion",
      action_id: "reports",
      value,
      response_url: "https://secret.invalid",
      bot_access_token: "secret",
    });
    assert.deepEqual(JSON.parse(result?.body ?? ""), {
      options: expected?.map((option) => ({
        text: { type: "plain_text", text: option?.label },
        value: option?.value,
      })),
    });
  }
  assert.deepEqual(
    JSON.parse(
      blockKitResponse(config, {
        ...base,
        type: "block_suggestion",
        action_id: "unknown",
        value: "",
      })?.body ?? "",
    ),
    { options: [] },
  );
});
test("valid modal submits pass through; invalid/missing/wrong-kind fields return fixed block errors", () => {
  assert.equal(blockKitResponse(config, submission()), null);
  assert.equal(blockKitResponse(config, submission("😀😀")), null);
  for (const text of [null, "", "A", "ABCDE", 42]) {
    assert.deepEqual(JSON.parse(blockKitResponse(config, submission(text))?.body ?? ""), {
      response_action: "errors",
      errors: { title: "Use 2-4 characters." },
    });
  }
  const invalid = submission("A", "attacker-value");
  assert.deepEqual(JSON.parse(blockKitResponse(config, invalid)?.body ?? ""), {
    response_action: "errors",
    errors: { title: "Use 2-4 characters.", category: "Choose a category." },
  });
  assert.ok(!blockKitResponse(config, invalid)?.body.includes("attacker-value"));
  const missing = { ...base, type: "view_submission", view: { callback_id: "report" } };
  assert.equal(
    Object.keys(JSON.parse(blockKitResponse(config, missing)?.body ?? "").errors).length,
    2,
  );
  const wrong = submission();
  wrong.view.state.values.title.name.type = "rich_text_input";
  assert.ok(blockKitResponse(config, wrong));
});
test("exact app and workspace checks precede every response or pass-through", () => {
  for (const payload of [
    null,
    {},
    { ...base, api_app_id: "AOTHER" },
    { ...base, team: { id: "TOTHER" } },
    { ...base, team: null },
  ]) {
    assert.throws(
      () => blockKitResponse(config, payload),
      (error) => error instanceof ServiceError && error.status === 403,
    );
  }
  assert.equal(blockKitResponse(config, { ...base, type: "block_actions" }), null);
  assert.throws(
    () =>
      blockKitResponse(config, {
        ...base,
        type: "view_submission",
        view: { callback_id: "unknown" },
      }),
    (error) => error instanceof ServiceError && error.status === 400,
  );
  assert.throws(() =>
    blockKitResponse(config, {
      ...base,
      type: "block_suggestion",
      action_id: "reports",
      value: null,
    }),
  );
});
test("configuration rejects duplicate and unbounded IDs/options, validators and invalid text bounds", () => {
  const changes = [
    { teamIds: [...config.teamIds, ...config.teamIds] },
    { menus: [...config.menus, ...config.menus] },
    { views: [...config.views, ...config.views] },
    { menus: [{ actionId: "reports", options: Array(101).fill({ label: "A", value: "x" }) }] },
    {
      menus: [
        {
          actionId: "reports",
          options: [
            { label: "A", value: "x" },
            { label: "B", value: "x" },
          ],
        },
      ],
    },
    {
      views: [
        {
          callbackId: "report",
          fields: [
            { blockId: "b", actionId: "a", kind: "text", minLength: 5, maxLength: 2, error: "No" },
          ],
        },
      ],
    },
    {
      views: [
        { callbackId: "report", fields: [config.views[0]?.fields[0], config.views[0]?.fields[0]] },
      ],
    },
    { regex: "user supplied program" },
  ];
  for (const change of changes)
    assert.equal(blockKitResponsesSchema.safeParse({ ...config, ...change }).success, false);
});
test("combined template validates its finite responses and projects identifiers without state or search", () => {
  const template = JSON.parse(
    readFileSync(
      new URL("../src/catalog/templates/slack-interactive-reports.json", import.meta.url),
      "utf8",
    ),
  );
  const verification = template.definition.webhook.verification;
  assert.ok(blockKitResponsesSchema.safeParse(verification.form.blockKit).success);
  assert.equal(verification.timestamp.toleranceSeconds, 300);
  for (const path of Object.values(verification.form.fields) as string[][]) {
    assert.equal(
      path.some((segment) =>
        [
          "state",
          "value",
          "private_metadata",
          "response_url",
          "trigger_id",
          "bot_access_token",
        ].includes(segment),
      ),
      false,
    );
  }
});

test("100 suggestions remain bounded and prototype-shaped block IDs are validated as own state", () => {
  const bounded = blockKitResponsesSchema.parse({
    ...config,
    menus: [
      {
        actionId: "reports",
        options: Array.from({ length: 100 }, (_, index) => ({
          label: `Report ${index}`,
          value: `report_${index}`,
        })),
      },
    ],
  });
  assert.equal(
    JSON.parse(
      blockKitResponse(bounded, {
        ...base,
        type: "block_suggestion",
        action_id: "reports",
        value: "",
      })?.body ?? "",
    ).options.length,
    100,
  );
  const proto = blockKitResponsesSchema.parse({
    ...config,
    views: [
      {
        callbackId: "report",
        fields: [
          {
            blockId: "__proto__",
            actionId: "name",
            kind: "text",
            minLength: 1,
            maxLength: 4,
            error: "Required.",
          },
        ],
      },
    ],
  });
  const inherited = {
    ...base,
    type: "view_submission",
    view: {
      callback_id: "report",
      state: {
        values: Object.create({ __proto__: { name: { type: "plain_text_input", value: "AB" } } }),
      },
    },
  };
  assert.deepEqual(
    JSON.parse(blockKitResponse(proto, inherited)?.body ?? ""),
    JSON.parse('{"response_action":"errors","errors":{"__proto__":"Required."}}'),
  );
});

test("interactive report inventory covers every signed callback and its distinct acknowledgment", () => {
  const template = templates.find((entry) => entry.id === "slack-interactive-reports")!;
  const parsed = validateDefinition(
    { ...structuredClone(template.definition), id: template.id, audience: [] },
    { siteIds: new Set() },
  );
  assert.deepEqual(parsed.errors, []);
  assert.ok(parsed.definition);
  const webhook = parsed.definition.webhook!;
  assert.equal(webhook.verification.kind, "hmac");
  if (webhook.verification.kind !== "hmac") throw new Error("Expected Slack HMAC");
  const responses = webhook.verification.form!.blockKit!;
  const now = new Date();
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const secret = "synthetic-report-signing-secret";
  const deliver = (payload: Record<string, unknown>) => {
    const body = Buffer.from(
      new URLSearchParams({
        payload: JSON.stringify({
          api_app_id: responses.appId,
          team: { id: responses.teamIds[0] },
          user: { id: "U123EXAMPLE" },
          ...payload,
        }),
      }).toString(),
    );
    return verifyDelivery(
      webhook,
      {
        body,
        now,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-slack-request-timestamp": timestamp,
          "x-slack-signature": `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:`).update(body).digest("hex")}`,
        },
      },
      secret,
    );
  };
  const ordinary = ["block_actions", "shortcut", "message_action", "view_closed"];
  for (const type of ordinary) {
    const outcome = deliver({ type });
    assert.deepEqual(outcome.response, { status: 200 });
    assert.equal(outcome.events.length, 1);
    assert.equal(outcome.events[0]?.type, type);
    assert.equal(outcome.events[0]?.account, responses.teamIds[0]);
  }
  const menu = deliver({ type: "block_suggestion", action_id: "report_kind", value: "Weekly" });
  assert.deepEqual(menu.events, []);
  assert.deepEqual(JSON.parse(menu.response.body!), {
    options: [{ text: { type: "plain_text", text: "Weekly pipeline" }, value: "weekly_pipeline" }],
  });
  const submit = (title: string) =>
    deliver({
      type: "view_submission",
      view: {
        callback_id: "report_request",
        state: {
          values: {
            report_title: { title: { type: "plain_text_input", value: title } },
            report_category: {
              category: { type: "external_select", selected_option: { value: "weekly_pipeline" } },
            },
          },
        },
      },
    });
  const accepted = submit("Weekly report");
  assert.deepEqual(accepted.response, { status: 200 });
  assert.equal(accepted.events.length, 1);
  assert.equal(accepted.events[0]?.type, "view_submission");
  const rejected = submit("");
  assert.deepEqual(rejected.events, []);
  assert.deepEqual(JSON.parse(rejected.response.body!), {
    response_action: "errors",
    errors: { report_title: "Enter a report title between 1 and 100 characters." },
  });
  const advertised = surfaces.inbound.filter((entry) => entry.template === template.id);
  assert.deepEqual(
    advertised.map(({ type }) => type).sort(),
    [...ordinary, "block_suggestion", "view_submission"].sort(),
  );
  for (const entry of advertised) {
    assert.equal(entry.transport, "signed-form-json-parameter");
    assert.equal(
      entry.acknowledgment,
      entry.type === "block_suggestion"
        ? "fixed-filtered-options-200-no-event"
        : entry.type === "view_submission"
          ? "fixed-validation-errors-200-no-event-or-empty-200-projected-event"
          : "empty-200",
    );
  }
});
