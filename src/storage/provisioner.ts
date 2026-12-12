import { randomUUID } from "node:crypto";
import type pg from "pg";
import { ServiceError } from "../platform/errors.ts";
import type { Log } from "../platform/log.ts";
import {
  cancelGrants,
  checkOwned,
  type HostOperation,
  hostAudit,
  hostCapacity,
} from "./automation.ts";
import { type HostDispatch, HostError, hostRoleId, type StorageHost } from "./host.ts";
import { type HostBinding, installedProvisioning } from "./install.ts";
import { ROLES, workspaceNames } from "./login-requests.ts";
import {
  type Logins,
  type Registry,
  type Role,
  requireFreshAdmission,
  type StorageAuthorization,
  transaction,
  type Workspace,
} from "./registry.ts";

type Options = HostBinding & {
  pool: pg.Pool;
  registry: Registry;
  host: StorageHost;
  authorization: StorageAuthorization;
  log: Log;
};
type Intent = NonNullable<HostOperation["intent"]>;
type Claim = { row: HostOperation; lease: string; intent: Intent | null; dispatched: boolean };

// Preserve the stop signal across the host adapter's error boundary.
class Shutdown extends HostError {
  constructor() {
    super("unavailable");
  }
}

function nextIntent(row: HostOperation): Intent | null {
  if (row.intent) return row.intent;
  const action = row.operation;
  if (action === "active" || action === "closed") return null;
  const role = ROLES.find((kind) => {
    if (action === "create") return !row.ownership[kind];
    if (action === "rotate") return !row.rotated.includes(kind);
    return !!row.ownership[kind];
  });
  return role ? { action, role } : null;
}

function failure(row: HostOperation, armed: boolean, error: unknown) {
  // Adapter failures reported before dispatch can be retried or corrected without guessing
  // about the side effect. Preserve any older intent that still needs reconciliation.
  if (error instanceof HostError && error.kind === "unavailable")
    return { state: "retrying", reason: "host-unavailable", keepIntent: !!row.intent };
  if (error instanceof HostError && error.kind === "conflict")
    return { state: "blocked", reason: "ownership-conflict", keepIntent: !!row.intent };
  if (armed) {
    // A second look can prove an owned login was rotated or removed. An unacknowledged
    // create has no such identity, so it always needs an operator.
    const blocked = row.operation === "create" || !!row.intent;
    return { state: blocked ? "blocked" : "retrying", reason: "outcome-unknown", keepIntent: true };
  }
  if (error instanceof ServiceError && error.code === "storage-host-unavailable")
    return { state: "retrying", reason: "capacity-unavailable", keepIntent: false };
  if (error instanceof ServiceError && error.code === "storage-login-unavailable")
    return { state: "retrying", reason: "login-unavailable", keepIntent: false };
  if (error instanceof ServiceError && error.code === "admission-unavailable")
    return { state: "retrying", reason: "admission-unavailable", keepIntent: false };
  if (error instanceof ServiceError && (error.status === 409 || error.status === 422))
    return { state: "blocked", reason: "verification-failed", keepIntent: false };
  return { state: "retrying", reason: "host-check-failed", keepIntent: false };
}

async function inventoryStarted(db: pg.Pool | pg.PoolClient) {
  const { rows } = await db.query<{ started: string }>("select clock_timestamp()::text as started");
  return rows[0]!.started;
}

async function recordInventory(
  db: pg.Pool | pg.PoolClient,
  inventory: string[] | null,
  started: string,
) {
  await db.query(
    `update storage_control.host_status set heartbeat_at=clock_timestamp(),
    checked_at=$2::timestamptz,inventory=$1,
    verified_at=case when $1::text[] is not null then clock_timestamp() else verified_at end
    where checked_at is null or checked_at <= $2::timestamptz`,
    [inventory, started],
  );
}

