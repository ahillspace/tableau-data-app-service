import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import { ZodError } from "zod";
import { validateDefinition } from "../src/connections/validation.ts";
import { mattermostProvider } from "../src/extensions/mattermost/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";

const teamId = "t".repeat(26),
  channelId = "c".repeat(26),
  postId = "p".repeat(26);
const channel = {
  id: channelId,
  team_id: teamId,
  type: "O",
  name: "reports",
  display_name: "Reports",
  create_at: 0,
  update_at: 0,
  delete_at: 0,
  header: "private",
  purpose: "private",
};
const post = {
  id: postId,
  channel_id: channelId,
  create_at: 1,
  update_at: 1,
  edit_at: 0,
  delete_at: 0,
  root_id: "",
  type: "",
  message: "private",
  user_id: "private",
  props: { secret: "private" },
};
async function run(
  kind: string,
  input: object = {},
  opts: object = {},
  body: unknown = { order: [postId], posts: { [postId]: post } },
  c: unknown = channel,
  status = 200,
  requests: ProviderRequest[] = [],
) {
  const op = mattermostProvider.operations.find((x) => x.name === `mattermost.${kind}`)!;
  const result = await op.run({
    input: op.input.parse(input),
    options: op.options.parse({ server: "https://tenant.invalid", teamId, channelId, ...opts }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        requests.push(r);
        return {
          status: requests.length === 1 ? 200 : status,
          headers: [],
          body: Readable.from([JSON.stringify(requests.length === 1 ? c : body)]),
        };
      },
    },
  });
  return { result: result as any, requests };
}
test("Mattermost binds channel/team before metadata paging and projects private fields", async () => {
  const r = await run("posts.list", { page: 2, per_page: 1 });
  assert.equal(r.requests[1]!.host, "https://tenant.invalid/api/v4");
  assert.equal(r.requests[1]!.path, `/channels/${channelId}/posts?page=2&per_page=1`);
  assert.equal(r.result.nextPage, 3);
  assert.doesNotMatch(JSON.stringify(r.result), /private|message|user_id|props/);
  await assert.rejects(
    run(
      "posts.list",
      {},
      {},
      { order: [postId], posts: { [postId]: { ...post, channel_id: teamId } } },
    ),
  );
  await assert.rejects(run("posts.list", {}, {}, undefined, { ...channel, team_id: channelId }));
  await assert.rejects(run("posts.list", {}, {}, { order: [postId], posts: {} }));
});
test("Mattermost report delivery rejects mentions and requires opt-in; no rich fields", async () => {
  await assert.rejects(run("report.send", { text: "report" }));
  await assert.rejects(run("report.send", { text: "@all report" }, { allowDelivery: true }));
  const r = await run(
    "report.send",
    { text: "Report ready." },
    { allowDelivery: true },
    post,
    channel,
    201,
  );
  assert.equal(r.requests[1]!.path, "/posts?silent=true&set_online=false");
  assert.deepEqual(JSON.parse(String(r.requests[1]!.body)), {
    channel_id: channelId,
    message: "Report ready.",
  });
  assert.equal(r.result.httpStatus, 201);
  assert.doesNotMatch(JSON.stringify(r.result), /private/);
  await assert.rejects(
    run(
      "report.send",
      { text: "report" },
      { allowDelivery: true },
      { message: "private" },
      channel,
      403,
    ),
  );
});
test("Mattermost preset uses sealed Bearer and exact operator origins", () => {
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/mattermost.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    validateDefinition({ ...t.definition, id: t.id }, { siteIds: new Set() }).errors,
    [],
  );
  assert.deepEqual(t.definition.apiHosts, ["https://tenant.invalid/api/v4"]);
  assert.equal(t.definition.credentialPlacement.kind, "bearer");
  const op = mattermostProvider.operations[1]!;
  for (const server of [
    "bad",
    "http://tenant.invalid",
    "https://user:password@tenant.invalid",
    "https://tenant.invalid/api/v4",
    "https://tenant.invalid/",
  ])
    assert.equal(op.options.safeParse({ server, teamId, channelId }).success, false);
  assert.equal(op.input.safeParse({ per_page: 101 }).success, false);
});

test("Mattermost reports local traversal truncation without an unusable page", async () => {
  for (const page of [9999, 10000]) {
    const { result } = await run("posts.list", { page, per_page: 1 });
    assert.equal(result.limitReached, page === 10000);
    assert.equal(result.nextPage, page === 10000 ? null : 10000);
    if (result.nextPage !== null)
      assert.ok(
        mattermostProvider.operations
          .find((operation) => operation.name === "mattermost.posts.list")!
          .input.safeParse({ page: result.nextPage, per_page: 1 }).success,
      );
  }
});

test("Mattermost ordered replies retain paging when the map includes older thread context", async () => {
  const rootId = "r".repeat(26);
  const root = { ...post, id: rootId, create_at: 0 };
  const reply = { ...post, root_id: rootId };
  const body = { order: [postId], posts: { [postId]: reply, [rootId]: root } };
  const { result, requests } = await run("posts.list", { page: 2, per_page: 1 }, {}, body);
  assert.equal(result.nextPage, 3);
  assert.equal(result.posts.length, 1);
  assert.equal(result.posts[0].id, postId);
  assert.equal(result.posts[0].root_id, rootId);
  assert.doesNotMatch(JSON.stringify(result), /private|message|user_id|props/);
  assert.equal(requests.length, 2);
  await assert.rejects(
    run("posts.list", { per_page: 1 }, {}, { ...body, order: [postId, rootId] }),
  );
  await assert.rejects(
    run("posts.list", { per_page: 1 }, {}, { ...body, order: [postId, postId] }),
  );
  await assert.rejects(
    run(
      "posts.list",
      { per_page: 1 },
      {},
      { ...body, posts: { [postId]: reply, [rootId]: { ...root, channel_id: teamId } } },
    ),
  );
});

test("Mattermost mention text fails input validation before any request with delivery enabled", async () => {
  for (const text of ["@all report", "Report for @person", "@channel report"]) {
    const requests: ProviderRequest[] = [];
    await assert.rejects(
      run("report.send", { text }, { allowDelivery: true }, post, channel, 201, requests),
      (error) =>
        error instanceof ZodError && error.issues.some((issue) => issue.path.join(".") === "text"),
    );
    assert.deepEqual(requests, []);
  }
  const requests: ProviderRequest[] = [];
  await assert.rejects(
    run("report.send", { text: "Report ready." }, {}, post, channel, 201, requests),
    { code: "mattermost-delivery-disabled" },
  );
  assert.deepEqual(requests, []);
  const delivered = await run(
    "report.send",
    { text: "Report ready." },
    { allowDelivery: true },
    post,
    channel,
    201,
  );
  assert.equal(delivered.result.httpStatus, 201);
  assert.deepEqual(
    delivered.requests.map((request) => request.method),
    ["GET", "POST"],
  );
  assert.equal(JSON.parse(String(delivered.requests[1]!.body)).message, "Report ready.");
});
