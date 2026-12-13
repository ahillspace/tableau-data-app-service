# Notion

The Notion package provides current-version data source queries, database/page/block reads and bounded page/block writes through Notion's native REST API.
The template connects an internal Notion connection token using the existing static Bearer credential engine.
It does not proxy Notion MCP, register an app, implement OAuth or host a webhook receiver.

## Connect and choose authority

Use the `notion-integration` catalog template, fill in its trusted-site audience and create the definition.
Submit the internal connection token through the existing write-only static credential setup.
The template defaults to shared ownership; its audience uses the connection's upstream content access.
Select personal ownership before creation if each viewer will supply a separate connection token instead.
Tokens stay sealed in the service and are never required in browser requests to Notion.
The sole allowed API base is `https://api.notion.com/v1`.

In Notion, explicitly grant the connection access to the required content and select its capabilities.
Reads require Read Content; page/block creation and append require Insert Content; updates require Update Content.
A valid token does not grant access to every workspace page or data source.
A 404 can mean either an absent object or content the connection cannot access.
The template's empty `scopes` array does not configure Notion's capabilities or content sharing.
See Notion's [authorization guide](https://developers.notion.com/guides/authorization/overview) and [connection capabilities](https://developers.notion.com/reference/capabilities).

## API version and the data model

Every named request sets `Notion-Version: 2026-03-11`, the version in the current official versioning examples.
The template itself does not inject that header into arbitrary native calls; native callers must send it explicitly.
The package follows the current model:

1. Retrieve a database container with `notion.databases.get`.
2. Choose the intended entry in its `data_sources` array.
3. Retrieve that data source's schema or query its rows with the explicit data source ID.

