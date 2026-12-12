import type pg from "pg";
import type { Principal } from "../identity/types.ts";
import type { SealedJson } from "../persistence/schema.ts";
import { ServiceError } from "../platform/errors.ts";
import type { HostBinding } from "./install.ts";
import { type PendingEnrollment, ROLES, workspaceNames } from "./login-requests.ts";
import type { CreateWorkspace, Role } from "./registry.ts";

/** A grant must survive withdrawal of site access so the worker can clean up its own logins. */
export const installAutomation = `
create table storage_control.host_status (
  singleton boolean primary key default true check (singleton),
  heartbeat_at timestamptz,
  checked_at timestamptz,
  verified_at timestamptz,
  inventory text[]
);
insert into storage_control.host_status default values;
create table storage_control.host_operations (
  id uuid primary key,
  creator_id uuid not null,
  delegation_id uuid not null,
  trusted_site_id uuid not null,
  deployment_id text not null,
  site_id text not null,
  user_id text not null,
  creation_key text not null,
  creation_digest text not null,
  label text not null,
  attribution jsonb,
  actor_id uuid not null,
  generation int not null default 1,
  revision int not null default 1,
  expires_at timestamptz not null default clock_timestamp() + interval '24 hours',
  operation text not null default 'create' check (operation in ('create','active','rotate','cleanup','closed')),
  disposition text check (disposition in ('expired','canceled','purged')),
  state text not null default 'waiting' check (state in ('waiting','running','retrying','blocked','ready','completed')),
  observed_at timestamptz not null default clock_timestamp(),
  step text not null default 'reserved',
  reason text,
  attempts int not null default 0,
  due_at timestamptz not null default clock_timestamp(),
  lease uuid,
  lease_until timestamptz,
  intent jsonb,
  ownership jsonb not null default '{}',
  rotated text[] not null default '{}',
  credentials jsonb,
  unique (creator_id, creation_key)
);
-- Worker leases and ready checks alone do not change what an operator reviews.
create function storage_control.advance_host_revision() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  new.revision := old.revision + 1;
  return new;
end $$;
revoke execute on function storage_control.advance_host_revision() from public;
create trigger advance_host_revision before update on storage_control.host_operations
for each row when (old.generation <> new.generation or old.state <> new.state
  or old.intent is distinct from new.intent or old.attempts <> new.attempts)
execute function storage_control.advance_host_revision();
`;

type Queryer = Pick<pg.PoolClient, "query">;
type HostRoles = Partial<Record<Role, string>>;
export type HostOperation = {
  id: string;
  creator_id: string;
  delegation_id: string;
  trusted_site_id: string;
  deployment_id: string;
  site_id: string;
  user_id: string;
  creation_key: string;
  creation_digest: string;
  generation: number;
  revision: number;
  operation: "create" | "rotate" | "cleanup" | "active" | "closed";
  disposition: "expired" | "canceled" | "purged" | null;
  state: "waiting" | "running" | "retrying" | "blocked" | "ready" | "completed";
  observed_at: Date;
  intent: { action: "create" | "rotate" | "cleanup"; role: Role } | null;
  ownership: HostRoles;
  rotated: Role[];
  credentials: Record<Role, SealedJson> | null;
};
const conflict = (message: string) => new ServiceError(409, "storage-conflict", message);
function ended(row: HostOperation, reason = row.disposition ?? "expired") {
  const expired = reason === "expired";
  // An expired or revoked grant can be observed before the worker advances it to cleanup.
  const restartGeneration = row.operation === "create" ? row.generation + 1 : row.generation;
  return new ServiceError(
    409,
    expired ? "storage-request-expired" : "storage-request-canceled",
    `The workspace request ${expired ? "expired" : "was canceled"}. Restart after cleanup.`,
    { restartGeneration },
  );
}

export async function hostAudit(db: Queryer, id: string, event: string) {
  await db.query(
    `insert into storage_control.audit (actor_id, action, target, detail)
       select actor_id, $2, id, jsonb_build_object('operation',operation,'generation',generation,'revision',revision,
         'state',state,'step',step,'reason',reason,'disposition',disposition)
       from storage_control.host_operations where id=$1`,
    [id, `workspace.host.${event}`],
  );
}

