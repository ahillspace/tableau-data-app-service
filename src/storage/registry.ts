import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import type pg from "pg";
import type { Principal } from "../identity/types.ts";
import type { DatabaseTls } from "../persistence/database.ts";
import type { SealedJson } from "../persistence/schema.ts";
import { notFound, ServiceError } from "../platform/errors.ts";
import type { Sealer } from "../sealing/sealer.ts";
import type { RoleProvisioning } from "./config.ts";
import { installedProvisioning } from "./install.ts";
import { identifier as ident, literal, storagePool } from "./postgres.ts";

export type DataAccess = "read" | "edit";
export type Access = "owner" | DataAccess;
export type State = "active" | "suspended" | "archived" | "retired";
export type Role = "model" | "reader" | "editor";
export type Grant = { identityId: string; access: DataAccess };
export type Logins = Record<Role, string>;
export type CreateWorkspace = {
  label: string;
  creationKey: string;
  attribution?: { appId?: string | undefined; workbook?: string | undefined } | undefined;
};
export type Workspace = {
  id: string;
  namespace: string;
  model: string;
  reader: string;
  editor: string;
  credentials: Record<Role | "proof", SealedJson>;
  home_deployment: string;
  home_site: string;
  owner_id: string;
  creation_digest: string;
  label: string;
  attribution: CreateWorkspace["attribution"] | null;
  state: State;
  revision: number;
  access_version: number;
  credential_version: number;
  site_access: DataAccess | null;
  access: Access | null;
  purged_at: Date | null;
};

type PendingRequest = {
  id: string;
  creator_id: string;
  trusted_site_id: string;
  creation_digest: string;
  credentials: Record<Role, SealedJson> | null;
};
type AwaitingLogins = { request: { id: string; state: "awaiting-logins" } };
type Queryer = Pick<pg.PoolClient, "query">;
export const workspaceNotFound = () =>
  notFound("storage-workspace-not-found", "No accessible storage workspace");
const conflict = (message: string) => new ServiceError(409, "storage-conflict", message);
const loginRefused = (message: string) => new ServiceError(422, "storage-login-refused", message);
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const ROLES = ["model", "reader", "editor"] as const;

/**
 * A creation request names its workspace before anything exists, so a database host can create
 * the workspace's logins between asking for their names and submitting their passwords.
 */
