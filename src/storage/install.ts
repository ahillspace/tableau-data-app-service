import type pg from "pg";
import { ServiceError } from "../platform/errors.ts";
import type { RoleProvisioning } from "./config.ts";
import { installLoginRequests } from "./login-requests.ts";
import { identifier } from "./postgres.ts";

/** The provisioner owns the database and holds no powers beyond those its provisioning needs. */
const provisioner = (provisioning: RoleProvisioning) => `d.datdba = r.oid
  ${provisioning === "create" ? "and r.rolcreaterole" : ""} and not r.rolsuper
  and not r.rolcreatedb and not r.rolreplication and not r.rolbypassrls`;

// PostgreSQL reserves names starting with pg_, including its session and TOAST schemas.
const userSchema = `n.nspname <> 'information_schema' and n.nspname !~ '^pg_'`;

const fresh = (provisioning: RoleProvisioning) => `not exists (
  select from pg_depend d join pg_namespace n on n.oid = d.refobjid
  where d.refclassid = 'pg_namespace'::regclass and d.classid <> 'pg_extension'::regclass
    and ${userSchema}
    and not exists (select from pg_depend e where e.classid = d.classid and e.objid = d.objid
      and e.refclassid = 'pg_extension'::regclass and e.deptype = 'e'))
  ${provisioning === "create" ? `and not exists (select from pg_namespace n where ${userSchema} and n.nspname <> 'public')` : ""}`;

/** extnamespace can differ from the actual locations of an extension's members. */
const extensionsReady = (provisioning: RoleProvisioning) => {
  if (provisioning === "create")
    return `not exists (select from pg_extension where extname <> 'plpgsql')`;
  return `not exists (
    with extension_schemas as (
      select n.* from host_schemas n where n.nspname !~ '^w_[0-9a-f]{32}$'
    )
    select from pg_extension e where e.extname <> 'plpgsql'
      and (not exists (select from extension_schemas n where n.oid = e.extnamespace)
        or exists (select from pg_depend d
          where d.refclassid = 'pg_extension'::regclass and d.refobjid = e.oid and d.deptype = 'e'
            and not exists (select from extension_schemas n where
              (d.classid = 'pg_namespace'::regclass and d.objid = n.oid)
              or (pg_identify_object(d.classid, d.objid, d.objsubid)).schema = quote_ident(n.nspname)))))`;
};
const storageSchema = `
create schema storage_control;
create schema tdas;
revoke all on schema storage_control, tdas from public;

create table storage_control.installation (version integer primary key);
insert into storage_control.installation values (1);
create table storage_control.creator_sites (trusted_site_id uuid primary key);
create table storage_control.workspaces (
  id uuid primary key,
  namespace name unique not null,
  model name unique not null,
  reader name unique not null,
  editor name unique not null,
  credentials jsonb not null,
  journal_proof bytea not null,
  home_deployment text not null,
  home_site text not null,
  owner_id uuid not null,
  creator_id uuid not null,
  creation_key text not null,
  creation_digest text not null,
  label text not null,
  attribution jsonb,
  state text not null default 'active' check (state in ('active', 'suspended', 'archived', 'retired')),
  revision int not null default 0,
  access_version int not null default 0,
  site_access text check (site_access in ('read', 'edit')),
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  purged_at timestamptz,
  unique (creator_id, creation_key)
);
create table storage_control.grants (
  workspace_id uuid not null references storage_control.workspaces(id),
  identity_id uuid not null,
  access text not null check (access in ('read', 'edit')),
  primary key (workspace_id, identity_id)
);
create table storage_control.migrations (
  workspace_id uuid not null references storage_control.workspaces(id),
  migration_id text not null,
  revision int not null,
  predecessor int not null,
  checksum text not null,
  actor_id uuid not null,
  applied_at timestamptz not null default pg_catalog.clock_timestamp(),
  primary key (workspace_id, migration_id),
  unique (workspace_id, revision)
);
create table storage_control.audit (
  id bigint generated always as identity primary key,
  at timestamptz not null default pg_catalog.clock_timestamp(),
  actor_id uuid not null,
  action text not null,
  target uuid not null,
  detail jsonb not null
);

create function tdas.actor_id() returns uuid
language sql stable set search_path = pg_catalog
as $$ select nullif(pg_catalog.current_setting('tdas.actor_id', true), '')::uuid $$;

create function storage_control.workspace_lock_key(workspace uuid) returns bigint
language sql immutable set search_path = pg_catalog
as $$ select pg_catalog.hashtextextended(workspace::text, 7147460391270::bigint) $$;

-- One shared lease per scoped transaction lets an operator drain all API replicas.
-- Derive the key from the true login so this helper cannot acquire a peer lease.
create function storage_control.enter_workspace() returns boolean
language plpgsql security definer set search_path = pg_catalog
as $$
declare workspace uuid;
begin
  select id into workspace from storage_control.workspaces w where w.state = 'active'
    and session_user in (w.model, w.reader, w.editor);
  if not found then return false; end if;
  perform pg_catalog.pg_advisory_xact_lock_shared(storage_control.workspace_lock_key(workspace));
  return exists (select from storage_control.workspaces w where w.id = workspace and w.state = 'active');
end $$;

-- The verifier is passed as a protocol value by the gateway, never via a SQL setting
-- or text that a workspace author could inspect. Both checks also bind to the true login.
create function storage_control.migration_check(workspace uuid, actor uuid, proof text,
  migration text, predecessor_revision int, digest text) returns int
language plpgsql security definer set search_path = pg_catalog
as $$
declare
  current_workspace storage_control.workspaces;
  previous storage_control.migrations;
begin
  select * into current_workspace from storage_control.workspaces w
    where w.id = workspace and w.model = session_user and w.owner_id = actor
      and w.journal_proof = pg_catalog.sha256(pg_catalog.convert_to(proof, 'UTF8'))
      and w.state = 'active'
    for update;
  if not found then
    raise exception using errcode = 'TD001', message = 'Workspace migration is unavailable';
  end if;
  select * into previous from storage_control.migrations m
    where m.workspace_id = workspace and m.migration_id = migration;
  if found then
    if previous.checksum <> digest or previous.predecessor <> predecessor_revision then
      raise exception using errcode = 'TD002', message = 'Migration ID has different input';
    end if;
    return previous.revision;
  end if;
  if current_workspace.revision <> predecessor_revision then
    raise exception using errcode = 'TD003', message = 'Migration predecessor is stale';
  end if;
  return null;
end $$;

create function storage_control.migration_record(workspace uuid, actor uuid, proof text,
  migration text, predecessor_revision int, digest text) returns int
language plpgsql security definer set search_path = pg_catalog
as $$
declare
  revision_number int;
begin
  revision_number := storage_control.migration_check(workspace, actor, proof,
    migration, predecessor_revision, digest);
  if revision_number is not null then return revision_number; end if;
  update storage_control.workspaces w set revision = w.revision + 1 where w.id = workspace
    returning revision into revision_number;
  insert into storage_control.migrations
    (workspace_id, migration_id, revision, predecessor, checksum, actor_id)
    values (workspace, migration, revision_number, predecessor_revision, digest, actor);
  return revision_number;
end $$;

revoke execute on all functions in schema storage_control, tdas from public;
`;

