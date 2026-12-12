import { sql } from "kysely";
import {
  type Db,
  databaseTime,
  type Queryable,
  type Tx,
  transaction,
} from "../persistence/database.ts";
import type { Clock } from "../platform/clock.ts";
import { ServiceError } from "../platform/errors.ts";
import type { Log } from "../platform/log.ts";
import {
  type AdmissionPolicy,
  type AdmissionSite,
  siteKey,
  trustedSites,
} from "./admission-policy.ts";
import type { VerifiedTableauUser } from "./tableau-cloud.ts";
import type { GroupCheck } from "./tableau-membership.ts";
import type { Principal } from "./types.ts";

export {
  type AdmissionPolicy,
  activateAdmission,
  loadAdmissionPolicy,
} from "./admission-policy.ts";

type Caller = Pick<Principal, "identityId" | "trustedSiteId">;
export type AdmissionSubject = Caller & Pick<Principal, "identity" | "siteContentUrl" | "userName">;
type Admitted = AdmissionSubject & { admittedUntil?: Date };

type GrantedWork<T> = (tx: Tx, admittedUntil: Date | undefined) => Promise<T>;

/** Consumer transactions may use committed evidence only. */
class RefreshRequired extends ServiceError {
  readonly caller: Caller;

  constructor(caller: Caller) {
    super(503, "admission-unavailable", "Service access could not be verified", {
      upstream: "not-sent",
    });
    this.caller = caller;
  }
}

export interface Admission {
  require(subject: Caller, tx?: Tx): Promise<void>;
  requireStored(identityId: string, trustedSiteId?: string, tx?: Tx): Promise<Admitted>;
  withGrant<T>(caller: Caller, work: GrantedWork<T>): Promise<T>;
  isRestricted(): Promise<boolean>;
}

/** An owner check failed definitively. Handler errors can use the same public codes. */
export class AdmissionDenied extends ServiceError {
  constructor(code: "admission-denied" | "site-not-trusted", message: string) {
    super(403, code, message, { upstream: "not-sent" });
  }
}

export function admissionDenied(): ServiceError {
  return new AdmissionDenied("admission-denied", "This Tableau account cannot use this service");
}

function unavailable(): ServiceError {
  return new ServiceError(503, "admission-unavailable", "Service access could not be verified", {
    upstream: "not-sent",
  });
}

const GROUP_LIFETIME_MS = 5 * 60_000;

export class InstallationAdmission implements Admission {
  readonly #db: Db;
  readonly #clock: Clock;
  readonly #log: Log;
  readonly #revision: string;
  readonly #sites: Map<string, AdmissionSite>;
  readonly #checkGroups: GroupCheck | undefined;

  constructor(options: {
    db: Db;
    clock: Clock;
    log: Log;
    policy?: AdmissionPolicy;
    checkGroups?: GroupCheck;
  }) {
    this.#db = options.db;
    this.#clock = options.clock;
    this.#log = options.log;
    const policy = options.policy ?? trustedSites;
    this.#revision = policy.revision;
    this.#sites = new Map(policy.sites.map((rule) => [siteKey(rule), rule]));
    this.#checkGroups = options.checkGroups;
  }

