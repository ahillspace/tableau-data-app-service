# Trino fixed SELECT reports

`trinoProvider` exposes trino.statements.submit and trino.statements.page for the inline statement protocol.
Use `trino-basic` with a TLS/password-authenticated coordinator or `trino-bearer` with a coordinator configured to accept the supplied JWT.
Static credentials remain in the connection engine; this package does not issue JWTs, implement interactive OAuth redirects or refresh external tokens.
See [password authentication](https://trino.io/docs/current/security/password-file.html) and [JWT authentication](https://trino.io/docs/current/security/jwt.html).

Replace the reserved `https://tenant.invalid/v1` destination with one exact trusted HTTPS coordinator API base and bind identical apiBase options.
Optional fixed catalog/schema/user settings become X-Trino-Catalog, X-Trino-Schema and X-Trino-User headers.
Only configure a user consistent with the authenticated principal and server impersonation policy; this header is not a separate grant.
Time zone is explicitly UTC and the source is tdas-reporting.
No credential, session property, catalog, schema, user or arbitrary SQL can be supplied by app input.
Use a database identity restricted to the approved read-only reporting relations.

Reports use the shared generated SELECT contract: report ID, one-to-three-component relation path, selected simple identifiers, typed equality parameters and maxRows 1-10,000.
The builder emits a single SELECT, validates parameter names/types and escapes quoted strings.
Integer JSON numbers must be within the safe JSON number range of -9007199254740991 to 9007199254740991.
Integer numbers outside this range are rejected before submission to avoid changing the equality filter.
To submit an exact string such as `"9007199254740993"`, configure the report parameter with `type:"string"`.
A string value does not satisfy a parameter configured with `type:"number"`.
It accepts no raw SQL, joins, user functions, expressions, comments, multi-statements, DML or administrative statements.
Expose a reviewed read-only database view when a richer query is needed.
The quoted-identifier and scalar-literal subset is shared with Dremio; Trino's catalog/schema/table component limit is enforced separately.

Submit posts UTF-8 SQL text to `/statement` and returns one QueryResults page.
If nextUri is present, outcome pending requires another explicit page invocation.
Absence of nextUri establishes completion, even if stats.state still has a running-looking hint.
A QueryError produces failed, or partial-failed when the same page includes validated rows; safe code/name/type are retained while messages and failure stacks are omitted.
Already delivered earlier pages remain confirmed data, but they do not establish a complete successful report after a later failure.
See the [official REST protocol](https://trino.io/docs/current/develop/client-protocol.html).

Page input includes reportId, queryId, nextUri and the previously returned columns.
Carry the last nonempty columns array forward if a later response omits it.
Continuation must use the exact configured HTTPS origin, port and API prefix, match the confirmed query ID, and use the supported `/statement/queued/{id}/{slug}/{token}` or `/statement/executing/{id}/{slug}/{token}` route.
Query strings, fragments, user information, other query IDs, other hosts, encoded path separators and non-statement routes are rejected before requesting them.
The route allowlist was checked against upstream Trino 484 [queued](https://github.com/trinodb/trino/blob/484/core/trino-main/src/main/java/io/trino/dispatcher/QueuedStatementResource.java) and [executing](https://github.com/trinodb/trino/blob/484/core/trino-main/src/main/java/io/trino/server/protocol/ExecutingStatementResource.java) resources.
Next links returned by the provider undergo the same checks before being exposed.
An untrusted nextUri preserves that page's ID and rows with outcome unsupported, and returns no resumable link.
No response URL, infoUri, cancel URI or spooling download URL is followed automatically.

This is a bounded fixed-report client rather than a general JDBC replacement.
It does not advertise spooling encodings or session-changing capabilities.
Session/catalog/schema/authorization/transaction/prepared-statement update headers produce outcome unsupported and stop continuation; their values are not returned or copied into public options.
Generated SELECT reports should not require such session mutations.
Clusters requiring those features need a separately maintained stateful driver integration.
The fixed initial context is retained for subsequent page requests, and auth headers are always service-custodied.

Results accept at most 50 configured columns, 10,000 scalar rows per page and 8 MiB JSON.
Arrays/maps/rows and unsupported spooling envelopes fail explicitly; publish scalar reporting views if necessary.
Unsafe integer JSON numbers are rejected, because normal JSON decoding cannot recover precision lost from very large numeric values.
Exact decimals represented as strings remain strings; result type names are preserved for interpretation.
The SQL LIMIT bounds the whole report, but a client still needs to track rows across pages and avoid claiming a partial fetch is complete.
A row limit is not a limit on backend scanning cost; use server resource-group/workload limits.

Continuation inputs are not signed proof of a previous invocation.
Applications must retain handles under the same connection, caller and report context.
A Trino continuation slug/token is sensitive query access material, so do not publish or log a nextUri outside the authorized report lifecycle.
Coordinator access checks and continuation-token validation remain the upstream authority.
Schema and row bounds reduce accidental mismatches but cannot prove a caller-supplied existing query was submitted by this helper.
No automatic retry, polling or POST replay occurs, including 429 and gateway 502/503/504 responses.
This is intentionally more conservative than the generic driver's retry guidance because submission outcome can be unknown.
Known query IDs survive transport/validation failures in confirmedResource.
Stopped polling can lead Trino to cancel an abandoned query according to server policy.

No cancellation, writes, transaction management, session mutation, administrative APIs or outside-recipient exports are exposed.
Native requests remain governed separately by the exact destination and service policy.

`test/trino.test.ts` has eight synthetic registered-template tests covering both credential presets, submit/page wires, fixed context, strict continuation authority, completion/error semantics, partial rows, unsupported session updates and confirmed-query recovery.
No live Trino credentials, warehouse query, coordinator session or tenant data was accessed.