const installModelAdmission = `
create function storage_control.model_owner(actor uuid) returns boolean
language sql stable security definer set search_path = pg_catalog
as $$ select exists (select from storage_control.workspaces w
  where w.model = session_user and w.owner_id = actor and w.state = 'active') $$;
revoke execute on function storage_control.model_owner(uuid) from public;
do $$ declare workspace record; begin
  for workspace in select w.model from storage_control.workspaces w
    join pg_roles r on r.rolname = w.model where w.purged_at is null
  loop execute format('grant execute on function storage_control.model_owner(uuid) to %I', workspace.model); end loop;
end $$;
update storage_control.installation set version = 3;
`;

const installScopedRevision = `
create function storage_control.workspace_current(credential int, revision_number int) returns boolean
language sql stable security definer set search_path = pg_catalog
as $$ select exists (select from storage_control.workspaces w
  where session_user in (w.model, w.reader, w.editor) and w.credential_version = credential
    and (revision_number is null or w.revision = revision_number)) $$;
revoke execute on function storage_control.workspace_current(int,int) from public;
do $$ declare login record; begin
  for login in select r.rolname from storage_control.workspaces w
    join pg_roles r on r.rolname in (w.model, w.reader, w.editor) where w.purged_at is null
  loop execute format('grant execute on function storage_control.workspace_current(int,int) to %I', login.rolname); end loop;
end $$;
update storage_control.installation set version = 4;
`;

type Queryer = Pick<pg.PoolClient, "query">;

export async function installedProvisioning(
  db: Queryer,
  expected: RoleProvisioning,
): Promise<RoleProvisioning> {
  const { rows } = await db.query<{ version: number; role_provisioning: RoleProvisioning }>(
    "select version, role_provisioning from storage_control.installation",
  );
  const installed = rows[0]?.role_provisioning;
  if (rows.length !== 1 || rows[0]?.version !== 4 || installed !== expected)
    throw new ServiceError(
      503,
      "storage-unavailable",
      "The Storage installation version or role provisioning mode does not match this replica",
    );
  return installed;
}