/** Rotation first closes admissions under the workspace lock. Old idle pool sessions may still exist. */
async function drainSessions(db: pg.PoolClient, ids: string[]) {
  const sessions =
    "from pg_stat_activity where datname=current_database() and usesysid=any($1::oid[])";
  await db.query(`select pg_terminate_backend(pid, 2000) ${sessions}`, [ids]);
  await db.query("select pg_stat_clear_snapshot()");
  if ((await db.query(`select ${sessions}`, [ids])).rowCount) throw new HostError("unavailable");
}

/** Each worker advances one durable role intent at a time, independently of Jobs and author sessions. */
export class StorageProvisioner {
  readonly #options: Options;
  #timer: NodeJS.Timeout | undefined;
  #running: Promise<void> | undefined;
  #stopping = false;
  #nextProbe = 0;
  #qualified = false;

  constructor(options: Options) {
    this.#options = options;
  }

  start() {
    if (this.#timer) return;
    this.#stopping = false;
    const tick = () => {
      if (this.#running) return;
      this.#running = this.runOnce()
        .catch(() => this.#options.log.warn("Storage host worker unavailable"))
        .finally(() => {
          this.#running = undefined;
        });
    };
    this.#timer = setInterval(tick, 2000);
    this.#timer.unref();
    tick();
  }

  async stop() {
    this.#stopping = true;
    clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#running;
  }

  #requireRunning() {
    if (this.#stopping) throw new Shutdown();
  }

  async #checkInventory(db: pg.Pool | pg.PoolClient, read: () => Promise<string[]>) {
    // Start each observation on the database clock immediately before the read.
    // Concurrent checks publish in start order, independent of locks and completion.
    const started = await inventoryStarted(db);
    let inventory: string[];
    try {
      inventory = await read();
      if (!inventory.includes("default") || new Set(inventory).size !== inventory.length)
        throw new HostError("unavailable");
    } catch (error) {
      await recordInventory(db, null, started);
      this.#nextProbe = 0;
      throw error;
    }
    await recordInventory(db, inventory, started);
    return inventory;
  }

  async #probe() {
    const { pool, host } = this.#options;
    await transaction(pool, async (db) => {
      await installedProvisioning(db, "supplied", this.#options);
      if (this.#stopping) return;
      if (Date.now() < this.#nextProbe) {
        await db.query(`update storage_control.host_status set heartbeat_at=clock_timestamp()
          where heartbeat_at<clock_timestamp()-interval '10 seconds'`);
        return;
      }
      const started = await inventoryStarted(db);
      let checked = false;
      let inventory: string[] | null = null;
      try {
        inventory = await host.inventory((read) => {
          checked = true;
          return this.#checkInventory(db, read);
        });
      } catch {
        // Unlike a create preflight, a periodic probe verifies the whole target.
        // Preserve withdrawal when target resolution fails before the inventory read.
        if (!checked) await recordInventory(db, null, started);
        this.#options.log.warn("Storage host verification failed");
      }
      this.#qualified = !!inventory;
      this.#nextProbe = Date.now() + (inventory ? 30000 : 10000);
    });
  }

  async #claim(): Promise<Claim | undefined> {
    return transaction(this.#options.pool, async (db) => {
      const {
        rows: [row],
      } = await db.query<HostOperation & { expired: boolean }>(
        `select *,expires_at<=clock_timestamp() as expired from storage_control.host_operations
         where operation in ('create','rotate','cleanup') and (lease is null or lease_until<=clock_timestamp())
           and ((operation='create' and expires_at<=clock_timestamp()) or
             ($1 and state<>'blocked' and due_at<=clock_timestamp()))
         order by due_at,id limit 1 for update skip locked`,
        [this.#qualified],
      );
      if (!row || this.#stopping) return;
      if (row.operation === "create" && row.expired) {
        await cancelGrants(db, "expired", { id: row.id });
        return;
      }
      const lease = randomUUID();
      const intent = nextIntent(row);
      await db.query(
        `update storage_control.host_operations set lease=$2,lease_until=clock_timestamp()+interval '120 seconds',
        observed_at=clock_timestamp(), state=case when state='ready' then state else 'running' end where id=$1`,
        [row.id, lease],
      );
      return { row, lease, intent, dispatched: false };
    });
  }

  async runOnce() {
    await this.#probe();
    if (this.#stopping) return;
    const claim = await this.#claim();
    if (!claim) return;
    const { row, intent } = claim;
    try {
      // Inspection reads credentials privately. Keep multiple sequential CLI launches outside
      // both database transactions, then check fresh authority and login proofs before enrollment.
      const passwords =
        !intent && row.operation !== "cleanup" && row.state !== "ready"
          ? await this.#inspect(row)
          : undefined;
      this.#requireRunning();
      await this.#advance(claim, passwords);
    } catch (error) {
      await this.#fail(claim, error);
    }
  }

  /** Fresh access does not restore an interrupted creation grant. */
  #authorized<T>(row: HostOperation, work: (until?: Date) => Promise<T>) {
    return this.#options.authorization(row.creator_id, row.trusted_site_id, (delegation, until) => {
      if (row.delegation_id !== delegation)
        throw new ServiceError(403, "admission-denied", "The creation grant was revoked");
      return work(until);
    });
  }

  async #advance(claim: Claim, passwords: Logins | undefined) {
    const { row, intent } = claim;
    const { pool, registry } = this.#options;
    await transaction(
      pool,
      async (db) => {
        await installedProvisioning(db, "supplied", this.#options);
        // Match publication's lock order: creator site, workspace, then current core authority.
        if (row.operation === "create" && !(await registry.canCreate(row.trusted_site_id, db)))
          throw new ServiceError(403, "storage-create-disabled", "Workspace creation is disabled");
        await db.query("select pg_advisory_xact_lock(storage_control.workspace_lock_key($1))", [
          row.id,
        ]);
        let workspace: Workspace | undefined;
        if (row.operation === "rotate" || row.disposition === "purged") {
          workspace = (
            await db.query<Workspace>(
              "select * from storage_control.workspaces where id=$1 for update",
              [row.id],
            )
          ).rows[0];
          if (
            !workspace ||
            (row.operation === "rotate"
              ? workspace.state === "retired"
              : workspace.state !== "retired" || !workspace.purged_at)
          )
            throw new HostError("conflict");
        }
        if (!intent || row.intent) await this.#lockClaim(db, claim);
        this.#requireRunning();
        const step = intent
          ? await this.#mutate(db, row, intent, this.#dispatch(db, claim), workspace)
          : await this.#finish(db, row, workspace, passwords);
        await this.#save(db, claim, step);
      },
      // Login proof and audit writes may outlive the grant. The operation row stays
      // locked until commit, so only its deadline can still change the decision.
      row.operation === "create" && !intent
        ? (db, commit) =>
            this.#authorized(row, async (until) => {
              const current = await db.query(
                "select from storage_control.host_operations where id=$1 and expires_at>clock_timestamp()",
                [row.id],
              );
              if (!current.rowCount)
                throw new ServiceError(
                  409,
                  "storage-request-expired",
                  "The workspace request expired",
                );
              requireFreshAdmission(until);
              await commit();
            })
        : undefined,
    );
  }

  async #lockClaim(db: pg.PoolClient, { row, lease }: Claim) {
    const {
      rows: [current],
    } = await db.query<{ expired: boolean }>(
      `select expires_at<=clock_timestamp() as expired from storage_control.host_operations
        where id=$1 and generation=$2 and lease=$3 and lease_until>clock_timestamp() for update`,
      [row.id, row.generation, lease],
    );
    if (!current) throw new HostError("unavailable");
    if (row.operation === "create" && current.expired)
      throw new ServiceError(409, "storage-request-expired", "The workspace request expired");
  }

  #dispatch(db: pg.PoolClient, claim: Claim): HostDispatch {
    const { row, lease, intent } = claim;
    const { pool } = this.#options;
    return async <T>(inventory: string[], send: () => Promise<T>) => {
      this.#requireRunning();
      let settlement: Promise<unknown> | undefined;
      const issue = async (until?: Date) => {
        if (row.operation === "create") await hostCapacity(db, inventory);
        this.#requireRunning();
        // Commit intent independently so a crash after dispatch cannot erase it.
        const armed = await pool.query(
          `update storage_control.host_operations set intent=$4
           where id=$1 and generation=$2 and lease=$3 and lease_until>clock_timestamp()
             and intent is null and (operation<>'create' or expires_at>clock_timestamp())`,
          [row.id, row.generation, lease, intent],
        );
        await this.#lockClaim(db, claim);
        if (!armed.rowCount) throw new HostError("conflict");
        requireFreshAdmission(until);
        this.#requireRunning();
        claim.dispatched = true;
        // Start the command under the grant, but release the core locks before waiting
        // for Heroku. Observe an early rejection even while the core transaction commits.
        const response = send();
        settlement = Promise.allSettled([response]);
        return { response };
      };
      if (row.operation !== "create") return (await issue()).response;
      try {
        return (await this.#authorized(row, issue)).response;
      } catch (error) {
        // If commit failed after dispatch, keep the Storage lock until the call settles.
        await settlement;
        throw error;
      }
    };
  }

  async #save(db: pg.PoolClient, claim: Claim, step: string) {
    const { row, lease } = claim;
    const saved = await db.query(
      `update storage_control.host_operations set lease=null,lease_until=null,
        intent=null,reason=null,attempts=0,observed_at=clock_timestamp(),step=$2,
        state=case when operation in ('active','closed') then 'completed' when credentials is not null then 'ready' else 'waiting' end,
        due_at=clock_timestamp()+case when credentials is null then interval '0 seconds' else interval '1 minute' end
        where id=$1 and lease=$3 and lease_until>clock_timestamp()`,
      [row.id, step, lease],
    );
    if (!saved.rowCount) throw new HostError("unknown");
    if (row.state !== "ready") await hostAudit(db, row.id, step);
  }

  async #mutate(
    db: pg.PoolClient,
    row: HostOperation,
    { action, role }: Intent,
    dispatch: HostDispatch,
    workspace?: Workspace,
  ) {
    const { host, registry } = this.#options;
    const check = (read: () => Promise<string[]>) => this.#checkInventory(this.#options.pool, read);
    const name = workspaceNames(row.id)[role];
    if (action !== row.operation) throw new HostError("unknown");
    if (action === "create") {
      if (row.intent) {
        // Heroku does not return a recoverable request identifier for create. Even a matching
        // name cannot distinguish a lost success from another administrator's credential.
        if (await host.inspect(name, check)) throw new HostError("conflict");
        throw new HostError("unknown");
      }
      const credential = await host.create(name, dispatch, check);
      await db.query(
        `update storage_control.host_operations set ownership=ownership || $2::jsonb where id=$1`,
        [row.id, { [role]: credential.id }],
      );
    } else {
      const expected = row.ownership[role];
      if (!expected) throw new HostError("conflict");
      const login = await hostRoleId(db, name, expected);
      this.#requireRunning();
      if (action === "cleanup") {
        if (login) {
          if (row.intent) throw new HostError("unknown");
          await host.destroy(name, expected, dispatch, check);
        } else if (await host.inspect(name, check)) throw new HostError("conflict");
        if (
          (
            await db.query("select from pg_roles where rolname=$1 or oid::text=$2", [
              name,
              expected,
            ])
          ).rowCount
        )
          throw new HostError("unknown");
        await db.query(
          "update storage_control.host_operations set ownership=ownership - $2::text where id=$1",
          [row.id, role],
        );
      } else {
        if (!workspace || !login || workspace[role] !== name) throw new HostError("conflict");
        const updated = row.intent
          ? await host.inspect(name, check)
          : await host.rotate(name, expected, dispatch, check);
        if (updated?.id !== expected || updated.password === registry.secret(workspace, role))
          throw new HostError("unknown");
        await db.query(
          "update storage_control.host_operations set rotated=array_append(rotated,$2) where id=$1",
          [row.id, role],
        );
      }
    }
    return `${action}-${role}`;
  }

  async #inspect(row: HostOperation) {
    const names = workspaceNames(row.id);
    const read = async (role: Role) => {
      this.#requireRunning();
      const login = await this.#options.host.inspect(names[role], (read) =>
        this.#checkInventory(this.#options.pool, read),
      );
      if (!login || login.id !== row.ownership[role]) throw new HostError("conflict");
      return login.password;
    };
    return {
      model: await read("model"),
      reader: await read("reader"),
      editor: await read("editor"),
    };
  }

  async #finish(
    db: pg.PoolClient,
    row: HostOperation,
    workspace: Workspace | undefined,
    passwords: Logins | undefined,
  ) {
    if (row.operation === "cleanup") {
      await db.query("update storage_control.host_operations set operation='closed' where id=$1", [
        row.id,
      ]);
      return "cleaned";
    }
    if (row.state === "ready") return "enrolled";
    if (!passwords) throw new HostError("conflict");
    const { registry } = this.#options;
    await checkOwned(db, row.id, row.ownership);
    const credentials = await registry.verifyLogins(
      db,
      row.id,
      passwords,
      workspace ? "provisioned" : "new",
      "managed",
    );
    if (workspace) {
      await registry.verifyRetiredPasswords(workspace);
      await drainSessions(db, Object.values(row.ownership));
      await db.query(
        `update storage_control.workspaces set credentials=credentials||$2::jsonb,credential_version=credential_version+1
        where id=$1`,
        [row.id, credentials],
      );
      await db.query(
        "update storage_control.host_operations set operation='active',rotated='{}' where id=$1",
        [row.id],
      );
      return "rotated";
    }
    await db.query("update storage_control.host_operations set credentials=$2 where id=$1", [
      row.id,
      credentials,
    ]);
    return "enrolled";
  }

  async #fail(claim: Claim, error: unknown) {
    const { row, lease } = claim;
    await transaction(this.#options.pool, async (db) => {
      const {
        rows: [current],
      } = await db.query<{ intent: Intent | null }>(
        `select intent from storage_control.host_operations where id=$1 and generation=$2
        and lease=$3 and lease_until>clock_timestamp() for update`,
        [row.id, row.generation, lease],
      );
      if (!current) return;
      if (error instanceof Shutdown && !claim.dispatched) {
        // Undo only this lease's preparation. Earlier uncertain intent still needs reconciliation.
        await db.query(
          `update storage_control.host_operations set lease=null,lease_until=null,state=$2,
            intent=$3,observed_at=clock_timestamp() where id=$1`,
          [row.id, row.state === "running" ? "waiting" : row.state, row.intent],
        );
        return;
      }
      if (
        row.operation === "create" &&
        error instanceof ServiceError &&
        (error.status === 403 || error.code === "storage-request-expired")
      ) {
        if (current.intent && !row.intent && !claim.dispatched)
          await db.query("update storage_control.host_operations set intent=null where id=$1", [
            row.id,
          ]);
        await cancelGrants(db, error.code === "storage-request-expired" ? "expired" : "canceled", {
          id: row.id,
        });
        return;
      }
      const { state, reason, keepIntent } = failure(
        row,
        !!current.intent && (claim.dispatched || !!row.intent),
        error,
      );
      await db.query(
        `update storage_control.host_operations set lease=null,lease_until=null,
        state=$2,reason=$3,intent=case when $4 then intent end,observed_at=clock_timestamp(),
        due_at=clock_timestamp()+make_interval(secs=>least(300,5*power(2,least(attempts,6)))),attempts=attempts+1
        where id=$1`,
        [row.id, state, reason, keepIntent],
      );
      await hostAudit(db, row.id, "pause");
    });
  }
}