  #active(db: Queryable) {
    const query = db.selectFrom("admission_policy").select("revision").where("id", "=", 1);
    return db.isTransaction ? query.forShare() : query;
  }

  #assertActive(revision: string | null | undefined): void {
    if (revision !== this.#revision) {
      this.#log.error("Admission policy differs from the active host configuration");
      throw unavailable();
    }
  }

  async isRestricted(): Promise<boolean> {
    const current = await this.#active(this.#db).executeTakeFirst();
    this.#assertActive(current?.revision);
    return this.#sites.size > 0;
  }

  async require(subject: Caller, tx?: Tx): Promise<void> {
    await this.requireStored(subject.identityId, subject.trustedSiteId, tx);
  }

  async requireStored(identityId: string, trustedSiteId?: string, tx?: Tx): Promise<Admitted> {
    // With no policy the trust and revision check is a single statement.
    if (!this.#sites.size) return this.#subject(tx ?? this.#db, identityId, trustedSiteId);
    const check = (t: Tx) => this.#decide(t, identityId, trustedSiteId, tx === undefined);
    const result = tx ? await check(tx) : await transaction(this.#db, check);
    if (!result) throw admissionDenied();
    return result;
  }

  // Roll back local changes and release every consumer lock before joining a refresh.
  // A new transaction must establish current trust, revision and membership again.
  async transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await transaction(this.#db, work);
    } catch (error) {
      if (!(error instanceof RefreshRequired)) throw error;
      await this.require(error.caller);
      return transaction(this.#db, work);
    }
  }

  /** Keep site and policy stable through publication. Only recheck inside rollback-safe work. */
  withGrant<T>(caller: Caller, work: GrantedWork<T>): Promise<T> {
    return this.transaction(async (tx) => {
      const { admittedUntil } = await this.requireStored(
        caller.identityId,
        caller.trustedSiteId,
        tx,
      );
      return work(tx, admittedUntil);
    });
  }

  /** A delegation names one continuous period of access, independent of browser sessions.
   * It never authorizes work without the ordinary, current admission check. */
  withDelegation<T>(
    caller: Caller,
    work: (id: string, admittedUntil?: Date) => Promise<T>,
  ): Promise<T> {
    return this.withGrant(caller, async (tx, admittedUntil) => {
      await tx
        .insertInto("admission_delegations")
        .values({ identity_id: caller.identityId, trusted_site_id: caller.trustedSiteId })
        .onConflict((oc) => oc.doNothing())
        .execute();
      const grant = await tx
        .selectFrom("admission_delegations")
        .select("id")
        .where("identity_id", "=", caller.identityId)
        .where("trusted_site_id", "=", caller.trustedSiteId)
        .forShare()
        .executeTakeFirst();
      if (!grant) throw admissionDenied();
      return work(grant.id, admittedUntil);
    });
  }

  /** Only the live Tableau callback may consume a previously unbound name. */
  async bindVerified(tx: Tx, deploymentId: string, verified: VerifiedTableauUser): Promise<void> {
    this.#assertActive((await this.#active(tx).executeTakeFirst())?.revision);
    const rule = this.#sites.get(siteKey({ deploymentId, siteId: verified.siteId }));
    if (!rule?.usernames.includes(verified.userName)) return;
    await tx
      .insertInto("admission_bindings")
      .values({
        deployment_id: rule.deploymentId,
        site_id: rule.siteId,
        user_name: verified.userName,
        user_id: verified.userId,
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
  }

  async #subject(
    db: Queryable,
    identityId: string,
    trustedSiteId?: string,
  ): Promise<AdmissionSubject> {
    const query = db
      .selectFrom("identities as i")
      .innerJoin("trusted_sites as t", (join) =>
        join
          .onRef("t.deployment_id", "=", "i.deployment_id")
          .onRef("t.site_id", "=", "i.site_id")
          .on("t.enabled", "=", true),
      )
      .select([
        this.#active(db).as("revision"),
        "t.id as trusted_site_id",
        "i.deployment_id",
        "i.site_id",
        "i.user_id",
        "i.user_name",
        "i.site_content_url",
      ])
      .where("i.id", "=", identityId);
    const row = await (db.isTransaction ? query.forShare("t") : query).executeTakeFirst();
    if (!row || (trustedSiteId !== undefined && trustedSiteId !== row.trusted_site_id))
      throw new AdmissionDenied("site-not-trusted", "The Tableau site is no longer trusted");
    this.#assertActive(row.revision);
    return {
      identityId,
      trustedSiteId: row.trusted_site_id,
      identity: { deploymentId: row.deployment_id, siteId: row.site_id, userId: row.user_id },
      userName: row.user_name,
      siteContentUrl: row.site_content_url,
    };
  }

  async #decide(
    tx: Tx,
    identityId: string,
    trustedSiteId: string | undefined,
    refresh: boolean,
  ): Promise<Admitted | undefined> {
    const subject = await this.#subject(tx, identityId, trustedSiteId);
    const rule = this.#sites.get(siteKey(subject.identity));
    if (!rule) return undefined;
    if (rule.usernames.length) {
      const bound = await tx
        .selectFrom("admission_bindings")
        .select("user_id")
        .where("deployment_id", "=", rule.deploymentId)
        .where("site_id", "=", rule.siteId)
        .where("user_id", "=", subject.identity.userId)
        .executeTakeFirst();
      if (bound) return subject;
    }
    if (!rule.groups.length) return undefined;
    try {
      const decision = await this.#groupDecision(tx, subject, rule.groups, refresh);
      return decision.allowed ? { ...subject, admittedUntil: decision.until } : undefined;
    } catch (error) {
      if (error instanceof RefreshRequired) throw error;
      if (!(error instanceof ServiceError && error.code === "admission-unavailable"))
        this.#log.warn("Tableau group membership could not be verified", {
          deploymentId: subject.identity.deploymentId,
          siteId: subject.identity.siteId,
        });
      throw unavailable();
    }
  }

  async #cached(tx: Tx, identityId: string) {
    // Use the shared database clock for freshness. Translate only the remaining lifetime
    // to a local timeout, taking the local timestamp before the round trip.
    const before = this.#clock.now().getTime();
    const row = await tx
      .selectFrom("admission_decisions")
      .select([
        "allowed",
        sql<number>`floor(extract(epoch from (expires_at - clock_timestamp())) * 1000)::integer`.as(
          "remaining",
        ),
      ])
      .where("identity_id", "=", identityId)
      .where("revision", "=", this.#revision)
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .executeTakeFirst();
    if (!row) return undefined;
    const until = new Date(before + row.remaining);
    if (until <= this.#clock.now()) return undefined;
    return { allowed: row.allowed, until };
  }

  async #groupDecision(
    tx: Tx,
    subject: AdmissionSubject,
    groups: readonly string[],
    refresh: boolean,
  ) {
    const cached = await this.#cached(tx, subject.identityId);
    if (cached) return cached;
    if (!refresh) throw new RefreshRequired(subject);
    if (!this.#checkGroups) throw unavailable();
    // One refresh per identity across replicas. Waiters share the result or report
    // unavailability if the refresh failed, instead of retrying an outage in series.
    const key = sql`hashtextextended(${subject.identityId}, 7342012)`;
    const lock = await sql<{
      acquired: boolean;
    }>`select pg_try_advisory_xact_lock(${key}) as acquired`.execute(tx);
    const acquired = lock.rows[0]?.acquired;
    if (!acquired) await sql`select pg_advisory_xact_lock_shared(${key})`.execute(tx);
    const refreshed = await this.#cached(tx, subject.identityId);
    if (refreshed) return refreshed;
    if (!acquired) throw unavailable();
    const started = await databaseTime(tx);
    const allowed = await this.#checkGroups(subject, groups);
    if (!allowed)
      await tx
        .deleteFrom("admission_delegations")
        .where("identity_id", "=", subject.identityId)
        .execute();
    const decision = {
      revision: this.#revision,
      allowed,
      expires_at: new Date(started.getTime() + GROUP_LIFETIME_MS),
    };
    await tx
      .insertInto("admission_decisions")
      .values({ identity_id: subject.identityId, ...decision })
      .onConflict((oc) => oc.column("identity_id").doUpdateSet(decision))
      .execute();
    const current = await this.#cached(tx, subject.identityId);
    if (!current) throw unavailable();
    return current;
  }
}