A database ID is not substituted for a data source ID, and the package does not select a source implicitly when a database contains several.
There is no legacy `/databases/{id}/query` helper under this API version.
Page properties belong to the page; its body content is represented by blocks and block children.
Use returned UUID identifiers rather than parsing human-facing Notion URLs.
See [versioning](https://developers.notion.com/reference/versioning), [database retrieval](https://developers.notion.com/reference/retrieve-database) and [data source queries](https://developers.notion.com/reference/query-a-data-source).

The 2026 version replaces append's old `after` parameter with a structured `position` object and replaces the legacy `archived` field with `in_trash` in page/block request and response contracts.
The named content writes use the new position contract and do not expose trash, restore, delete or move operations.
See the [2026 upgrade guide](https://developers.notion.com/guides/get-started/upgrade-guide-2026-03-11).

## Named workflows

Operators attach selected operations with contract major `1`, enabled state and empty options through the existing operation bindings.
The installed package exports `notionProvider`.
The browser uses the existing service SDK:

```ts
const database = await service.capability("my-notion", "notion.databases.get", {
  database_id: "00000000-0000-4000-8000-000000000001",
});
// Choose an actual database.data_sources entry, then query its returned ID.
const listing = await service.capability("my-notion", "notion.data-sources.query", {
  data_source_id: "00000000-0000-4000-8000-000000000002",
  page_size: 25,
  filter: { property: "Status", status: { equals: "Done" } },
});
```

The definition and UUIDs above are illustrative; use actual accessible objects from your Notion connection.

| Operation | Input and behavior |
| --- | --- |
| `notion.search` | Optional title `query`, object filter (`page` or `data_source`), last-edited sort and pagination. Searches accessible titles, not arbitrary page-body text or a complete workspace inventory. |
| `notion.databases.get` | Required `database_id`; retrieves container metadata and its data source identities. |
| `notion.data-sources.get` | Required `data_source_id`; retrieves schema/metadata. |
| `notion.data-sources.query` | Required `data_source_id`; native structured `filter` and `sorts`, pagination, optional `result_type`, `archive_status` and `filter_properties`. |
| `notion.pages.get` | Required `page_id`; optional `filter_properties`; retrieves metadata and property values, not body blocks. |
| `notion.pages.properties.get` | Required `page_id` and already URL-encoded `property_id`; returns a scalar property item or one property-item list page. |
| `notion.blocks.get` | Required `block_id`; retrieves one block and its type-specific content. |
| `notion.blocks.children.list` | Required `block_id` and pagination; returns one direct-child page without recursion. |
| `notion.pages.create` | Explicit page or data source `parent`, required `properties`, optional simple text `children`; creates one page. |
| `notion.pages.update` | Required `page_id` and nonempty `properties`; updates properties only. |
| `notion.blocks.children.append` | Required `block_id`, 1-100 simple text `children`, optional current-version `position`. |
| `notion.blocks.update` | Required `block_id` and typed `content`; replaces supported block content without changing its type. |

Reads retain Notion's native object or list envelope and additive response fields.
Query filters and property-value objects use Notion's structured JSON contract; Notion validates schema-dependent property names, types and filter semantics.
Top-level operation inputs reject unknown transport or credential fields.
Record-ID inputs accept canonical UUIDs or 32 hexadecimal characters; selectors are never fuzzy.

## Pagination and content completeness

List operations return one page and default to 25 items, with a named-operation range of 1-100.
If `has_more` is true, pass `next_cursor` unchanged as `start_cursor` for the next call.
Cursors are opaque strings; the package does not parse their contents, constrain their format or manufacture a continuation URL.
Data source queries and page retrieval encode each `filter_properties` selector as a repeated query parameter.

Page retrieval can omit references in large property values, so use `notion.pages.properties.get` to finish paginated title, rich-text, people or relation values.
Pass the property ID exactly as URL-encoded by Notion; the helper avoids double encoding it and rejects raw path separators or dot-segment inputs.
Blocks with `has_children` require further child-list reads for complete content.
The package does not automatically recurse, drain cursors or download external/signed file URLs returned inside content.
Sources: [pagination](https://developers.notion.com/reference/pagination), [property retrieval](https://developers.notion.com/reference/retrieve-a-page-property) and [block children](https://developers.notion.com/reference/get-block-children).

## Bounded writes and recovery

The named writes support paragraphs, headings 1-3, bulleted/numbered list items and to-do blocks containing simple text rich-text entries.
They accept at most 100 children per create/append request, at most 100 rich-text entries per supported block and at most 2000 characters per text entry.
No nested block tree or arbitrary file upload is hidden inside the helper.
Page property writes allow at most 100 property names, and each serialized JSON business body is capped at 500000 bytes before a request is sent.
Properties must match the target data source's schema; a page-parent create can supply its title property.

Append positioning accepts `{ type: "start" }`, `{ type: "end" }` or `{ type: "after_block", after_block: { id } }`.
Omitting position uses Notion's default end placement.
Updating a block replaces the supplied supported content; it does not convert an existing block into another type.
For additional block types, annotations, templates, Markdown, files or other native write capabilities, use native routing with the correct current provider contract.
See [create a page](https://developers.notion.com/reference/post-page), [append children](https://developers.notion.com/reference/patch-block-children), [update a block](https://developers.notion.com/reference/update-a-block) and [request limits](https://developers.notion.com/reference/request-limits).

Each named workflow sends exactly one business request and never retries it.
If a create/append request loses its response, inspect the parent before submitting again because the remote mutation may already have succeeded.
A successful transport response does not establish that an entire multi-page read or recursive content export is complete.

## Errors and native access

HTTP 429 raises `notion-rate-limited` with a valid `Retry-After` delay when present.
HTTP 529 with `service_overload` raises `notion-service-overload` and retains a valid `Retry-After` delay so the app can wait before a later request.
Documented provider error codes become stable safe codes such as `notion-object-not-found`, `notion-restricted-resource` and `notion-validation-error`; arbitrary upstream message text is not exposed in those errors.
Other HTTP failures, invalid JSON/envelopes and responses above the shared 8 MiB named-response limit fail explicitly.
Redirects are not followed.
Notion's rate budgets can depend on the connection, workspace plan and endpoint; no fixed throughput promise or automatic scheduler is implemented here.
See [status codes](https://developers.notion.com/reference/status-codes) and [rate limits](https://developers.notion.com/reference/request-limits).

```ts
const response = await service.fetch("my-notion", "/pages/the-page-uuid", {
  headers: { "Notion-Version": "2026-03-11" },
});
```

Native responses preserve Notion's original status, headers and body.
The service places the saved Bearer token and confines destinations to the saved API base.
A returned Notion file URL does not authorize sending that token to another host.

## Verification

`node --test test/notion.test.ts` runs 22 synthetic tests through the actual package registry and validated template.
It checks all 12 method/path/version contracts, cursor and filter serialization, repeated selectors, encoded property IDs, scalar/list property responses, new append positioning, pre-request write bounds, provider failure/rate hints, secret-free errors and absence of retries.
`npm run typecheck` and targeted Biome checks passed for this addition.
The query, create-page and append example bodies were also checked against the current official embedded OpenAPI schemas with a temporary JSON Schema validator outside the repository.
No live Notion credentials, private content reads, real page/block writes, paid calls or deployment were used.
The synthetic checks establish local contracts; integration sharing, workspace capability enforcement and live mutation acceptance remain untested.
