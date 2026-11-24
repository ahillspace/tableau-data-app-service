import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import test from "node:test";
import { Extensions } from "../src/connections/extensions.ts";
import { placeCredential } from "../src/connections/placement.ts";
import { credentialSchema, definitionTemplateSchema } from "../src/connections/validation.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { trelloProvider } from "../src/extensions/trello/operations.ts";

const boardId = "5abbe4b7ddc1b351ef961414",
  listId = "5abbe4b7ddc1b351ef961415",
  cardId = "5abbe4b7ddc1b351ef961416";
const op = (name: string) => {
  const o = trelloProvider.operations.find((v) => v.name === name);
  assert.ok(o);
  return o;
};
async function invoke(
  name: string,
  input: unknown,
  value: unknown,
  capture?: (r: ProviderRequest) => void,
  status = 200,
) {
  const o = op(name);
  return o.run({
    input: o.input.parse(input),
    options: o.options.parse(name === "trello.boards.list" ? {} : { boardId }),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        capture?.(r);
        return { status, headers: [], body: Readable.from([JSON.stringify(value)]) };
      },
    },
  });
}
test("Trello uses one sealed OAuth parameter header containing key and token, without secret options", () => {
  new Extensions({ providerPackages: [trelloProvider] });
  const t = JSON.parse(
    readFileSync(new URL("../src/catalog/templates/trello.json", import.meta.url), "utf8"),
  );
  assert.ok(definitionTemplateSchema.safeParse(t.definition).success);
  const credential = {
    kind: "token",
    value: 'oauth_consumer_key="fixture-key", oauth_token="fixture-token"',
  } as const;
  assert.ok(credentialSchema.safeParse(credential).success);
  const r = { target: "/members/me/boards", headers: [] as [string, string][] };
  placeCredential(r, t.definition.credentialPlacement, { input: credential });
  assert.deepEqual(r.headers, [
    ["Authorization", 'OAuth oauth_consumer_key="fixture-key", oauth_token="fixture-token"'],
  ]);
  assert.ok(!r.target.includes("key="));
  assert.equal(
    op("trello.cards.list").options.safeParse({ boardId, apiKey: "secret" }).success,
    false,
  );
});
test("Trello six reporting reads use fixed projected routes and board identity checks", async () => {
  const requests: ProviderRequest[] = [];
  const capture = (r: ProviderRequest) => requests.push(r);
  const board = { id: boardId, name: "Roadmap", closed: false, url: "private" };
  await invoke("trello.boards.list", {}, [board], capture);
  const detail = await invoke("trello.boards.get", {}, board, capture);
  assert.ok(!JSON.stringify(detail).includes("private"));
  await invoke(
    "trello.lists.list",
    {},
    [{ id: listId, name: "Doing", idBoard: boardId, closed: false }],
    capture,
  );
  const card = {
    id: cardId,
    name: "Ship",
    idBoard: boardId,
    idList: listId,
    closed: false,
    due: null,
    desc: "private",
    attachments: [{ url: "private" }],
  };
  await invoke("trello.cards.list", { limit: 1 }, [card], capture);
  await invoke("trello.cards.get", { cardId }, card, capture);
  const activity = await invoke(
    "trello.actions.list",
    { limit: 1 },
    [
      {
        id: cardId,
        type: "commentCard",
        date: "2026-11-24T00:00:00Z",
        data: { text: "private comment", card: { id: cardId, name: "Ship" } },
        memberCreator: { email: "private" },
      },
    ],
    capture,
  );
  assert.equal((activity as { nextBefore: string }).nextBefore, cardId);
  assert.ok(!JSON.stringify(activity).includes("private"));
  assert.equal(requests.length, 6);
  assert.ok(requests.every((r) => r.method === "GET" && r.host === "https://api.trello.com/1"));
  assert.ok(requests[3]!.path.startsWith(`/boards/${boardId}/cards/open?`));
  assert.ok(requests.every((r) => !/[?&](?:key|token)=/.test(r.path)));
});
test("Trello board/card movement and malformed pages fail instead of leaking another board", async () => {
  await assert.rejects(
    invoke(
      "trello.cards.get",
      { cardId },
      { id: cardId, name: "Moved", idBoard: listId, idList: listId, closed: false },
    ),
    { code: "provider-invalid-response" },
  );
  await assert.rejects(invoke("trello.cards.list", {}, { cards: [] }), {
    code: "provider-invalid-response",
  });
  assert.equal(op("trello.cards.get").input.safeParse({ cardId: "../tokens" }).success, false);
});
test("Trello rate limits are one request with no token fallback or retry", async () => {
  let calls = 0;
  await assert.rejects(
    invoke("trello.boards.list", {}, { error: "private" }, () => calls++, 429),
    { code: "provider-rate-limited" },
  );
  assert.equal(calls, 1);
});
