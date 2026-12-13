# Relational Storage

Storage gives a Tableau Data App a place to keep its own relational data.
A deployment enables it independently of native providers, Jobs and events.
Each workspace is one schema in the installation's dedicated Storage PostgreSQL database.
The same PostgreSQL server can host the core database and the Storage database.
Use one workspace per Data App and put its ID in app configuration.
Two workspaces can both have a `product` table.
The declared app ID and workbook are attribution, while access follows the verified Tableau identity and the workspace's sharing rules.
If an operator has enabled creation for your site, start with [Author a private workspace](#author-a-private-workspace).

## Deploy

Use a fresh, private PostgreSQL 16 or later database.
The default provisioning mode, `create`, uses a non-superuser login with `CREATEROLE` as the Storage database owner.
The service and its databases may run on different hosts.
For example, an API on Heroku can use `STORAGE_DATABASE_URL` to connect to an external PostgreSQL host and use the default mode.
If the host manages database credentials, use [supplied logins](#logins-supplied-by-the-database-host) and skip the SQL below.
On eligible classic Heroku Postgres installations, an operator can opt into [automatic enrollment](heroku.md#automatic-enrollment-on-heroku) after verifying the target.
Otherwise a TDAS operator enrolls each set of supplied logins.

For `create` mode, connect to the server as a database administrator and run the following commands in `psql`.
The `\password` prompt keeps the provisioning password out of shell history and SQL text.
Use the actual names of the core database and its service login in the last two statements.

```sql
CREATE ROLE tdas_storage LOGIN CREATEROLE NOSUPERUSER NOCREATEDB NOREPLICATION NOBYPASSRLS;
\password tdas_storage
CREATE DATABASE tdas_storage OWNER tdas_storage;
REVOKE ALL ON DATABASE tdas_storage FROM PUBLIC;
REVOKE CONNECT ON DATABASE tdas FROM PUBLIC;
GRANT CONNECT ON DATABASE tdas TO tdas;
```

Restrict the Storage database network to the TDAS API, automated Storage workers when enabled, database operators and backup clients.
Use verified TLS and SCRAM authentication.
On a shared cluster, configure database privileges or ordered `pg_hba.conf` entries so the generated `w_…_model`, `w_…_reader` and `w_…_editor` logins can connect only to Storage.
Avoid adding executable extensions, foreign servers or ambient role grants to the dedicated database.
Keep PostgreSQL parameter logging disabled for Storage connections and restrict database log access.
In `create` mode TDAS sends a SCRAM verifier when creating a role.
In both modes TDAS seals passwords with the installation sealing key.

In the existing service environment, set `STORAGE_DATABASE_URL` to the dedicated database and provisioner.
Use the normal PostgreSQL URL form with a URL-encoded password and no query parameters.
Set `STORAGE_DATABASE_CA_CERT` to a PEM file path or PEM contents if the server needs a private CA or a pinned self-signed certificate.
Set `STORAGE_DATABASE_TLS_SERVER_NAME` when that certificate is issued to a host name other than the URL host, as described in [Postgres TLS](operations.md#postgres-tls).
For an IP address, the certificate must contain that IP in its subject alternative names.
Optionally set `STORAGE_WORKSPACE_CONNECTIONS` to the per-API replica workspace connection budget, which defaults to eight.
Run the initialization command before starting replicas.
The command verifies the database owner and version, initializes the control schema and removes public database and schema grants.
The database records whether TDAS or the host owns role provisioning and the target app and add-on IDs for automatic enrollment.
Use the same settings on every replica and when rerunning initialization.

```sh
node --env-file=.env dist/main.js storage-init
node --env-file=.env dist/main.js api
```

Start the [worker](running.md#worker-supervision) separately with `node --env-file=.env dist/main.js worker`.
Only automated enrollment needs a worker for Storage.

Budget two Storage control connections per API replica, plus the workspace connection budget shared across all workspaces on that replica.
Each active model, reader or editor login can use one connection from the workspace budget.
In `supplied` mode, enrolling or refreshing logins and completing workspace creation also require password checks.
Each of these operations holds a control connection and opens one temporary connection at a time to check the three logins in sequence.
Allow up to two extra connections per replica for concurrent checks.
With the default workspace budget of eight, allow 10 Storage connections per API replica in `create` mode and 12 in `supplied` mode.
For automatic enrollment, budget another two Storage control connections and one temporary login check per worker.
The API lazily generates the appropriate GraphQL model and releases idle connections and cached schemas.
Long or blocking SQL can use shared database resources even when workspaces are isolated by authority.
Monitor connection use, query duration, large tables and lock waiters in PostgreSQL.
The service applies bounded connection, lock and statement waits.
There are no per-app storage, table, column or row quotas.

To turn Storage off, stop the API and workers, unset all `STORAGE_` settings and restart them.
Settle pending work first because disabling the service also stops automated cleanup.
Stored workspaces remain in the dedicated database.
If enabled settings are unusable, the operator readiness endpoint describes what to check and independent routes continue to serve.

### Upgrade an existing Storage installation

Stop all API replicas and any Storage workers before running the matching release's `storage-init`, then restart them with the same provisioning mode.
Storage schema version 3 installs login-bound model owner admission and revision checks and grants them to existing scoped logins.
Scoped transactions check their credential and model revision on their admitted connection, so draining credential refreshes do not require them to obtain another control connection.
Owner exploration and physical inspection recheck the verified owner after connection and model-lock waits.
Operations that already passed that admission may finish across an ownership transfer.
An existing version 2 installation retains its recorded provisioning mode during this upgrade.
An empty version 1 installation can adopt either mode.
A version 1 installation containing only the older, randomly generated version 4 workspace IDs upgrades automatically in `create` mode.
For version 1 installations with any newer, deterministic workspace IDs, verify who provisioned the roles for every workspace, including retired workspaces.
Then run `storage-init --confirm-existing-role-provisioning create` or `storage-init --confirm-existing-role-provisioning supplied` with the matching environment setting.
Workspaces with version 4 UUIDs require `create` mode.
If ownership is mixed or unknown, keep the installation stopped until each workspace's role ownership has been reconciled.
Changing the environment setting on an initialized database leaves a mismatched replica unready and prevents it from provisioning or purging roles.

Automatic enrollment upgrades a `supplied` database to Storage schema version 4.
Pending manual requests and existing manual workspaces stay under operator management.
The worker handles new requests on every site where creation is already enabled.
Switching off the automation settings on a version 4 database makes Storage unavailable.
There is no in-place downgrade to manual enrollment.
Before the first automated reservation, you can correct the app or add-on ID by stopping the replicas and rerunning `storage-init`.
After any reservation the binding is fixed, including after cleanup.

### Logins supplied by the database host

Set `STORAGE_ROLE_PROVISIONING=supplied` when the host creates database logins and grants the Storage database owner membership in those roles.
Each login needs a direct, non-delegable `CONNECT` grant on the dedicated database.
It may also have a non-delegable `CREATE` grant on a host-provided tablespace.
Keep host monitoring extensions and their objects in schemas closed to workspace logins and `PUBLIC`.
The operator maintains these permissions on the host throughout the workspace's life.
Keep the host management credential out of Data Apps and author projects.
Both enrollment paths check each role's privileges, memberships and password against the configured Storage database.
Manual login enrollment, manual login refresh and workspace activation return HTTP 503 with `storage-login-unavailable` and a retry hint when a database outage or full login connections prevent password verification.
Restore database availability and retry the same settings after that interval.
These operations can also return HTTP 503 with `storage-unavailable` if the Storage control connection is interrupted.
Retry enrollment or refresh with the same workspace ID and current passwords after Storage is ready.
Retry creation with the saved creation key to recover the existing request or workspace.
Each login must be a plain login without other memberships, unrelated grants or role-specific settings.
The Storage owner must be able to assume each role and use its privileges, as checked by PostgreSQL's `pg_has_role` with `SET` and `USAGE`.

For the manual path, leave `STORAGE_HOST_AUTOMATION` and all `STORAGE_HEROKU_*` settings unset.
No Heroku token, CLI or worker probe is required by TDAS in this mode.

1. The author runs `tdas storage create --name Purchasing` from the project directory and gives the returned request ID to the operator.
   The CLI returns immediately with `awaiting-logins` and keeps the creation key for retries.
2. The operator signs in with `tdas login --service https://service.example`, finds outstanding requests with `tdas storage status` and runs `tdas storage logins <id>` to see the three required database login names.
   The operator creates those named credentials on the Storage host and retrieves their PostgreSQL connection URLs.
   The host must allow the database owner to use and act as each login.
   On Heroku, use a database plan with custom credentials and follow the [Heroku Postgres credential instructions](https://devcenter.heroku.com/articles/heroku-postgresql-credentials).
3. The operator pipes the three URLs, one per line, to `tdas storage set-logins <id>`.
   TDAS checks the roles and verifies that each password authenticates to the configured Storage database.
4. The author repeats the original create command from the same directory to save the workspace ID.

After manual host password rotation, the operator supplies the three current URLs with the same `set-logins` command and workspace ID.
An existing workspace keeps its data, grants and migration history.
When upgrading a pilot where authors handled raw credentials, rotate all three logins at the host, close any previously authenticated direct sessions using the host's operator tools, then submit the new URLs.
PostgreSQL password rotation leaves existing sessions connected.

Purging a retired manual workspace revokes its database grants and returns any host login names still awaiting removal in `loginsToRemove`.
The operator removes those credentials with the host's credential service.
Retrying the purge reports which names remain.
An automatic request cannot switch to manual enrollment, including after a worker or host failure.
Use the [automated recovery steps](#recover-an-automated-operation) for those requests.

## Author a private workspace

From a fresh project directory, fetch `GET /v1/discovery` on the service origin.
Resolve `cli.href` against that origin, verify the download against `cli.bytes` and `cli.sha256`, and install it with the command in `cli.install`.
Use its matching Node range and set up your system credential store for CLI sign-in.
After viewer or operator sign-in, authenticated discovery reports the Storage entry point and caller actions.
For a viewer, `services` reports whether the site allows creation.
Its `links.storageSdk`, `links.storageSdkTypes` and `links.filesSdkTypes` locate the optional browser module and its declarations.
These static assets are publicly downloadable even though anonymous discovery omits optional service links and state.

An explicitly named TDAS operator signs in with `tdas login --service https://service.example`, finds the trusted site record `id` with `tdas sites list` and runs `tdas storage enable <siteId>` with that record ID.
Trusting a site alone leaves creation disabled.
Every verified member of an enabled site who passes [service admission](identity.md#service-admission) can request a private workspace.
Creation requires no operator grant or Heroku account for the author.
Site enablement does not share any workspace.
`--viewer` uses the ordinary Tableau session flow and keeps its credential separate from any operator credential.

```sh
TDAS=./node_modules/.bin/tdas
"$TDAS" login --viewer --service https://service.example
"$TDAS" discover --viewer --service https://service.example
"$TDAS" storage create --name Purchasing
```

Before sending the first create request the CLI saves the service origin, a fingerprint of the creator's Tableau identity, the label and a random creation key in `tdas-storage.json`.
Keep this file in the project directory and use the same identity and input on every retry.
The CLI refuses to reuse the file with a different service, creator or label.
If `--service` or `TDAS_SERVICE` conflicts with the project service, the command reports the project selection before requesting credentials.

- In `create` mode, TDAS provisions the workspace in the request.
- If you see `awaiting-logins`, follow the [manual handoff](#logins-supplied-by-the-database-host), then repeat create.
- With automation, the CLI prints the request ID and polls for up to two minutes using the service's retry interval.
  The worker can prepare the three logins after the CLI exits, using a single-workspace authorization that expires 24 hours after admission.
  Polling does not extend that deadline.
  A temporary lookup failure pauses creation.
  Losing site trust or admission invalidates the original request even if access returns before the worker runs.
  Wait for cleanup and start a new generation after regaining access.
  A prepared request has no SQL or GraphQL access.
  Only a create call from the signed-in creator can activate it.
  TDAS rechecks authority and the logins, creates the schema, records the sole owner and consumes the authorization in one Storage transaction.

After success, `tdas-storage.json` also contains the workspace ID and PostgreSQL reader and editor role names.
Run `"$TDAS" storage show` and confirm it reports `owner` before applying migrations.
Keep the SQL files next to the Data App code in the `migrations/` directory the CLI created.

### Resume creation

If the wait times out, you press Ctrl+C or the completion response is lost, repeat the same command in the same directory.
Stopping the CLI leaves the request intact.
Sign in again as the same viewer first if the session expired.

```sh
"$TDAS" storage create --name Purchasing --service https://service.example
```

If you started with `--config <file>`, use that same file on every attempt.
The CLI prints a resume command on interruption or timeout.
Concurrent retries with the same inputs resolve to one workspace.
If the saved file is lost, check `tdas storage list` and select a completed workspace with `tdas storage show --workspace <id>`.
Use `--workspace <id>` on other workspace commands or point `--config` at a recovered file.
Starting again in an empty directory generates a different key and can create a second workspace.

| Response | What to do |
| --- | --- |
| 401 | Run `tdas login --viewer --service https://service.example` and resume. |
| 403 | Ask the operator to check site trust, service admission and creation enablement. |
| 409 with `storage-request-canceled` or `storage-request-expired` | Wait for the operator to confirm cleanup, then use the printed `--restart <generation>` command from the same project to authorize a new attempt. |
| Other 409 | Check the original inputs and ask the operator to resolve any blocked enrollment before retrying. |
| 503 | Respect any retry hint and ask the operator to check service admission, Storage readiness, worker status and host capacity. |

### Build and query a model

Save this model as `migrations/001.sql`.
The natural key and compound foreign-key relationship are application choices.

```sql
CREATE TABLE product (
  sku text PRIMARY KEY,
  title text NOT NULL,
  price numeric(12,2) NOT NULL CHECK (price >= 0)
);

CREATE TABLE purchase (
  purchase_id uuid PRIMARY KEY,
  submitted_by uuid NOT NULL DEFAULT tdas.actor_id()
);

CREATE TABLE purchase_line (
  purchase_id uuid NOT NULL REFERENCES purchase(purchase_id) ON DELETE CASCADE,
  line_no integer NOT NULL,
  sku text NOT NULL REFERENCES product(sku),
  qty integer NOT NULL CHECK (qty > 0),
  PRIMARY KEY (purchase_id, line_no)
);
CREATE INDEX ON purchase_line (sku);

CREATE VIEW line_total WITH (security_invoker = true) AS
SELECT l.purchase_id, l.line_no, l.qty * p.price AS amount
FROM purchase_line l JOIN product p ON p.sku = l.sku;
```

```sh
"$TDAS" storage migrate --file migrations/001.sql
"$TDAS" storage schema --output schema.graphql
"$TDAS" storage schema --describe
```

Save this generated mutation document as `create-product.graphql`.
The CLI requires GraphQL document files to contain valid UTF-8 and rejects invalid bytes before submission.

```graphql
mutation AddProduct($input: ProductInput!) {
  createProduct(input: { product: $input }) {
    product { sku title price }
  }
}
```

```sh
"$TDAS" storage graphql --file create-product.graphql \
  --variables '{"input":{"sku":"pen","title":"Pen","price":"2.25"}}'
```

GraphQL uses `--variables` with a JSON object and accepts `--operation-name` to select an operation.
The CLI rejects non-finite numbers anywhere in `--variables` before submission.
Use quoted decimal strings for larger values.
SQL exploration uses `--values` with a JSON array.
Each command rejects unsupported options before submitting the request, including options from the other command.

Read through `allProducts(first: 25)`, update through `updateProductBySku`, and delete through `deleteProductBySku`.
Inspect the exported schema for generated input names, cursors, pagination options, and reverse and forward foreign-key fields.
The built-in filters cover common equality predicates.
For more specialized filtering or a business operation, publish an invoker view or function as part of the model.
PostgreSQL `numeric` and `bigint` values use decimal strings in GraphQL.
UUID and date/time values use the generated scalar types and string values.
For arbitrary precision inside a JSON value, use strings because JSON numbers are decoded as JavaScript numbers.

For an atomic purchase submission, add the following function to `migrations/002.sql`.
Replace `"<editor-role>"` with the role shown by `tdas storage show` or in `tdas-storage.json`.
The SQL expands JSON into lines and relies on the foreign key and quantity constraint.
If the last line fails, both the header and all lines are rolled back.

```sql
CREATE FUNCTION submit_purchase(id uuid, items jsonb) RETURNS purchase
LANGUAGE plpgsql VOLATILE SECURITY INVOKER AS $$
DECLARE result purchase;
BEGIN
  IF jsonb_array_length(items) = 0 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'A purchase needs at least one item';
  END IF;
  INSERT INTO purchase(purchase_id) VALUES (id) RETURNING * INTO result;
  INSERT INTO purchase_line(purchase_id, line_no, sku, qty)
  SELECT id, ordinality, item->>'sku', (item->>'qty')::int
  FROM jsonb_array_elements(items) WITH ORDINALITY AS t(item, ordinality);
  RETURN result;
END $$;
GRANT EXECUTE ON FUNCTION submit_purchase(uuid,jsonb) TO "<editor-role>";
```

Apply it and refresh the generated schema.
The generated mutation is `submitPurchase(input: {id: $id, items: $items}) { result { purchaseId submittedBy } }` with `UUID!` and `JSON!` variables.
Each GraphQL request may run multiple database transactions.
Each scoped database transaction checks and pins the generated model revision for that transaction, so a concurrent migration waits until that transaction finishes.
A migration can commit between transactions in the same GraphQL execution.
A later transaction then rejects the changed model, while earlier committed work remains.
Check the outcome of earlier mutations before refreshing the schema and retrying.
One invocation of the authored SQL function is the atomic unit for this operation.
After an ambiguous network failure, query the stable `purchase_id` before retrying.
If the operation needs exact replay, implement that with an app-owned unique request key and persisted result in the same SQL transaction.

## Share data and use it in an app

A workspace owner can share with the home Tableau site or named verified people from that site.
When both grant types apply, the caller receives the higher permission.
A recipient must already have signed in so TDAS has a stable identity record.
Run `tdas storage identities --username viewer@example.com` to resolve a username and use the returned identity ID as the grant subject.
Run `tdas storage show` for the current `accessVersion`, then save a JSON document such as this and run `tdas storage access --file sharing.json`.

```json
{
  "version": 0,
  "site": "read",
  "grants": [{"identityId":"91fa6787-b636-4eb9-abe7-96ecb812d28a","access":"edit"}]
}
```

Use `site: null` to remove site-wide sharing and omit people from `grants` to revoke their named access.
A stale access version conflicts.
New admissions check current workspace grants, Tableau site trust, service admission and the caller's session, including when a replica has a warm generated schema.
If the installation offers Files, check the separate [signed download link rules](files.md#signed-download-links) before distributing links.

Use the app's existing signed-in SDK service and the optional Storage module served from the same origin.

```js
import { workspace } from "https://service.example/v1/tools/sdk/storage.js";

// Pass the same Service instance that the app signed in from its button click.
export async function products(service, workspaceId) {
  const data = workspace(service, workspaceId);
  return data.graphql(`query Products($count: Int!) {
    allProducts(first: $count) { nodes { sku title price } }
  }`, { count: 25 });
}
```

The helper raises `StorageGraphQLError` for GraphQL errors, including errors in an HTTP 200 response.
It exposes the error list and any partial `data`.
A standard GraphQL client can instead send documents and variables using the existing service bearer transport.

## Roles and revisions

Each workspace has a scoped model login and separate non-owner reader and editor logins.
The verified caller's identity is set at the start of each database transaction and exposed through `tdas.actor_id()`.
Even an owner uses the editor login for GraphQL.
By default new tables and views grant readers `SELECT` and editors `SELECT`, `INSERT`, `UPDATE` and `DELETE`.
Editors receive access to the model's sequences by default.
New routines require an explicit `EXECUTE` grant.
Owners can narrow object grants and use row-level security with `tdas.actor_id()`.
Use invoker functions and views when callers' object permissions and row policies should apply.
An author can deliberately grant more power inside a workspace with privileged functions or broader grants on their own objects.
Write routines that avoid trusting caller-supplied values as identity.
Any app with the same verified person's session has that person's workspace rights.

An owner migration uses the workspace as the unqualified creation target and runs with only that workspace's model privileges.
The file and migration journal commit together.
The CLI rejects migration files that contain invalid UTF-8 before submission.
Migrations and exploration accept an optional leading UTF-8 byte order mark.
The service treats that signature as whitespace for SQL parsing and execution while migration replay still compares the original file contents, including the signature.
The ID defaults to the filename stem and must contain 1 to 128 ASCII letters, digits, periods, underscores or hyphens, starting with a letter or digit.
Committed IDs replay only with the original revision predecessor and identical UTF-8 file contents.
A stale predecessor or altered committed file conflicts.
Use `tdas storage migrate --predecessor <revision>` to select the expected revision.
The migration command rejects `--revision` and other unsupported options before submitting SQL.
A failed migration leaves the previous revision intact.
Constraint rejections, including deferred failures at commit, return a SQL diagnostic so you can correct the migration.
Syntax errors in migrations and exploration return `storage-sql-syntax` with a `sql` field whose `position:<number>` rule identifies the one-based character position in the submitted SQL.
Positions count Unicode characters.
The count is independent of UTF-8 byte lengths and UTF-16 code unit lengths.
Diagnostics never include the submitted SQL.
During exploration or migration, database shutdown, disk exhaustion, serialization failures and deadlocks return HTTP 503 with `storage-unavailable`.
Check database availability before retrying the same operation.
If the response reports `storage-commit-unknown`, check the migration outcome before retrying.
The runner rejects transaction and session administration statements and protocol-level `COPY`.
Commands that require running outside a transaction, such as `CREATE INDEX CONCURRENTLY`, require a separate operator maintenance procedure.

`tdas storage query --file explore.sql --values '["pen"]'` binds parameters to a single read-only `SELECT`.
The SQL file must contain valid UTF-8, and the CLI rejects invalid bytes before submission.
The CLI and query API reject integer parameters whose value changes during JSON parsing.
Use a quoted decimal string for those identifiers, including inside JSON objects or arrays.
Fractions and large numbers whose decimal value survives parsing remain accepted.
The owner model login can see owner-visible data, including rows ordinary viewers cannot read.
Exploration column names must be distinct.
Alias duplicate labels in a join.
Exploration retains at most 8 MiB of JSON row data per response and reports `truncated: true` when rows were omitted.
Use explicit predicates, a stable ordering and keyset pagination to explore larger results.
The limit applies to each response.
A single PostgreSQL field must still fit in the database driver's memory, so project only the fields needed.
Exploration returns PostgreSQL date and timestamp values as text with their full database precision, and nonfinite floating-point values as `"NaN"`, `"Infinity"` or `"-Infinity"`.
SQL NULL remains JSON null.
Arrays retain their array shape and SQL NULL elements, with the same lossless conversion applied to each temporal or floating-point element.
Finite scalar floating-point values remain JSON numbers.
`tdas storage schema --describe` includes columns, defaults, keys, constraints, indexes, privileges and routines for an owner.
The schema export always reflects the requesting identity's GraphQL authority.
A new model revision may rename or remove GraphQL fields.
If model generation fails after a committed migration, `tdas storage schema --describe` still inspects the physical model.
Use the owner query and migration tools to diagnose and fix forward.
Refresh the client schema after a model-changed error and verify the outcome of any mutation before retrying it.

## Operations and recovery

Use `tdas storage status` as an operator to check readiness, `roleProvisioning`, enabled sites, workspaces and pending manual `loginRequests`.
Storage records site settings, workspace actions, sharing changes and host operations in `storage_control.audit` in the dedicated database.
Keep URLs, passwords, tokens and raw host command output out of logs and support reports.

`tdas storage disable <siteId>` stops creation on that trusted site and cancels its outstanding requests.
Existing workspaces keep serving under the current access rules.
For manual requests, TDAS discards the enrollment and the operator remains responsible for any host logins.
After re-enabling the site, the same author can request manual enrollment again with the saved creation key.
For automatic requests, wait for cleanup before the author uses `--restart <generation>`.

### Recover an automated operation

For [Heroku automation](heroku.md#automatic-enrollment-on-heroku), check `automation.ready` and `automation.capacity.availableWorkspaces` separately from overall Storage readiness.
A Storage control connection interruption during host inventory pauses the current check.
The worker retries inventory checks after database availability returns.
Find the request or workspace ID in `automation.operations`.
Read `operation`, `state`, `generation`, `revision`, `observedAt`, the last recorded `step`, any `pendingAction` and `pendingRole`, and the `reason` together.
Use the `revision` from this entry for each login command below.
A single generation can include several failed host calls, each with a different revision.
If the command returns 409, review the current operation and reconcile any outstanding call before deciding whether to submit a new command.

| Observation | Operator action |
| --- | --- |
| `waiting` or `running` | Check the worker heartbeat and last host check if progress stalls. |
| `retrying` | Restore the failed dependency and monitor the worker's retries, which back off to five minutes. |
| `create` with `ready` | Ask the creator to resume before `expiresAt`. |
| `blocked` | Resolve the cause below before authorizing another host call. |
| `cleanup` | Check the `canceled`, `expired` or `purged` disposition and monitor until `closed` with `completed`. |
| `active` with `completed` | Check the separate workspace state for access after successful activation or rotation. |

To cancel one pending creation, run `tdas storage cancel-logins <requestId> --confirm <requestId> --revision <revision>`.
Expiry or withdrawal of creation authority also stops forward progress.
The worker checks current site trust, site enablement and the creator's service admission before creating logins and completing enrollment.
A temporary failure to verify admission pauses work.
[Activating a restricted policy](identity.md#activate-or-roll-back-a-policy) cancels pending requests unless the author retains a named-user binding.
A later rollback cannot revive them.
The worker uses stored identity and a single-use grant without storing the creator's bearer.
Maintenance and cleanup of owned credentials can continue after the creator loses access.

For `outcome-unknown`, first establish that the previous host call has finished.
Before any manual change to a generated login, stop all TDAS workers and wait for outstanding host calls to finish.
Resume the workers only after reconciling ownership and restoring exclusive control of these names to TDAS.
Check the app, database, host inventory and PostgreSQL roles against the recorded operation.
The schema is `w_` followed by the workspace UUID without hyphens, and the login names append `_model`, `_reader` and `_editor`.
A matching name alone never establishes ownership.
An unconfirmed create that left a login behind requires investigation by the host administrator.
TDAS cannot adopt that login and refuses to retry the create while it exists.
Leave an unproven or unrelated login untouched and keep the operation blocked until its ownership is resolved.
For `ownership-conflict`, check for a role that was renamed, replaced or attached to an app.
For `verification-failed`, check the role attributes, grants and password authentication.
After reconciling the host and ruling out outstanding calls, run `tdas storage retry-logins <id> --confirm <id> --revision <revision>` and monitor status.
This schedules another attempt and gives no authority to activate a canceled request.

To rotate an automated workspace's passwords, plan an interruption and run `tdas storage rotate-logins <workspaceId> --confirm <workspaceId> --revision <revision>`.
TDAS blocks new scoped database transactions and retirement until rotation finishes.
The worker verifies the new passwords and role identities, confirms rejection of the previous passwords and closes remaining sessions before switching the sealed credentials together.
A partial rotation keeps the data, grants and history but blocks new scoped transactions until resolved.
Check for `step` equal to `rotated` and verify a workspace read before closing the maintenance window.

### Retire and purge

The owner can run `tdas storage archive` or `tdas storage unarchive`.
Operators can run `tdas storage suspend <workspaceId>`, `tdas storage resume <workspaceId>` or `tdas storage transfer <workspaceId> <identityId>`.
An ownership transfer keeps the workspace ID and revision and removes the former owner's implicit rights.
An independent explicit grant can still authorize the former owner.
`tdas storage retire <workspaceId>` permanently closes access and retains the workspace ID, data and logins.
To permanently remove an already-retired workspace's data, the operator runs `tdas storage purge <workspaceId> --confirm <workspaceId>`.
The purge waits for scoped transactions admitted by every API replica.
It refuses out-of-schema ownership or catalog dependencies that would require cascading into other objects.
A database purge that fails before commit leaves the data intact and the workspace retired.
After commit the data is gone and a retry returns the original tombstone, including `purgedAt`.
For automated workspaces, `cleanupPending: true` means the permanent database purge succeeded and host login removal is still outstanding.
The worker removes only verified, owned logins after commit.
Monitor the cleanup operation or repeat the confirmed purge to check for `cleanupPending: false`.
Resolve blocked cleanup through `retry-logins`.
For manual workspaces, remove the credentials in `loginsToRemove` at the host.
If Files is enabled, [object cleanup](files.md#workspace-model) is separate.
Data previously backed up remains subject to the backup retention policy.

### Restore

Back up Storage control records, migration journals, model objects, sequences, grants, row policies and data together.
A logical database dump requires cluster-global role definitions and memberships separately.
Keep the corresponding core identity bindings and sealing keys under the existing installation backup custody.
Keep every key needed to open Storage role credentials and pending enrollments in [`SEALING_KEYS`](operations.md#sealing-key).
The core `tdas-admin reseal` command does not change Storage's dedicated database.
With a shared cluster, use a coordinated recovery point for core and Storage.
Restore into a private isolated target because workspace SQL routines are executable content.
Keep workers stopped until the host binding, recorded role identities and outstanding operations have been reconciled.
For Heroku, follow the additional [restore checks](heroku.md#restore-a-storage-database).
Validate role mappings, previously revoked grants, sample rows and writes before reopening admissions.

## HTTP reference

Storage uses the existing Tableau viewer bearer header and installation operator guard.
Errors outside GraphQL execution use the TDAS error shape and `X-TDAS-Request-Id`.
GraphQL errors can contain safe SQLSTATE, constraint and field names without protected row values.

Repeat the same create POST with the same creator, `label`, `creationKey` and optional `attribution` to poll or recover a result.
A pending manual enrollment returns HTTP 202 with `request.id` and `request.state` equal to `awaiting-logins`.
An automated 202 includes `id`, `state`, `observedAt` and `retryAfterSeconds` inside `request`, with the same interval in `Retry-After`.
The observation can be stale when a worker is down.
The completed response includes `workspace.id` matching the request ID.
After cancellation or expiry, the 409 response includes `error.restartGeneration`.
Once cleanup finishes, include that integer as `restartGeneration` on the first create POST to authorize a fresh attempt.
Repeat that same POST if the response was lost, then omit the field when polling.
A later cancellation or expiry requires a new explicit restart with its own generation.
See [Resume creation](#resume-creation) for error handling.

| Method and route | Purpose |
| --- | --- |
| `GET /v1/discovery` | Read CLI and base SDK bootstrap anonymously. Use a bearer for the matched optional toolkit and authorized Storage availability and actions. |
| `GET /v1/storage/workspaces` | List accessible workspaces. |
| `POST /v1/storage/workspaces` | Request, resume or activate a private workspace. |
| `GET /v1/storage/workspaces/:id` | Return one accessible workspace. |
| `PATCH /v1/storage/workspaces/:id` | Owner updates `label` or state `active` or `archived`. |
| `POST /v1/storage/workspaces/:id/query` | Owner submits `sql` and optional bound `values`. |
| `POST /v1/storage/workspaces/:id/migrations` | Owner submits `id`, `predecessor` and `sql`. |
| `GET /v1/storage/workspaces/:id/identities?username=…` | Resolve a home-site identity for owner-managed sharing. |
| `PUT /v1/storage/workspaces/:id/access` | Owner changes `version`, `site` and `grants`. |
| `GET /v1/storage/workspaces/:id/schema` | Export `revision` and `sdl` plus physical `model` for owners, or use `?view=model` for owner-only inspection without GraphQL generation. |
| `POST /v1/storage/workspaces/:id/graphql` | Submit `query`, optional `variables` and `operationName`. |
| `GET /v1/admin/storage` | Check Storage readiness, creator configuration, workspace states, manual requests and any automation status. |
| `GET /v1/admin/storage/workspaces/:id/logins` | Look up login names for a manual request or an existing non-retired workspace in supplied mode. |
| `PUT /v1/admin/storage/workspaces/:id/logins` | Submit the current model, reader and editor passwords for manual enrollment or refresh. |
| `POST /v1/admin/storage/workspaces/:id/logins/cancel` | Cancel an automated creation with the request ID in `confirm` and the reviewed `revision`. |
| `POST /v1/admin/storage/workspaces/:id/logins/retry` | Retry a reconciled host operation with the ID in `confirm` and the reconciled `revision`. |
| `POST /v1/admin/storage/workspaces/:id/logins/rotate` | Schedule automated rotation with the workspace ID in `confirm` and the reviewed `revision`. |
| `PUT /v1/admin/storage/sites/:siteId` | Enable or disable creation with `enabled`. |
| `PATCH /v1/admin/storage/workspaces/:id` | Set `state` to `active`, `suspended` or `retired`, or set a verified home-site `ownerId`. |
| `DELETE /v1/admin/storage/workspaces/:id` | Purge a retired workspace with `confirm` equal to its ID and check `loginsToRemove` or `cleanupPending` for supplied logins. |

The three login POST routes exist only on installations with automation.
They accept a JSON body such as `{"confirm":"<id>","revision":7}` and return HTTP 202 with the operation.
Replace `<id>` with the operation ID and `7` with its reviewed `revision` from `GET /v1/admin/storage`.
Use `GET /v1/admin/storage` to verify completion.
