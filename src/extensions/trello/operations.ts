import { z } from "zod";
import { ServiceError } from "../../platform/errors.ts";
import { readProviderJson } from "../http-json.ts";
import { defineOperation, type ProviderPackage } from "../provider.ts";

const host = "https://api.trello.com/1";
const empty = z.strictObject({});
const id = z.string().regex(/^[0-9a-f]{24}$/);
const options = z.strictObject({ boardId: id });
const filter = z.enum(["open", "closed", "all"]).default("open");
const board = z.object({
  id,
  name: z.string(),
  closed: z.boolean(),
  idOrganization: z.string().nullish(),
  dateLastActivity: z.string().optional(),
});
const list = z.object({
  id,
  name: z.string(),
  closed: z.boolean(),
  idBoard: id,
  pos: z.number().optional(),
});
const card = z.object({
  id,
  name: z.string(),
  idBoard: id,
  idList: id,
  closed: z.boolean(),
  due: z.string().nullish(),
  start: z.string().nullish(),
  dueComplete: z.boolean().optional(),
  dateLastActivity: z.string().optional(),
  idMembers: z.array(id).optional(),
  labels: z
    .array(z.object({ id: z.string(), name: z.string(), color: z.string().nullish() }))
    .optional(),
  pos: z.number().optional(),
});
const cardFields =
  "name,idBoard,idList,closed,due,start,dueComplete,dateLastActivity,idMembers,labels,pos";
const action = z.object({
  id,
  type: z.string(),
  date: z.string(),
  data: z
    .object({
      card: z.object({ id, name: z.string().optional() }).optional(),
      list: z.object({ id, name: z.string().optional() }).optional(),
      listBefore: z.object({ id, name: z.string().optional() }).optional(),
      listAfter: z.object({ id, name: z.string().optional() }).optional(),
    })
    .optional(),
});
function operation<I extends z.ZodType, O extends z.ZodType, W extends z.ZodType>(c: {
  name: string;
  description: string;
  input: I;
  options: W;
  output: O;
  example: z.JSONType;
  path(i: z.output<I>, o: z.output<W>): string;
  project?(v: unknown, i: z.output<I>, o: z.output<W>): unknown;
}) {
  return defineOperation({
    name: c.name,
    description: c.description,
    contractMajor: 1,
    requirements: { authentication: ["static"], connection: true, apiHosts: [host] },
    input: c.input,
    options: c.options,
    output: c.output,
    example: c.example,
    errors: [
      "provider-http-error",
      "provider-rate-limited",
      "provider-invalid-response",
      "provider-response-too-large",
    ],
    async run(context) {
      const v = await readProviderJson(
        await context.upstream.request({
          host,
          path: c.path(context.input, context.options),
          method: "GET",
          headers: [["accept", "application/json"]],
        }),
      );
      const p = c.output.safeParse(c.project ? c.project(v, context.input, context.options) : v);
      if (!p.success) throw invalid();
      return p.data as z.input<O>;
    },
  });
}
function invalid() {
  return new ServiceError(
    502,
    "provider-invalid-response",
    "Trello returned an unexpected response or board identity",
    { upstream: "may-have-been-sent" },
  );
}
const boardFields = "name,closed,idOrganization,dateLastActivity";
export const trelloProvider: ProviderPackage = {
  id: "trello",
  version: "1.0.0",
  apiMajor: 1,
  operations: [
    operation({
      name: "trello.boards.list",
      description: "Discover boards belonging to the authenticated member with compact fields.",
      input: z.strictObject({ filter }),
      options: empty,
      output: z.array(board),
      example: { filter: "open" },
      path: (i) =>
        `/members/me/boards?${new URLSearchParams({ filter: i.filter, fields: boardFields })}`,
    }),
    operation({
      name: "trello.boards.get",
      description: "Read metadata for the operator-bound board without URLs or email keys.",
      input: empty,
      options,
      output: board,
      example: {},
      path: (_, o) => `/boards/${o.boardId}?fields=${boardFields}`,
      project: (v, _, o) => {
        const p = board.safeParse(v);
        return p.success && p.data.id === o.boardId ? p.data : null;
      },
    }),
    operation({
      name: "trello.lists.list",
      description: "Read the configured board's list identities and ordering.",
      input: z.strictObject({ filter }),
      options,
      output: z.array(list),
      example: { filter: "open" },
      path: (i, o) =>
        `/boards/${o.boardId}/lists?${new URLSearchParams({ filter: i.filter, fields: "name,closed,idBoard,pos" })}`,
      project: (v, _, o) => {
        const p = z.array(list).safeParse(v);
        return p.success && p.data.every((x) => x.idBoard === o.boardId) ? p.data : null;
      },
    }),
    operation({
      name: "trello.cards.list",
      description:
        "Read one bounded board-card creation-time window; no implicit complete-inventory claim.",
      input: z.strictObject({
        filter,
        limit: z.int().min(1).max(1000).default(100),
        before: id.optional(),
      }),
      options,
      output: z.strictObject({ cards: z.array(card), limitReached: z.boolean() }),
      example: { filter: "open", limit: 100 },
      path: (i, o) =>
        `/boards/${o.boardId}/cards/${i.filter}?${new URLSearchParams({ fields: cardFields, limit: String(i.limit), ...(i.before === undefined ? {} : { before: i.before }) })}`,
      project: (v, i, o) => {
        const p = z.array(card).safeParse(v);
        return p.success && p.data.length <= i.limit && p.data.every((x) => x.idBoard === o.boardId)
          ? { cards: p.data, limitReached: p.data.length === i.limit }
          : null;
      },
    }),
    operation({
      name: "trello.cards.get",
      description:
        "Read one card's reporting fields and require that it still belongs to the configured board.",
      input: z.strictObject({ cardId: id }),
      options,
      output: card,
      example: { cardId: "5abbe4b7ddc1b351ef961414" },
      path: (i) => `/cards/${i.cardId}?fields=${cardFields}`,
      project: (v, i, o) => {
        const p = card.safeParse(v);
        return p.success && p.data.id === i.cardId && p.data.idBoard === o.boardId ? p.data : null;
      },
    }),
    operation({
      name: "trello.actions.list",
      description:
        "Read one activity page with bounded event identities and next-before ID, omitting comment bodies and member details.",
      input: z.strictObject({
        limit: z.int().min(1).max(1000).default(100),
        before: id.optional(),
      }),
      options,
      output: z.strictObject({ actions: z.array(action), nextBefore: id.nullable() }),
      example: { limit: 100 },
      path: (i, o) =>
        `/boards/${o.boardId}/actions?${new URLSearchParams({ filter: "all", limit: String(i.limit), fields: "id,type,date,data", memberCreator: "false", ...(i.before === undefined ? {} : { before: i.before }) })}`,
      project: (v, i) => {
        const p = z.array(action).safeParse(v);
        return p.success && p.data.length <= i.limit
          ? { actions: p.data, nextBefore: p.data.length === i.limit ? p.data.at(-1)!.id : null }
          : null;
      },
    }),
  ],
};
