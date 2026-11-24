# Trello project reporting

The `trello` package provides six read operations for member board discovery, fixed-board metadata, lists, cards and activity.
It does not create cards, comments, webhooks, exports or tokens.
Each invocation makes one upstream GET with no automatic retry or hidden fanout.

## Seal both authentication values together

Trello's API key and user token are not a single Bearer token.
The vendor explicitly supports this header in its [authorization guide](https://developer.atlassian.com/cloud/trello/guides/rest-api/authorization/):

```text
Authorization: OAuth oauth_consumer_key="API_KEY", oauth_token="USER_TOKEN"
```

The `trello` template uses the existing static header placement with prefix `OAuth `.
Install one sealed token credential whose value is the two quoted parameters only:

```ts
// Run only in authorized credential setup; obtain these values separately.
await service.setCredential("trello", {
  kind: "token",
  value: `oauth_consumer_key="${apiKey}", oauth_token="${userToken}"`,
});
```

Use real vendor-issued alphanumeric key/token values, never arbitrary unescaped header text.
Do not persist them in app source, definitions, binding options, URLs, fixtures or logs.
The whole combined value is sealed by the normal credential store; the provider does not parse it or expose its components.
The template's exact API base is `https://api.trello.com/1`.
No query-string `key` or `token` is added by named operations.

Obtain the API key for the intended Power-Up and have the user authorize a read-scoped user token through Trello's supported authorization flow outside this package.
This is a pre-issued credential integration, not an implementation of OAuth1 signing, an automated authorization popup, OAuth2 exchange or renewal.
Expired/revoked tokens require replacing the sealed credential.
The template defaults to personal ownership and follows that user's actual board permissions.
A deliberately shared definition uses one authorized user for its configured audience, not each viewer's Trello identity.
The empty OAuth scopes array does not change the user token's actual scope or access.

## Operations

| Operation | Request and scope |
| --- | --- |
| `trello.boards.list` | GET `/members/me/boards`, compact fields and open/closed/all filter. |
| `trello.boards.get` | GET one fixed board's metadata. |
| `trello.lists.list` | GET the fixed board's list identities and position. |
| `trello.cards.list` | GET the fixed board's filtered cards with bounded limit and optional before ID. |
| `trello.cards.get` | GET one card's reporting fields and verify its returned board identity. |
| `trello.actions.list` | GET one fixed board's activity page with before-ID pagination. |

Board discovery uses `options: {}`.
All other bindings fix a 24-character lowercase `options.boardId` from discovery.
Card get additionally accepts a card ID but rejects a moved/foreign-board result rather than returning another board's reporting data.
The actual upstream credential remains the authority; these binding checks do not grant board access.

Fields are explicitly selected and projected.
Cards return identity/name, list/board IDs, open/closed/due/start/completion/activity facts, member IDs, labels and position.
They exclude descriptions, attachment URLs, image covers, plugin data and arbitrary embedded resources.
Activity returns event IDs/types/dates and compact card/list identity transitions, omitting comment bodies and member profiles.
The package is an inventory/reporting contract, not a full-fidelity Trello JSON export.
See the official [boards](https://developer.atlassian.com/cloud/trello/rest/api-group-boards/), [members](https://developer.atlassian.com/cloud/trello/rest/api-group-members/) and [cards](https://developer.atlassian.com/cloud/trello/rest/api-group-cards/) references.

## Reporting recipe and paging

Attach `trello.cards.list` and `trello.lists.list` to a definition such as `trello` using the same fixed board ID.
Then call the existing SDK:

```ts
const lists = await service.capability("trello", "trello.lists.list", { filter: "open" });
const page = await service.capability("trello", "trello.cards.list", {
  filter: "open", limit: 100,
});
renderBoardReport(lists, page);
```

Card/activity limits are locally bounded to 1-1,000, default 100.
Trello's [paging guide](https://developer.atlassian.com/cloud/trello/guides/rest-api/api-introduction/) describes before/since creation-time windows and Mongo IDs as date boundaries; these are not numerical offset pages.
Card `before` accepts a prior card ID as a creation-time boundary.
`limitReached` says only that the requested bound was reached, not that a complete board export or a guaranteed next card cursor exists.
Do not derive a complete inventory from board display position or treat a short bounded window as a snapshot.
Member board/list methods have no invented page cursor.

Activity pages return `nextBefore` as the last action ID when a full page was received.
Pass it as `before` with the same board and limit; a short/empty page ends that scan.
A full final page can require one additional empty read.
Concurrent board edits and upstream retention/access can affect historical coverage.
Use native `service.fetch` for other documented resources and separately reviewed export requirements on the same configured API base.
The package does not follow returned URLs or synthesize attachments/exports.
HTTP429, authorization failures, malformed/oversized JSON and invalid identities fail with normalized errors; there is no key/token fallback or retry.

## Verification

Four synthetic tests exercise the real sealed credential schema and exact compound header placement, all six request routes, compact projections, action paging, moved-card rejection and one-request HTTP429 behavior.
Biome and TypeScript pass locally.
No user token, private board, live card or write was accessed.
These tests establish wire contracts and local boundaries, not live token consent, export completeness or a rendered Trello board.