/** Names are deterministic. Only a recorded role identity on this database proves ownership. */
async function ownsLogins(db: Queryer, id: string, ownership: HostRoles) {
  const names = workspaceNames(id);
  const { rows } = await db.query<{ name: string; id: string }>(
    "select rolname as name, oid::text as id from pg_roles where rolname=any($1::name[])",
    [ROLES.map((role) => names[role])],
  );
  return ROLES.every((role) =>
    rows.some((row) => row.name === names[role] && row.id === ownership[role]),
  );
}

export async function checkOwned(db: Queryer, id: string, ownership: HostRoles) {
  if (!(await ownsLogins(db, id, ownership)))
    throw conflict("The host login identities no longer match this workspace");
}

/** A prior call with no recorded result cannot be discarded when authority is withdrawn. */
export async function cancelGrants(
  db: Queryer,
  reason: "expired" | "canceled",
  filter: { id: string } | { site: string },
  actorId?: string,
) {
  const { rows } = await db.query<{ id: string; state: string }>(
    `update storage_control.host_operations set operation='cleanup', disposition=$2, credentials=null,
      state=case when intent is null then 'waiting' else 'blocked' end,
      reason=case when intent is not null then 'outcome-unknown' end,
      lease=null, lease_until=null, due_at=clock_timestamp(), observed_at=clock_timestamp(),
      actor_id=coalesce($3,actor_id), generation=generation+1, attempts=0
      where ${"id" in filter ? "id" : "trusted_site_id"}=$1 and operation='create' returning id,state`,
    ["id" in filter ? filter.id : filter.site, reason, actorId ?? null],
  );
  for (const row of rows) await hostAudit(db, row.id, reason);
  return rows;
}

const LIMIT = 120;
const HEADROOM = 3;
export async function hostCapacity(db: Queryer, demand?: "new" | string[]) {
  // All new reservations serialize on the inventory row. An in-flight allocation may already be
  // visible in the inventory, so charge the union of occupied and committed names exactly once.
  const {
    rows: [probe],
  } = await db.query<{
    inventory: string[] | null;
    heartbeat_at: Date | null;
    verified_at: Date | null;
    ready: boolean;
  }>(`select *, inventory is not null and heartbeat_at > clock_timestamp()-interval '60 seconds'
      and verified_at > clock_timestamp()-interval '90 seconds' as ready
    from storage_control.host_status${demand === "new" ? " for update" : ""}`);
  const { rows } = await db.query<{ id: string }>(
    "select id from storage_control.host_operations where operation <> 'closed'",
  );
  const names = new Set(probe?.inventory);
  // A newer concurrent probe may already have replaced the dispatch observation.
  // Charge both until the next verified inventory rather than undercount either.
  if (Array.isArray(demand)) for (const name of demand) names.add(name);
  const used = names.size;
  for (const row of rows) {
    const roles = workspaceNames(row.id);
    for (const role of ROLES) names.add(roles[role]);
  }
  const ready = probe?.ready === true;
  const remaining = LIMIT - HEADROOM - names.size;
  // External administrators can consume capacity after a reservation. Pause before touching
  // another credential if the latest inventory can no longer honor the existing commitments.
  if (demand && (!ready || remaining < (demand === "new" ? ROLES.length : 0)))
    throw new ServiceError(
      503,
      "storage-host-unavailable",
      ready ? "The Storage host is full" : "The Storage host is unavailable",
      { retryAfterSeconds: 30 },
    );
  return {
    heartbeatAt: probe?.heartbeat_at ?? null,
    lastVerifiedAt: probe?.verified_at ?? null,
    ready,
    capacity: {
      limit: LIMIT,
      headroom: HEADROOM,
      used: ready ? used : null,
      reserved: ready ? names.size - used : null,
      availableWorkspaces: ready ? Math.max(0, Math.floor(remaining / ROLES.length)) : 0,
    },
  };
}

async function locked(db: Queryer, id: string, revision?: number) {
  const {
    rows: [row],
  } = await db.query<HostOperation & { expired: boolean }>(
    "select *, expires_at<=clock_timestamp() as expired from storage_control.host_operations where id=$1 for update",
    [id],
  );
  if (!row) throw conflict("The request is not managed by this database host");
  if (revision !== undefined && row.revision !== revision)
    throw conflict("The host operation changed. Review Storage status again.");
  return row;
}

export class Automation {
  readonly appId: string;
  readonly addonId: string;

  constructor({ appId, addonId }: HostBinding) {
    this.appId = appId;
    this.addonId = addonId;
  }