function workspaceId(creatorId: string, creationKey: string): string {
  const hash = createHash("sha256")
    .update(`tdas.storage.workspace:${creatorId}:${creationKey}`)
    .digest();
  hash[6] = ((hash[6] as number) & 0x0f) | 0x80;
  hash[8] = ((hash[8] as number) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function workspaceNames(id: string) {
  const namespace = `w_${id.replaceAll("-", "")}`;
  return {
    namespace,
    model: `${namespace}_model`,
    reader: `${namespace}_reader`,
    editor: `${namespace}_editor`,
  };
}
const authorityJoin = `select w.*, case
  when w.owner_id = $3::uuid then 'owner'
  when w.state <> 'active' then null
  when g.access = 'edit' or w.site_access = 'edit' then 'edit'
  else coalesce(g.access, w.site_access) end as access
  from storage_control.workspaces w left join storage_control.grants g
  on g.workspace_id = w.id and g.identity_id = $3::uuid
  where w.home_deployment = $1 and w.home_site = $2 and w.state <> 'retired'`;

function subject(principal: Principal) {
  return [principal.identity.deploymentId, principal.identity.siteId, principal.identityId];
}

async function transaction<T>(
  pool: pg.Pool,
  run: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let clean = false;
  try {
    await client.query("begin");
    try {
      const result = await run(client);
      await client.query("commit");
      clean = true;
      return result;
    } catch (error) {
      await client.query("rollback");
      clean = true;
      throw error;
    }
  } finally {
    client.release(!clean);
  }
}

function audit(db: Queryer, actor: Principal, action: string, target: string, detail = {}) {
  return db.query(
    `insert into storage_control.audit (actor_id, action, target, detail)
    values ($1, $2, $3, $4)`,
    [actor.identityId, action, target, detail],
  );
}

/** PostgreSQL can accept a SCRAM verifier in CREATE ROLE, keeping plaintext out of SQL logs. */
function scram(password: string): string {
  const salt = randomBytes(16);
  const rounds = 4096;
  const key = pbkdf2Sync(password, salt, rounds, 32, "sha256");
  const hmac = (label: string) => createHmac("sha256", key).update(label).digest();
  const stored = createHash("sha256").update(hmac("Client Key")).digest("base64");
  const server = hmac("Server Key").toString("base64");
  return `SCRAM-SHA-256$${rounds}:${salt.toString("base64")}$${stored}:${server}`;
}

/** The provisioner creates each login and takes the membership it needs to act as the model. */
async function createLogins(
  db: Queryer,
  workspace: Pick<Workspace, Role>,
  passwords: Logins,
): Promise<void> {
  for (const kind of ROLES) {
    const role = ident(workspace[kind]);
    await db.query(
      `create role ${role} login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password ${literal(scram(passwords[kind]))}`,
    );
  }
  await db.query(`grant ${ident(workspace.model)} to current_user with inherit false, set true`);
}

const commonFunctions = [
  "tdas.actor_id()",
  "storage_control.enter_workspace()",
  "storage_control.workspace_current(int,int)",
];
const modelFunctions = [
  "storage_control.model_owner(uuid)",
  "storage_control.migration_check(uuid,uuid,text,text,int,text)",
  "storage_control.migration_record(uuid,uuid,text,text,int,text)",
];

/** An enrolled login may hold the service grants and dependencies in its own workspace. */
async function verifyWorkspaceDependencies(
  db: Queryer,
  workspace: Pick<Workspace, "namespace" | Role>,
): Promise<void> {
  const { rows } = await db.query<{ name: string }>(
    `with local_objects as materialized (
      select r.oid as role, r.rolname as name, d.classid, d.objid, d.objsubid, d.deptype
      from pg_shdepend d join pg_roles r on r.oid = d.refobjid
      where d.refclassid = 'pg_authid'::regclass and r.rolname = any($1::name[])
        and d.dbid = (select oid from pg_database where datname = current_database())
    )
    select distinct o.name from local_objects o where not (case o.classid
      when 'pg_namespace'::regclass then o.deptype = 'a' and exists (
        select from pg_namespace n where n.oid = o.objid
          and n.nspname in ('storage_control', 'tdas', $2)
          and not exists (select from aclexplode(n.nspacl) a where a.grantor = o.role
            or (a.grantee = o.role and (a.is_grantable or (a.privilege_type <> 'USAGE'
              and not (a.privilege_type = 'CREATE' and n.nspname = $2 and o.name = $3))))))
      when 'pg_default_acl'::regclass then exists (
        select from pg_default_acl a join pg_roles r on r.oid = a.defaclrole
        where a.oid = o.objid and r.rolname = any($1::name[])
          and a.defaclnamespace in (0, $2::regnamespace))
      when 'pg_policy'::regclass then exists (
        select from pg_policy p join pg_class c on c.oid = p.polrelid
        where p.oid = o.objid and c.relnamespace = $2::regnamespace)
      else (pg_identify_object(o.classid, o.objid, o.objsubid)).schema is not distinct from $2
        or (o.classid = 'pg_proc'::regclass and o.deptype = 'a' and exists (
          select from pg_proc p where p.oid = o.objid and (p.oid = any($4::regprocedure[])
            or (o.name = $3 and p.oid = any($5::regprocedure[])))
            and not exists (select from aclexplode(p.proacl) a where a.grantor = o.role
              or (a.grantee = o.role and a.is_grantable))))
      end)`,
    [
      ROLES.map((kind) => workspace[kind]),
      workspace.namespace,
      workspace.model,
      commonFunctions,
      modelFunctions,
    ],
  );
  if (rows[0])
    throw loginRefused(`The login ${rows[0].name} holds privileges outside its workspace`);
}

/** Check all role dependencies, then inspect the individual privileges on permitted objects. */
async function verifySuppliedLogins(
  db: Queryer,
  workspace: Pick<Workspace, "namespace" | Role>,
  phase: "new" | "provisioned" = "new",
): Promise<void> {
  const { rows } = await db.query<{ name: string; plain: boolean }>(
    `select r.rolname as name,
      r.rolcanlogin and not r.rolsuper and not r.rolcreaterole and not r.rolcreatedb
      and not r.rolreplication and not r.rolbypassrls
      and not exists (select from pg_auth_members m where m.member = r.oid)
      and not exists (select from pg_auth_members m join pg_roles p on p.oid = m.member
        where m.roleid = r.oid and p.rolname <> current_user)
      and not exists (select from pg_db_role_setting s where s.setrole = r.oid)
      and not exists (select from pg_shdepend d
        where d.refclassid = 'pg_authid'::regclass and d.refobjid = r.oid
          and not (($2 and d.dbid = db.oid) or (d.deptype = 'a'
            and (d.classid = 'pg_tablespace'::regclass
              or (d.classid = 'pg_database'::regclass and d.objid = db.oid)))))
      and exists (select from aclexplode(db.datacl) a
        where a.grantee = r.oid and a.privilege_type = 'CONNECT')
      and not exists (select from aclexplode(db.datacl) a where a.grantor = r.oid or
        (a.grantee in (0, r.oid) and (a.privilege_type <> 'CONNECT' or a.is_grantable)))
      and not exists (select from pg_tablespace t, aclexplode(t.spcacl) a
        where a.grantor = r.oid or (a.grantee in (0, r.oid) and
          (t.spcname in ('pg_default', 'pg_global') or a.privilege_type <> 'CREATE' or a.is_grantable)))
      and pg_has_role(current_user, r.oid, 'SET') and pg_has_role(current_user, r.oid, 'USAGE') as plain
    from pg_roles r, pg_database db
    where db.datname = current_database() and r.rolname = any($1::name[])`,
    [ROLES.map((kind) => workspace[kind]), phase === "provisioned"],
  );
  for (const kind of ROLES) {
    const login = rows.find(({ name }) => name === workspace[kind]);
    if (!login) throw loginRefused(`The ${kind} login ${workspace[kind]} does not exist`);
    if (!login.plain)
      throw loginRefused(
        `The ${kind} login ${workspace[kind]} must be a plain login with no other attributes, roles, members, settings or privileges, and the Storage provisioner must be able to act as it`,
      );
  }
  if (phase === "provisioned") await verifyWorkspaceDependencies(db, workspace);
}

async function provision(
  db: Queryer,
  workspace: Pick<Workspace, "model" | "reader" | "editor" | "namespace">,
  database: string,
) {
  const namespace = ident(workspace.namespace);
  const model = ident(workspace.model);
  const reader = ident(workspace.reader);
  const editor = ident(workspace.editor);
  await db.query(`create schema ${namespace};
    grant connect on database ${ident(database)} to ${model}, ${reader}, ${editor};
    grant usage on schema tdas to ${model}, ${reader}, ${editor};
    grant usage on schema ${namespace} to ${model}, ${reader}, ${editor};
    grant create on schema ${namespace} to ${model};
    grant usage on schema storage_control to ${model}, ${reader}, ${editor};
    grant execute on function ${commonFunctions.join(", ")} to ${model}, ${reader}, ${editor};
    grant execute on function ${modelFunctions.join(", ")} to ${model};
    set local role ${model};
    alter default privileges in schema ${namespace} grant select on tables to ${reader};
    alter default privileges in schema ${namespace} grant select, insert, update, delete on tables to ${editor};
    alter default privileges in schema ${namespace} grant usage, select on sequences to ${editor};
    alter default privileges revoke execute on functions from public;
    reset role`);
}

export type RegistryOptions = { tls: DatabaseTls; provisioning: RoleProvisioning };

export class Registry {
  readonly #pool: pg.Pool;
  readonly #url: URL;
  readonly #sealer: Sealer;
  readonly #tls: DatabaseTls;
  readonly provisioning: RoleProvisioning;
  constructor(pool: pg.Pool, url: URL, sealer: Sealer, options: RegistryOptions) {
    this.#pool = pool;
    this.#url = url;
    this.#sealer = sealer;
    this.#tls = options.tls;
    this.provisioning = options.provisioning;
  }

  async #requireSupplied(db: Queryer) {
    if ((await installedProvisioning(db, this.provisioning)) !== "supplied")
      throw new ServiceError(
        404,
        "storage-logins-not-supplied",
        "This Storage database creates workspace logins itself",
      );
  }

  async loginRequests() {
    const { rows } =
      await this.#pool.query(`select id, label, creator_id as "creatorId", trusted_site_id as "trustedSiteId",
      case when credentials is null then 'awaiting-logins' else 'enrolled' end as state
      from storage_control.login_requests order by requested_at, id`);
    return rows;
  }

  async loginInfo(id: string) {
    await this.#requireSupplied(this.#pool);
    const {
      rows: [target],
    } = await this.#pool.query(
      `select id, label, creator_id as "creatorId",
      case when credentials is null then 'awaiting-logins' else 'enrolled' end as state
      from storage_control.login_requests where id=$1
      union all select id, label, creator_id, state from storage_control.workspaces
      where id=$1 and state <> 'retired'`,
      [id],
    );
    if (!target) throw workspaceNotFound();
    const { model, reader, editor } = workspaceNames(id);
    return { ...target, logins: { model, reader, editor } };
  }

  #sealLogins(id: string, passwords: Logins): Record<Role, SealedJson> {
    const seal = (role: Role) =>
      this.#sealer.seal("storage-role", `${id}:${role}`, passwords[role]);
    return { model: seal("model"), reader: seal("reader"), editor: seal("editor") };
  }

  async setLogins(
    operator: Principal,
    id: string,
    passwords: Logins,
    verify: () => Promise<Principal>,
  ) {
    return transaction(this.#pool, async (db) => {
      await this.#requireSupplied(db);
      await db.query("select pg_advisory_xact_lock(storage_control.workspace_lock_key($1))", [id]);
      const {
        rows: [pending],
      } = await db.query<PendingRequest>(
        "select * from storage_control.login_requests where id=$1 for update",
        [id],
      );
      const {
        rows: [workspace],
      } = await db.query<Workspace>(
        "select * from storage_control.workspaces where id=$1 for update",
        [id],
      );
      if (!pending && !workspace) throw workspaceNotFound();
      if (workspace?.state === "retired")
        throw conflict("A retired workspace cannot refresh its logins");
      const names = workspaceNames(id);
      if (
        workspace &&
        (workspace.namespace !== names.namespace ||
          ROLES.some((kind) => workspace[kind] !== names[kind]))
      )
        throw conflict("Workspace role mappings do not match its recorded namespace");
      await verifySuppliedLogins(db, names, workspace ? "provisioned" : "new");
      await this.#proveLogins(names, passwords);
      if ((await verify()).identityId !== operator.identityId)
        throw new ServiceError(403, "operator-required", "Operator access is required");
      const prior = pending?.credentials ?? workspace?.credentials;
      if (
        !prior ||
        ROLES.some(
          (kind) =>
            this.#sealer.open("storage-role", `${id}:${kind}`, prior[kind]) !== passwords[kind],
        )
      ) {
        const credentials = this.#sealLogins(id, passwords);
        if (pending)
          await db.query("update storage_control.login_requests set credentials=$2 where id=$1", [
            id,
            credentials,
          ]);
        else
          await db.query(
            `update storage_control.workspaces set credentials=credentials || $2::jsonb,
            credential_version=credential_version+1 where id=$1`,
            [id, credentials],
          );
        await audit(
          db,
          operator,
          pending ? "workspace.logins.enroll" : "workspace.logins.refresh",
          id,
        );
      }
      return { id, state: workspace?.state ?? "enrolled" };
    });
  }

  #loginUrl(login: string, password: string): string {
    const url = new URL(this.#url);
    url.username = login;
    // The URL setter preserves existing percent escapes. The driver decodes them on connection.
    url.password = encodeURIComponent(password);
    return url.href;
  }

  /** Each supplied password must sign in as its own login through the provisioner's server. */
  async #proveLogins(workspace: Pick<Workspace, Role>, passwords: Logins): Promise<void> {
    for (const kind of ROLES) {
      const pool = storagePool(this.#loginUrl(workspace[kind], passwords[kind]), this.#tls, 1);
      let signedIn = false;
      try {
        const { rows } = await pool.query<{ login: string; passwordAuth: boolean }>(
          `select session_user as login, split_part(system_user, ':', 1)
            in ('scram-sha-256', 'md5', 'password') as "passwordAuth"`,
        );
        signedIn = rows[0]?.login === workspace[kind] && rows[0].passwordAuth === true;
      } catch {
        signedIn = false;
      } finally {
        await pool.end().catch(() => {});
      }
      if (!signedIn)
        throw loginRefused(
          `The ${kind} login ${workspace[kind]} could not sign in to the Storage database with the supplied password; it needs CONNECT on that database`,
        );
    }
  }

  async canCreate(trustedSiteId: string, db: Queryer = this.#pool): Promise<boolean> {
    const { rowCount } = await db.query(
      "select from storage_control.creator_sites where trusted_site_id = $1 for key share",
      [trustedSiteId],
    );
    return rowCount === 1;
  }

  async list(principal: Principal): Promise<Workspace[]> {
    const { rows } = await this.#pool.query<Workspace>(
      `${authorityJoin} order by w.created_at, w.id`,
      subject(principal),
    );
    return rows.filter((workspace) => workspace.access);
  }

  async find(principal: Principal, id: string, db: Queryer = this.#pool): Promise<Workspace> {
    const {
      rows: [workspace],
    } = await db.query<Workspace>(`${authorityJoin} and w.id = $4`, [...subject(principal), id]);
    if (!workspace?.access) throw workspaceNotFound();
    return workspace;
  }

  async state(id: string): Promise<State | undefined> {
    const { rows } = await this.#pool.query<{ state: State }>(
      "select state from storage_control.workspaces where id=$1",
      [id],
    );
    return rows[0]?.state;
  }

  async current(w: Workspace, checkRevision: boolean, scoped?: Queryer) {
    if (scoped) {
      const { rows } = await scoped.query<{ current: boolean }>(
        "select storage_control.workspace_current($1,$2) as current",
        [w.credential_version, checkRevision ? w.revision : null],
      );
      return rows[0]?.current === true;
    }
    const result = await this.#pool.query(
      `select from storage_control.workspaces where id=$1 and credential_version=$2
       and ($3::int is null or revision=$3)`,
      [w.id, w.credential_version, checkRevision ? w.revision : null],
    );
    return result.rowCount === 1;
  }

  async #requestLogins(
    db: Queryer,
    principal: Principal,
    id: string,
    creationDigest: string,
    label: string,
  ) {
    const { rowCount } = await db.query(
      `insert into storage_control.login_requests
          (id, trusted_site_id, creator_id, creation_digest, label) values ($1,$2,$3,$4,$5)
          on conflict (id) do nothing`,
      [id, principal.trustedSiteId, principal.identityId, creationDigest, label],
    );
    if (rowCount) await audit(db, principal, "workspace.logins.request", id);
    const {
      rows: [pending],
    } = await db.query<PendingRequest>(
      "select * from storage_control.login_requests where id=$1 for update",
      [id],
    );
    if (
      !pending ||
      pending.creator_id !== principal.identityId ||
      pending.trusted_site_id !== principal.trustedSiteId
    )
      throw workspaceNotFound();
    if (pending.creation_digest !== creationDigest)
      throw conflict("Creation key has different input");
    return pending.credentials;
  }

  async create(
    principal: Principal,
    input: CreateWorkspace,
    verify: () => Promise<Principal>,
  ): Promise<Workspace | AwaitingLogins> {
    const label = input.label;
    const creationDigest = digest(
      JSON.stringify([
        label,
        input.attribution?.appId ?? null,
        input.attribution?.workbook ?? null,
      ]),
    );
    return transaction(this.#pool, async (db) => {
      const provisioning = await installedProvisioning(db, this.provisioning);
      const id = workspaceId(principal.identityId, input.creationKey);
      // The claimant's idempotency key spans every replica running against this installation.
      await db.query(
        "select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))",
        [`tdas.storage.create:${principal.identityId}:${input.creationKey}`],
      );
      const {
        rows: [prior],
      } = await db.query<Pick<Workspace, "id" | "creation_digest">>(
        `select id, creation_digest
        from storage_control.workspaces where creator_id = $1 and creation_key = $2`,
        [principal.identityId, input.creationKey],
      );
      if (prior) {
        if (prior.creation_digest !== creationDigest)
          throw conflict("Creation key has different input");
        return this.find(principal, prior.id, db);
      }
      if (!(await this.canCreate(principal.trustedSiteId, db)))
        throw new ServiceError(
          403,
          "storage-create-disabled",
          "Workspace creation is disabled for this Tableau site",
        );
      const names = workspaceNames(id);
      const { namespace, model, reader, editor } = names;
      const secret = () => randomBytes(32).toString("base64url");
      let sealed: Record<Role, SealedJson>;
      if (provisioning === "supplied") {
        const enrolled = await this.#requestLogins(db, principal, id, creationDigest, label);
        if (!enrolled) return { request: { id, state: "awaiting-logins" } };
        sealed = enrolled;
        const open = (role: Role) =>
          this.#sealer.open("storage-role", `${id}:${role}`, sealed[role]);
        const logins = { model: open("model"), reader: open("reader"), editor: open("editor") };
        // The host may have changed the accounts since the operator enrolled them.
        await verifySuppliedLogins(db, names);
        await this.#proveLogins(names, logins);
        const actor = await verify();
        if (
          actor.identityId !== principal.identityId ||
          actor.trustedSiteId !== principal.trustedSiteId
        )
          throw workspaceNotFound();
        await db.query("delete from storage_control.login_requests where id=$1", [id]);
      } else {
        const logins = { model: secret(), reader: secret(), editor: secret() };
        await createLogins(db, names, logins);
        sealed = this.#sealLogins(id, logins);
      }
      const proof = secret();
      const credentials = {
        ...sealed,
        proof: this.#sealer.seal("storage-role", `${id}:proof`, proof),
      };
      const {
        rows: [database],
      } = await db.query<{ name: string }>("select current_database() as name");
      if (!database) throw new Error("Storage database is unavailable");
      await provision(db, names, database.name);
      await db.query(
        `insert into storage_control.workspaces
        (id, namespace, model, reader, editor, credentials, journal_proof, home_deployment,
         home_site, owner_id, creator_id, creation_key, creation_digest, label, attribution)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11, $12, $13, $14)`,
        [
          id,
          namespace,
          model,
          reader,
          editor,
          credentials,
          Buffer.from(digest(proof), "hex"),
          ...subject(principal),
          input.creationKey,
          creationDigest,
          label,
          input.attribution ?? null,
        ],
      );
      await audit(db, principal, "workspace.create", id);
      return this.find(principal, id, db);
    });
  }

  secret(workspace: Workspace, kind: Role | "proof"): string {
    return this.#sealer.open(
      "storage-role",
      `${workspace.id}:${kind}`,
      workspace.credentials[kind],
    );
  }

  roleUrl(workspace: Workspace, role: Role): string {
    return this.#loginUrl(workspace[role], this.secret(workspace, role));
  }

  async ownerDetails(workspace: Workspace) {
    const [
      {
        rows: [policy],
      },
      { rows: migrations },
    ] = await Promise.all([
      this.#pool.query<{ accessVersion: number; siteAccess: DataAccess | null; grants: Grant[] }>(
        `select w.access_version as "accessVersion", w.site_access as "siteAccess",
          coalesce((select jsonb_agg(jsonb_build_object('identityId', g.identity_id, 'access', g.access)
            order by g.identity_id) from storage_control.grants g where g.workspace_id=w.id), '[]'::jsonb) as grants
        from storage_control.workspaces w where w.id=$1`,
        [workspace.id],
      ),
      this.#pool.query(
        `select migration_id as id, revision, predecessor, checksum,
        actor_id as "actorId", applied_at as "appliedAt" from storage_control.migrations
        where workspace_id = $1 and revision <= $2 order by revision`,
        [workspace.id, workspace.revision],
      ),
    ]);
    return {
      namespace: workspace.namespace,
      roles: { reader: workspace.reader, editor: workspace.editor },
      accessVersion: policy!.accessVersion,
      siteAccess: policy!.siteAccess,
      grants: policy!.grants,
      migrations,
    };
  }

  async setAccess(
    principal: Principal,
    id: string,
    input: { version: number; site: DataAccess | null; grants: Grant[] },
    validateGrants: (workspace: Workspace) => Promise<void>,
  ): Promise<Workspace> {
    return transaction(this.#pool, async (db) => {
      await db.query("select id from storage_control.workspaces where id = $1 for update", [id]);
      const workspace = await this.find(principal, id, db);
      owner(workspace);
      if (workspace.access_version !== input.version)
        throw conflict("Sharing changed. Reload the workspace before editing access.");
      await validateGrants(workspace);
      await db.query(
        `update storage_control.workspaces set site_access = $1, access_version = access_version + 1
        where id = $2`,
        [input.site, id],
      );
      await db.query("delete from storage_control.grants where workspace_id = $1", [id]);
      if (input.grants.length)
        await db.query(
          `insert into storage_control.grants (workspace_id, identity_id, access)
          select $1, x.id, x.access from unnest($2::uuid[], $3::text[]) x(id, access)`,
          [
            id,
            input.grants.map((grant) => grant.identityId),
            input.grants.map((grant) => grant.access),
          ],
        );
      await audit(db, principal, "workspace.access", id, {
        site: input.site,
        grants: input.grants,
      });
      return this.find(principal, id, db);
    });
  }

  async edit(
    principal: Principal,
    id: string,
    input: { label?: string | undefined; state?: "active" | "archived" | undefined },
  ): Promise<Workspace> {
    return transaction(this.#pool, async (db) => {
      await db.query("select id from storage_control.workspaces where id = $1 for update", [id]);
      const current = await this.find(principal, id, db);
      owner(current, false);
      if (current.state === "suspended")
        throw new ServiceError(409, "storage-workspace-suspended", "The workspace is suspended");
      await db.query(
        "update storage_control.workspaces set label=coalesce($1,label), state=coalesce($2,state) where id=$3",
        [input.label ?? null, input.state ?? null, id],
      );
      await audit(db, principal, "workspace.edit", id, input);
      return this.find(principal, id, db);
    });
  }

  async creatorSites() {
    const { rows } = await this.#pool.query<{ trusted_site_id: string }>(
      "select trusted_site_id from storage_control.creator_sites order by trusted_site_id",
    );
    return rows.map(({ trusted_site_id }) => trusted_site_id);
  }

  async setCreatorSite(operator: Principal, siteId: string, enabled: boolean) {
    return transaction(this.#pool, async (db) => {
      if (enabled)
        await db.query(
          "insert into storage_control.creator_sites values ($1) on conflict do nothing",
          [siteId],
        );
      else
        await db.query("delete from storage_control.creator_sites where trusted_site_id=$1", [
          siteId,
        ]);
      await audit(db, operator, "site.creation", siteId, { enabled });
      return { trustedSiteId: siteId, enabled };
    });
  }

  async operatorWorkspaces() {
    const { rows } = await this.#pool.query(`select id, label, home_deployment as "deploymentId",
      home_site as "siteId", owner_id as "ownerId", state, revision, created_at as "createdAt", purged_at as "purgedAt"
      from storage_control.workspaces order by created_at, id`);
    return rows;
  }

  async operate(
    principal: Principal,
    id: string,
    input: { state?: State | undefined; ownerId?: string | undefined },
    verify: (workspace: Workspace, ownerId: string | undefined) => Promise<void>,
  ) {
    return transaction(this.#pool, async (db) => {
      const {
        rows: [workspace],
      } = await db.query<Workspace>(
        "select * from storage_control.workspaces where id = $1 for update",
        [id],
      );
      if (!workspace) throw workspaceNotFound();
      if (workspace.state === "retired" && (input.state !== "retired" || input.ownerId))
        throw conflict("A retired workspace cannot be reopened");
      await verify(workspace, input.ownerId);
      const {
        rows: [changed],
      } = await db.query(
        `update storage_control.workspaces
        set state=coalesce($1,state), owner_id=coalesce($2,owner_id)
        where id=$3 returning id, label, state, owner_id as "ownerId", revision`,
        [input.state ?? null, input.ownerId ?? null, id],
      );
      await audit(db, principal, "workspace.operate", id, input);
      return changed;
    });
  }

  async purge(principal: Principal, id: string, verify: () => Promise<Principal>) {
    return transaction(this.#pool, async (db) => {
      const provisioning = await installedProvisioning(db, this.provisioning);
      await db.query(
        "select pg_catalog.pg_advisory_xact_lock(storage_control.workspace_lock_key($1))",
        [id],
      );
      const {
        rows: [w],
      } = await db.query<Workspace>(
        "select * from storage_control.workspaces where id=$1 for update",
        [id],
      );
      if (!w) throw workspaceNotFound();
      if ((await verify()).identityId !== principal.identityId)
        throw new ServiceError(403, "operator-required", "Operator access is required");
      if (w.state !== "retired") throw conflict("Retire the workspace before purging its data");
      const namespace = `w_${w.id.replaceAll("-", "")}`;
      const roles = [`${namespace}_model`, `${namespace}_reader`, `${namespace}_editor`];
      if (w.purged_at)
        return { id, state: w.state, purgedAt: w.purged_at, ...(await remaining(db, roles)) };
      if (
        w.namespace !== namespace ||
        [w.model, w.reader, w.editor].some((role, i) => role !== roles[i])
      )
        throw conflict("Workspace role mappings do not match its recorded namespace");
      // Roles must own only objects in this schema. A default ACL belongs to the role itself.
      // PostgreSQL's RESTRICT then guards objects belonging to other roles that depend on ours.
      const {
        rows: [ownership],
      } = await db.query<{ outside: boolean }>(
        `with owned as (
        select d.* from pg_shdepend d join pg_roles r on r.oid=d.refobjid
        where d.refclassid='pg_authid'::regclass and d.deptype='o' and r.rolname=any($1::name[])
      ), this_db as (select oid from pg_database where datname=current_database()),
      local_objects as materialized (
        select o.* from owned o join this_db d on d.oid=o.dbid where o.classid <> 'pg_default_acl'::regclass
      )
      select exists (select from owned o where o.dbid <> (select oid from this_db))
        or exists (select from local_objects o,
          lateral pg_identify_object(o.classid,o.objid,0) obj where obj.schema is distinct from $2) as outside`,
        [roles, namespace],
      );
      if (ownership?.outside)
        throw conflict("A workspace role owns an object outside its schema; purge is blocked");
      const roleList = roles.map(ident).join(", ");
      const created = provisioning === "create";
      // Remove the model defaults first so PostgreSQL does not revisit their grantees
      // while removing reader and editor grants from other objects. DROP OWNED also revokes
      // every privilege the logins hold here, including CONNECT, so a supplied login keeps
      // nothing in this database until its host removes it.
      try {
        await db.query(`${created ? `grant ${roleList} to current_user with inherit true;` : ""}
          drop owned by ${ident(w.model)} restrict;
          drop owned by ${ident(w.reader)}, ${ident(w.editor)} restrict;
          drop schema ${ident(namespace)} restrict;
          ${created ? `drop role ${roleList}` : ""}`);
      } catch (error) {
        if ((error as { code?: string }).code === "2BP01")
          throw conflict(
            "A PostgreSQL dependency prevents workspace purge; the database is unchanged",
          );
        throw error;
      }
      const {
        rows: [changed],
      } = await db.query(
        `update storage_control.workspaces set purged_at=clock_timestamp(),
        credentials='{}'::jsonb, journal_proof=''::bytea, site_access=null where id=$1
        returning id, state, purged_at as "purgedAt"`,
        [id],
      );
      await db.query("delete from storage_control.grants where workspace_id=$1", [id]);
      await audit(db, principal, "workspace.purge", id);
      return { ...changed, ...(await remaining(db, roles)) };
    });
  }
}

/** Logins a database host supplied are its to remove, and the purge result names those left. */
async function remaining(db: Queryer, roles: string[]) {
  const { rows } = await db.query<{ name: string }>(
    "select rolname as name from pg_roles where rolname = any($1::name[])",
    [roles],
  );
  const left = roles.filter((role) => rows.some(({ name }) => name === role));
  return left.length ? { loginsToRemove: left } : {};
}

export function owner(workspace: Workspace, active = true): void {
  if (workspace.access !== "owner")
    throw new ServiceError(403, "storage-owner-required", "Workspace owner access is required");
  if (active) requireActive(workspace);
}

export function requireActive(workspace: Workspace): void {
  if (workspace.state !== "active")
    throw new ServiceError(409, "storage-workspace-inactive", "The workspace is inactive");
}