async function checkLegacyOwnership(
  db: Queryer,
  provisioning: RoleProvisioning,
  confirmed: RoleProvisioning | undefined,
) {
  // Before host-supplied logins existed, every workspace had a random v4 UUID.
  // The first supplied-login release used v8 IDs in both modes and did not record ownership.
  await db.query("lock table storage_control.workspaces in share mode");
  const {
    rows: [ids],
  } = await db.query<{ created: boolean; ambiguous: boolean }>(
    `select exists (select from storage_control.workspaces where substr(id::text, 15, 1) = '4') as created,
      exists (select from storage_control.workspaces where substr(id::text, 15, 1) <> '4') as ambiguous`,
  );
  if (ids?.created && provisioning !== "create")
    throw new ServiceError(
      500,
      "storage-init-failed",
      "This Storage database contains legacy workspaces with service-created logins and requires create provisioning",
    );
  if (ids?.ambiguous && confirmed !== provisioning)
    throw new ServiceError(
      500,
      "storage-init-failed",
      "Verify that every existing workspace used the same provisioning mode, then run storage-init --confirm-existing-role-provisioning create or supplied",
    );
}

/** Initialize a dedicated Storage database or upgrade its installation under the same lock. */
export async function installStorage(
  pool: pg.Pool,
  provisioning: RoleProvisioning = "create",
  confirmed?: RoleProvisioning,
): Promise<void> {
  if (confirmed !== undefined && confirmed !== provisioning)
    throw new ServiceError(
      500,
      "storage-init-failed",
      "The confirmed role provisioning mode must match STORAGE_ROLE_PROVISIONING",
    );
  const client = await pool.connect();
  try {
    await client.query("begin");
    try {
      await client.query("select pg_catalog.pg_advisory_xact_lock(872616786330624::bigint)");
      const {
        rows: [db],
      } = await client.query<{
        name: string;
        allowed: boolean;
        installed: boolean;
        empty: boolean;
      }>(`select d.datname as name,
        current_setting('server_version_num')::integer >= 160000
          and ${provisioner(provisioning)} as allowed,
        to_regclass('storage_control.installation') is not null as installed,
        ${fresh(provisioning)} as empty
        from pg_database d join pg_roles r on r.rolname = current_user
        where d.datname = current_database()`);
      if (!db?.allowed)
        throw new Error(
          provisioning === "create"
            ? "Use the dedicated PostgreSQL 16+ Storage database owner with CREATEROLE"
            : "Use the dedicated PostgreSQL 16+ Storage database owner",
        );
      if (!db.installed) {
        if (!db.empty) throw new Error("Storage installation requires a fresh dedicated database");
        await client.query(`revoke all on database ${identifier(db.name)} from public;
          revoke all on schema public from public`);
        await client.query(storageSchema);
      }
      const { rows: versions } = await client.query<{ version: number }>(
        "select version from storage_control.installation",
      );
      if (versions.length === 1 && versions[0]?.version === 1) {
        if (db.installed) await checkLegacyOwnership(client, provisioning, confirmed);
        await client.query(installLoginRequests);
        await client.query(`alter table storage_control.installation add column role_provisioning text
          check (role_provisioning in ('create','supplied'))`);
        await client.query(
          "update storage_control.installation set version = 2, role_provisioning = $1",
          [provisioning],
        );
        await client.query(
          "alter table storage_control.installation alter column role_provisioning set not null",
        );
      }
      const { rows: installed } = await client.query<{ version: number }>(
        "select version from storage_control.installation",
      );
      if (installed[0]?.version === 2) await client.query(installModelAdmission);
      if (installed[0]?.version === 2 || installed[0]?.version === 3)
        await client.query(installScopedRevision);
      await assertStorageReady(client, provisioning);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  } finally {
    client.release();
  }
}

export async function assertStorageReady(
  db: Pick<pg.PoolClient, "query">,
  provisioning: RoleProvisioning = "create",
): Promise<void> {
  await installedProvisioning(db, provisioning);
  const {
    rows: [status],
  } = await db.query<{ ready: boolean }>(`with user_schemas as (
    select n.* from pg_namespace n where ${userSchema}
  ), host_schemas as (
    select n.* from user_schemas n where n.nspname not in ('tdas', 'storage_control')
      and not exists (select from storage_control.workspaces w
        where w.namespace = n.nspname and w.purged_at is null)
  )
  select exists (
    select from pg_database d join pg_roles r on r.rolname = current_user
    where d.datname = current_database() and ${provisioner(provisioning)}
      and not exists (select from pg_catalog.aclexplode(coalesce(d.datacl, acldefault('d',d.datdba)))
        where grantee = 0)
  ) and ${extensionsReady(provisioning)}
    and not exists (select from user_schemas n, aclexplode(n.nspacl) a where a.grantee = 0)
    and not exists (select from host_schemas n, pg_roles r
      where r.rolname in (select unnest(array[w.model, w.reader, w.editor])
        from storage_control.workspaces w where w.purged_at is null)
        and has_schema_privilege(r.oid, n.oid, 'USAGE, CREATE')) as ready`);
  if (!status?.ready)
    throw new Error("Check the Storage database privileges, extensions and installed schema");
}