  async operation(db: Queryer, id: string) {
    const { rows } = await db.query<Pick<HostOperation, "operation">>(
      "select operation from storage_control.host_operations where id=$1",
      [id],
    );
    return rows[0]?.operation;
  }

  async request(
    db: pg.PoolClient,
    principal: Principal,
    id: string,
    creationDigest: string,
    input: CreateWorkspace,
    delegation: string,
  ): Promise<
    { credentials: Record<Role, SealedJson>; mode: "managed" } | PendingEnrollment | ServiceError
  > {
    // Most polls only need a snapshot; they must not wait behind an external mutation.
    const {
      rows: [prior],
    } = await db.query<HostOperation & { expired: boolean }>(
      "select *, expires_at<=clock_timestamp() as expired from storage_control.host_operations where id=$1",
      [id],
    );
    const { deploymentId, siteId, userId } = principal.identity;
    if (prior) {
      if (
        prior.creator_id !== principal.identityId ||
        prior.trusted_site_id !== principal.trustedSiteId ||
        prior.deployment_id !== deploymentId ||
        prior.site_id !== siteId ||
        prior.user_id !== userId ||
        prior.creation_key !== input.creationKey ||
        prior.creation_digest !== creationDigest
      )
        throw conflict("Creation key has different input or creator");
      if (prior.operation === "create") {
        if (prior.expired) throw ended(prior);
        if (prior.delegation_id !== delegation) {
          await cancelGrants(db, "canceled", { id });
          return ended(await locked(db, id), "canceled");
        }
        // A lost restart response can be replayed only against the creation it started.
        if (
          input.restartGeneration !== undefined &&
          prior.generation !== input.restartGeneration + 1
        )
          throw conflict("The workspace request has changed");
        if (prior.state === "blocked")
          throw conflict("Host enrollment needs operator reconciliation");
        if (prior.state === "ready") {
          await db.query("select pg_advisory_xact_lock(storage_control.workspace_lock_key($1))", [
            id,
          ]);
          const row = await locked(db, id);
          if (row.operation !== "create" || row.expired) throw ended(row);
          if (!row.credentials || row.state !== "ready")
            throw conflict("Enrollment changed during verification");
          if (!(await ownsLogins(db, id, row.ownership)))
            return this.blockEnrollment(db, id, "ownership-conflict");
          // Retain the locked grant if the final identity check must undo schema publication.
          await db.query("savepoint before_provision");
          return { credentials: row.credentials, mode: "managed" };
        }
        if (prior.state === "completed")
          throw conflict("The workspace request has already completed");
        return {
          request: { id, state: prior.state, retryAfterSeconds: 2, observedAt: prior.observed_at },
        };
      }
      if (
        prior.operation !== "closed" ||
        prior.generation !== input.restartGeneration ||
        prior.disposition === "purged"
      )
        throw ended(prior);
    } else if (input.restartGeneration !== undefined) {
      throw conflict("Only a canceled or expired host request can restart");
    }
    await hostCapacity(db, "new");
    const {
      rows: [pending],
    } = await db.query<{ observed_at: Date }>(
      `insert into storage_control.host_operations
        (id,creator_id,trusted_site_id,deployment_id,site_id,user_id,creation_key,creation_digest,label,attribution,actor_id,delegation_id)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$2,$12)
        on conflict (id) do update set operation='create', state='waiting', actor_id=$2, delegation_id=$12,
          generation=host_operations.generation+1, expires_at=clock_timestamp()+interval '24 hours',
          observed_at=clock_timestamp(),due_at=clock_timestamp(),reason=null,disposition=null,
          step='reserved', attempts=0
        where host_operations.operation='closed' and host_operations.disposition in ('expired','canceled')
          and host_operations.generation=$11 and host_operations.ownership='{}'::jsonb and host_operations.intent is null
        returning observed_at`,
      [
        id,
        principal.identityId,
        principal.trustedSiteId,
        deploymentId,
        siteId,
        userId,
        input.creationKey,
        creationDigest,
        input.label,
        input.attribution ?? null,
        input.restartGeneration ?? null,
        delegation,
      ],
    );
    if (!pending) throw conflict("The workspace request is still being reconciled");
    await hostAudit(db, id, "reserve");
    return {
      request: {
        id,
        state: "waiting" as const,
        retryAfterSeconds: 2,
        observedAt: pending.observed_at,
      },
    };
  }

  // The activation transaction still holds the workspace and operation locks. Revoke any
  // outstanding ready-state lease so a delayed worker cannot restore the failed enrollment.
  async blockEnrollment(
    db: Queryer,
    id: string,
    reason: "ownership-conflict" | "verification-failed",
  ) {
    await db.query(
      `update storage_control.host_operations set state='blocked', reason=$2, credentials=null,
        lease=null, lease_until=null, observed_at=clock_timestamp() where id=$1`,
      [id, reason],
    );
    await hostAudit(db, id, "pause");
    return conflict(
      "The host enrollment could not be verified. Ask a Storage operator to check the logins.",
    );
  }

  async activate(db: pg.PoolClient, id: string, delegation: string) {
    const row = await locked(db, id);
    if (row.operation !== "create" || row.state !== "ready")
      throw conflict("Host enrollment is not ready");
    if (row.delegation_id !== delegation) throw ended(row, "canceled");
    if (!(await ownsLogins(db, id, row.ownership))) {
      await db.query("rollback to savepoint before_provision");
      return this.blockEnrollment(db, id, "ownership-conflict");
    }
    const result = await db.query(
      `update storage_control.host_operations set operation='active',state='completed',credentials=null,
      lease=null,lease_until=null,observed_at=clock_timestamp(),step='activated'
      where id=$1 and expires_at>clock_timestamp()`,
      [id],
    );
    if (!result.rowCount) throw ended(row);
    await hostAudit(db, id, "activate");
  }

  async disableSite(db: pg.PoolClient, siteId: string, actorId: string) {
    await cancelGrants(db, "canceled", { site: siteId }, actorId);
  }

  async cancel(db: pg.PoolClient, id: string, actorId: string, revision: number) {
    await locked(db, id, revision);
    const [result] = await cancelGrants(db, "canceled", { id }, actorId);
    if (!result) throw conflict("Only an outstanding workspace request can be canceled");
    return result;
  }

  async retry(db: pg.PoolClient, id: string, actorId: string, revision: number) {
    const row = await locked(db, id, revision);
    if (row.state !== "blocked" && row.state !== "retrying")
      throw conflict("The host operation is not awaiting a retry");
    // The operator confirms any previous call has settled. A name still present after an unknown
    // create must be resolved at the host, never adopted as proof of ownership.
    if (row.intent?.action === "create") {
      const name = workspaceNames(id)[row.intent.role];
      if ((await db.query("select from pg_roles where rolname=$1", [name])).rowCount)
        throw conflict("An unverified login still exists at the host");
    }
    await db.query(
      `update storage_control.host_operations set state='waiting',intent=case when state='retrying' then intent end,reason=null,
      actor_id=$2,attempts=0,due_at=clock_timestamp(),observed_at=clock_timestamp() where id=$1`,
      [id, actorId],
    );
    await hostAudit(db, id, "retry");
    return { id, state: "waiting" };
  }

  async #schedule(
    db: pg.PoolClient,
    id: string,
    actorId: string,
    action: "rotate" | "cleanup",
    revision?: number,
  ) {
    const row = await locked(db, id, revision);
    if (row.operation !== "active")
      throw conflict("The workspace has an outstanding host operation");
    await checkOwned(db, id, row.ownership);
    await db.query(
      `update storage_control.host_operations set operation=$2,actor_id=$3,
      generation=generation+1,state='waiting',rotated='{}',attempts=0,reason=null,
      disposition=case when $2='cleanup' then 'purged' end,observed_at=clock_timestamp(),due_at=clock_timestamp()
      where id=$1`,
      [id, action, actorId],
    );
    await hostAudit(db, id, action);
    return { id, state: "waiting" };
  }

  rotate(db: pg.PoolClient, id: string, actorId: string, revision: number) {
    return this.#schedule(db, id, actorId, "rotate", revision);
  }

  purged(db: pg.PoolClient, id: string, actorId: string) {
    return this.#schedule(db, id, actorId, "cleanup");
  }

  async status(db: Queryer) {
    const host = await hostCapacity(db);
    const { rows: operations } =
      await db.query(`select id, operation, state, disposition, reason, step,
      observed_at as "observedAt", attempts, generation, revision, intent->>'action' as "pendingAction", expires_at as "expiresAt", intent->>'role' as "pendingRole"
      from storage_control.host_operations order by observed_at desc,id`);
    return { appId: this.appId, addonId: this.addonId, ...host, operations };
  }
}
