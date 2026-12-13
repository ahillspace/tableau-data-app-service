import { createHash } from "node:crypto";
import canonicalize from "canonicalize";
import { sql } from "kysely";
import type { JobHandlerDefinition } from "../connections/extensions.ts";
import type { ConnectionService } from "../connections/service.ts";
import { actorOf, type Principal } from "../identity/types.ts";
import { writeAudit } from "../persistence/audit.ts";
import {
  type Db,
  isUniqueViolation,
  type Queryable,
  transaction,
} from "../persistence/database.ts";
import type { Clock } from "../platform/clock.ts";
import { invalid, notFound, ServiceError, type ServiceErrorBody } from "../platform/errors.ts";
import { inexactJsonIntegers } from "../platform/json-integers.ts";
import type { Log } from "../platform/log.ts";
import { hashToken, sameSecret } from "../platform/secrets.ts";
import {
  FINISHED_STATES,
  type Job,
  type JobLimits,
  type JobState,
  outstandingTask,
  type Submission,
} from "./types.ts";

const KEY_PATTERN = /^[\x21-\x7e]{1,200}$/;
const REMOTE_CANCEL_MS = 10_000;

/** The canonical JSON of a value and its byte length, or a field error when it is not JSON. */
export function canonicalJson(value: unknown): { text: string; bytes: number } {
  let text: string | undefined;
  try {
    text = canonicalize(value);
  } catch {
    text = undefined;
  }
  if (text !== undefined) {
    // JSONB cannot represent NUL or unpaired UTF-16 surrogates, even in object keys.
    const pending: unknown[] = [JSON.parse(text)];
    while (pending.length) {
      const item = pending.pop();
      if (typeof item === "string" && /[\u0000\ud800-\udfff]/u.test(item)) {
        text = undefined;
        break;
      }
      if (Array.isArray(item)) {
        // Array indexes need no validation, and parsed JSON primitives other than strings are safe.
        for (const value of item) {
          if (typeof value === "string" || (value !== null && typeof value === "object"))
            pending.push(value);
        }
      } else if (item && typeof item === "object") {
        for (const [key, value] of Object.entries(item)) pending.push(key, value);
      }
    }
  }
  if (text === undefined) throw invalid([{ path: "input", rule: "json" }], "The input is not JSON");
  return { text, bytes: Buffer.byteLength(text) };
}

export function inputHash(canonical: string): string {
  return createHash("sha256").update(canonical).digest("hex");
}

/** The limits a handler runs under: the installation's, lowered by any the handler declares. */
export function limitsFor(installation: JobLimits, handler: JobHandlerDefinition): JobLimits {
  const own = handler.limits ?? {};
  return {
    ...installation,
    inputBytes: Math.min(installation.inputBytes, own.inputBytes ?? Number.POSITIVE_INFINITY),
    resultBytes: Math.min(installation.resultBytes, own.resultBytes ?? Number.POSITIVE_INFINITY),
    runtimeSeconds: Math.min(
      installation.runtimeSeconds,
      own.runtimeSeconds ?? Number.POSITIVE_INFINITY,
    ),
  };
}

const JOB_COLUMNS = [
  "j.id",
  "j.handler",
  "j.definition_id",
  "j.app_id",
  "j.submission_key",
  "j.input_hash",
  "j.state",
  "j.progress",
  "j.attempt",
  "j.external_task_id",
  "j.cancel_requested",
  "j.remote_effects_unknown",
  "j.error",
  "j.created_at",
  "j.started_at",
  "j.finished_at",
  "j.result_expires_at",
  "i.deployment_id",
  "i.site_id",
  "i.user_id",
] as const;

type ReadRow = {
  id: string;
  handler: string;
  definition_id: string | null;
  app_id: string;
  submission_key: string;
  input_hash: string;
  state: JobState;
  progress: unknown;
  attempt: number;
  external_task_id: string | null;
  cancel_requested: boolean;
  remote_effects_unknown: boolean;
  error: unknown;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  result_expires_at: Date | null;
  deployment_id: string;
  site_id: string;
  user_id: string;
};

function toJob(row: ReadRow, resultAvailable: boolean): Job {
  return {
    id: row.id,
    handler: row.handler,
    definitionId: row.definition_id ?? "",
    owner: { deploymentId: row.deployment_id, siteId: row.site_id, userId: row.user_id },
    appId: row.app_id,
    submissionKey: row.submission_key,
    state: row.state,
    attempt: row.attempt,
    ...(row.progress !== null && row.progress !== undefined ? { progress: row.progress } : {}),
    ...(row.external_task_id ? { externalTaskId: row.external_task_id } : {}),
    cancelRequested: row.cancel_requested,
    remoteEffectsUnknown: row.remote_effects_unknown,
    ...(row.state === "succeeded" && row.result_expires_at
      ? { result: { available: resultAvailable, expiresAt: row.result_expires_at.toISOString() } }
      : {}),
    ...(row.error ? { error: row.error as ServiceErrorBody["error"] } : {}),
    createdAt: row.created_at.toISOString(),
    ...(row.started_at ? { startedAt: row.started_at.toISOString() } : {}),
    ...(row.finished_at ? { finishedAt: row.finished_at.toISOString() } : {}),
  };
}

export type JobsOptions = {
  db: Db;
  connections: ConnectionService;
  limits: JobLimits;
  publicOrigin: string;
  clock: Clock;
  log: Log;
};

/** Jobs: admission, reading, cancellation and external task callbacks. Workers run them. */
export class JobService {
  readonly #db: Db;
  readonly #connections: ConnectionService;
  readonly #limits: JobLimits;
  readonly #origin: string;
  readonly #clock: Clock;
  readonly #log: Log;

  constructor(options: JobsOptions) {
    this.#db = options.db;
    this.#connections = options.connections;
    this.#limits = options.limits;
    this.#origin = options.publicOrigin;
    this.#clock = options.clock;
    this.#log = options.log;
  }

  get limits(): JobLimits {
    return this.#limits;
  }

  #handler(name: string): { handler: JobHandlerDefinition } {
    const found = this.#connections.definitions.extensions.handler(name);
    if (!found) throw notFound("handler-not-found", `No Job handler is named ${name}`);
    return found;
  }

  callbackUrl(jobId: string): string {
    return `${this.#origin}/v1/jobs/callbacks/${jobId}`;
  }

  /**
   * Admits a Job. The row is committed before this returns, so a caller told `accepted` has a Job.
   * The same submission key with the same input returns the existing Job.
   */
  async submit(
    principal: Principal,
    submission: Submission,
    jsonBody?: string,
  ): Promise<{ job: Job; created: boolean }> {
    if (principal.kind !== "app" || !principal.appId)
      throw new ServiceError(
        403,
        "app-session-required",
        "Jobs are submitted from a Data App session",
      );
    const errors = [];
    if (typeof submission.handler !== "string" || !submission.handler)
      errors.push({ path: "handler", rule: "required" });
    if (typeof submission.definitionId !== "string" || !submission.definitionId)
      errors.push({ path: "definition", rule: "required" });
    if (typeof submission.submissionKey !== "string" || !KEY_PATTERN.test(submission.submissionKey))
      errors.push({ path: "key", rule: "printable-1-200" });
    if (errors.length) throw invalid(errors);
    if (jsonBody !== undefined) {
      const errors = inexactJsonIntegers(jsonBody, "input");
      if (errors.length)
        throw invalid(
          errors,
          "A Job integer changed during JSON parsing. Use a quoted decimal string.",
        );
    }
    const canonical = canonicalJson(submission.input ?? null);
    const hash = inputHash(canonical.text);
    const existing = await this.#bySubmissionKey(
      principal.identityId,
      submission.handler,
      submission.submissionKey,
    );
    if (existing) {
      await this.#connections.admission.require(principal);
      return { job: await this.#existing(existing, hash, submission.definitionId), created: false };
    }

    const { handler } = this.#handler(submission.handler);
    const limits = limitsFor(this.#limits, handler);
    if (canonical.bytes > limits.inputBytes)
      throw new ServiceError(
        413,
        "input-too-large",
        `The input is larger than ${limits.inputBytes} bytes`,
      );
    const inputErrors = handler.validateInput?.(submission.input ?? null) ?? [];
    if (inputErrors.length) throw invalid(inputErrors, "The input is invalid");

    const definition = await this.#connections.definitions.get(submission.definitionId);
    if (!definition) throw notFound("definition-not-found", "No such definition");
    if (!handler.appliesTo(definition))
      throw invalid(
        [{ path: "definition", rule: "handler-applicability" }],
        "The handler cannot use this definition",
      );

    // The caller must be able to use the definition now; the Job later runs with the owner's current connection.
    await this.#connections.checkout(principal, submission.definitionId);
    const now = this.#clock.now();
    let id: string;
    try {
      const row = await this.#db
        .insertInto("jobs")
        .values({
          handler: handler.name,
          definition_id: submission.definitionId,
          owner_identity_id: principal.identityId,
          app_id: principal.appId,
          submission_key: submission.submissionKey,
          input_hash: hash,
          input: canonical.text,
          state: "queued",
          attempt: 0,
          run_after: now,
          cancel_requested: false,
          remote_effects_unknown: false,
          created_at: now,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      id = row.id;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const raced = await this.#bySubmissionKey(
        principal.identityId,
        handler.name,
        submission.submissionKey,
      );
      if (!raced) throw error;
      return { job: await this.#existing(raced, hash, submission.definitionId), created: false };
    }
    this.#log.info("job admitted", {
      jobId: id,
      handler: handler.name,
      definitionId: submission.definitionId,
    });
    return { job: (await this.#read(id)) as Job, created: true };
  }

  async #existing(row: ReadRow, hash: string, definitionId: string): Promise<Job> {
    if (row.input_hash !== hash || row.definition_id !== definitionId)
      throw new ServiceError(
        409,
        "submission-key-conflict",
        "This submission key was used with different input",
      );
    return toJob(row, await this.#resultAvailable(row));
  }

  #query(db: Queryable = this.#db) {
    return db
      .selectFrom("jobs as j")
      .innerJoin("identities as i", "i.id", "j.owner_identity_id")
      .select(JOB_COLUMNS);
  }

  async #bySubmissionKey(
    owner: string,
    handler: string,
    key: string,
  ): Promise<ReadRow | undefined> {
    return (await this.#query()
      .where("j.owner_identity_id", "=", owner)
      .where("j.handler", "=", handler)
      .where("j.submission_key", "=", key)
      .executeTakeFirst()) as ReadRow | undefined;
  }

  async #resultAvailable(row: Pick<ReadRow, "id" | "state">): Promise<boolean> {
    if (row.state !== "succeeded") return false;
    const result = await this.#db
      .selectFrom("job_results")
      .select("job_id")
      .where("job_id", "=", row.id)
      .where("expires_at", ">", this.#clock.now())
      .executeTakeFirst();
    return result !== undefined;
  }

  async #read(id: string, owner?: string): Promise<Job | undefined> {
    let query = this.#query().where("j.id", "=", id);
    if (owner) query = query.where("j.owner_identity_id", "=", owner);
    const row = (await query.executeTakeFirst()) as ReadRow | undefined;
    return row ? toJob(row, await this.#resultAvailable(row)) : undefined;
  }

  /** The owner reads their Job from any Data App; no connection is needed. */
  async get(principal: Principal, id: string): Promise<Job> {
    const job = isUuid(id) ? await this.#read(id, principal.identityId) : undefined;
    if (!job) throw notFound("job-not-found", "No such Job");
    return job;
  }

  async list(filter: {
    owner?: string;
    state?: string | undefined;
    handler?: string | undefined;
    limit?: number | undefined;
    before?: string | undefined;
  }): Promise<Job[]> {
    let query = this.#query()
      .orderBy("j.created_at", "desc")
      .orderBy("j.id", "desc")
      .limit(Math.min(Math.max(filter.limit ?? 100, 1), 1000));
    if (filter.owner) query = query.where("j.owner_identity_id", "=", filter.owner);
    if (filter.state) query = query.where("j.state", "=", filter.state as JobState);
    if (filter.handler) query = query.where("j.handler", "=", filter.handler);
    if (filter.before !== undefined) {
      if (!isUuid(filter.before)) throw invalid([{ path: "before", rule: "job-id" }]);
      let cursorQuery = this.#query().where("j.id", "=", filter.before);
      if (filter.owner) cursorQuery = cursorQuery.where("j.owner_identity_id", "=", filter.owner);
      const cursor = await cursorQuery.executeTakeFirst();
      if (!cursor) throw invalid([{ path: "before", rule: "retained-job-id" }]);
      query = query.where((eb) =>
        eb.or([
          eb("j.created_at", "<", cursor.created_at),
          eb.and([eb("j.created_at", "=", cursor.created_at), eb("j.id", "<", cursor.id)]),
        ]),
      );
    }
    const rows = (await query.execute()) as ReadRow[];
    const now = this.#clock.now();
    const succeeded = rows.filter((r) => r.state === "succeeded").map((r) => r.id);
    const available = new Set(
      succeeded.length
        ? (
            await this.#db
              .selectFrom("job_results")
              .select("job_id")
              .where("job_id", "in", succeeded)
              .where("expires_at", ">", now)
              .execute()
          ).map((r) => r.job_id)
        : [],
    );
    return rows.map((r) => toJob(r, available.has(r.id)));
  }

  listOwn(
    principal: Principal,
    filter: { state?: string; limit?: number; before?: string } = {},
  ): Promise<Job[]> {
    return this.list({ ...filter, owner: principal.identityId });
  }

  /** A finished Job's result. A record that outlived its result says `result-expired`. */
  async result(principal: Principal, id: string): Promise<unknown> {
    const job = await this.get(principal, id);
    if (!FINISHED_STATES.includes(job.state))
      throw new ServiceError(409, "job-not-finished", "The Job has not finished");
    if (job.state !== "succeeded")
      throw new ServiceError(409, "job-has-no-result", `The Job ended ${job.state}`);
    const row = await this.#db
      .selectFrom("job_results")
      .select(["result", "expires_at"])
      .where("job_id", "=", id)
      .where("expires_at", ">", this.#clock.now())
      .executeTakeFirst();
    if (!row || row.expires_at.getTime() <= this.#clock.now().getTime())
      throw new ServiceError(410, "result-expired", "The Job's result is no longer kept");
    return row.result;
  }

  /** The owner cancels their own Job. */
  async cancelOwn(principal: Principal, id: string): Promise<Job> {
    await this.get(principal, id);
    return this.#cancel(id, actorOf(principal));
  }

  /** An operator cancels any Job. */
  async cancelAny(operator: Principal, id: string): Promise<Job> {
    if (!isUuid(id) || !(await this.#read(id))) throw notFound("job-not-found", "No such Job");
    return this.#cancel(id, actorOf(operator), true);
  }

  /**
   * A queued or waiting Job ends at once. A running Job's worker sees the request on its next lease
   * renewal and aborts the handler; the Job ends `cancelled` when the handler returns, or when it
   * asks to wait. The row is locked while the state is read, so a cancel never falls between a
   * running Job's check and its move to waiting.
   */
  async #cancel(id: string, actor: string, audit = false): Promise<Job> {
    const now = this.#clock.now();
    const ended = await transaction(this.#db, async (tx) => {
      const row = await tx
        .selectFrom("jobs")
        .select([
          "state",
          "handler",
          "external_task_id",
          "external_task_settled",
          "owner_identity_id",
          "definition_id",
          "earlier_effects_unknown",
        ])
        .where("id", "=", id)
        .forUpdate()
        .executeTakeFirst();
      if (!row) return undefined;
      if (audit)
        await writeAudit(tx, {
          actor,
          action: "job.cancel",
          target: id,
          detail: {
            state: row.state === "queued" || row.state === "waiting" ? "cancelled" : row.state,
          },
        });
      if (row.state === "running") {
        await tx.updateTable("jobs").set({ cancel_requested: true }).where("id", "=", id).execute();
        return undefined;
      }
      if (row.state !== "queued" && row.state !== "waiting") return undefined;
      // A Job that has started an external task (waiting on it, or queued to check it) may still
      // have that task running.
      const remote = outstandingTask(row) !== null;
      await tx
        .updateTable("jobs")
        .set({
          state: "cancelled",
          cancel_requested: true,
          remote_effects_unknown: remote || row.earlier_effects_unknown,
          callback_verifier_hash: null,
          resume: null,
          resuming: null,
          lease_owner: null,
          lease_expires_at: null,
          finished_at: now,
          record_expires_at: new Date(now.getTime() + this.#limits.recordRetentionSeconds * 1000),
        })
        .where("id", "=", id)
        .execute();
      return { ...row, remote };
    });
    if (ended) {
      this.#log.info("job cancelled", { jobId: id, actor });
      if (ended.remote && ended.external_task_id && ended.definition_id)
        await this.cancelExternalTask(id, {
          handler: ended.handler,
          externalTaskId: ended.external_task_id,
          owner: ended.owner_identity_id,
          definitionId: ended.definition_id,
        });
    }
    return (await this.#read(id)) as Job;
  }

  /**
   * Asks a cancelled Job's handler to stop its external task. A confirmed-stopped result settles the task, so the Job's
   * remote effects are unknown afterwards only if an earlier attempt left them so; failure is logged
   * and the flag stays.
   */
  async cancelExternalTask(
    id: string,
    task: { handler: string; externalTaskId: string; owner: string; definitionId: string },
  ): Promise<void> {
    const handler = this.#connections.definitions.extensions.handler(task.handler)?.handler;
    if (!handler?.cancel) return;
    const controller = new AbortController();
    const { signal } = controller;
    const deadline = performance.now() + REMOTE_CANCEL_MS;
    const timeoutError = new DOMException(
      "Remote cancellation exceeded its deadline",
      "TimeoutError",
    );
    const expired = Promise.withResolvers<never>();
    const expire = () => {
      expired.reject(timeoutError);
      controller.abort(timeoutError);
    };
    const checkDeadline = () => {
      if (performance.now() >= deadline) expire();
      signal.throwIfAborted();
    };
    const timer = setTimeout(expire, Math.max(0, deadline - performance.now()));
    try {
      const cancellation = (async () => {
        const caller = await this.#connections.admission.requireStored(task.owner);
        checkDeadline();
        const definition = await this.#connections.definitions.get(task.definitionId);
        checkDeadline();
        if (!definition || !handler.appliesTo(definition)) return;
        const fetch = this.#connections.extensionContext(definition, signal, caller).fetch;
        return handler.cancel!({
          externalTaskId: task.externalTaskId,
          checkout: async () => {
            checkDeadline();
            const lease = await this.#connections.checkout(
              caller,
              task.definitionId,
              signal,
              undefined,
              definition.generation,
            );
            checkDeadline();
            return lease;
          },
          fetch: async (...args) => {
            checkDeadline();
            return fetch(...args);
          },
          signal,
        });
      })();
      // Bound the wait even when trusted handler code ignores its cooperative abort signal.
      // Keep persistence outside the raced work so late completion cannot change the Job.
      const outcome = await Promise.race([cancellation, expired.promise]);
      checkDeadline();
      if (outcome?.kind !== "confirmed-stopped") return;
      await this.#db
        .updateTable("jobs")
        .set({ remote_effects_unknown: sql<boolean>`earlier_effects_unknown` })
        .where("id", "=", id)
        .execute();
    } catch (error) {
      this.#log.warn("remote cancel failed", { jobId: id, handler: task.handler, error });
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  /**
   * An external task's callback. The verifier is single use. A Job that is still running (the task
   * finished before the wait was recorded) keeps the body and resumes as soon as the wait is recorded.
   */
  async callback(
    id: string,
    verifier: string | undefined,
    body: unknown,
    jsonBody?: string,
  ): Promise<void> {
    const rejected = (status: number, reason: string) => {
      this.#log.warn("job callback rejected", { jobId: id, reason });
      return new ServiceError(
        status,
        "job-callback-invalid",
        "The callback does not match a waiting Job",
      );
    };
    if (!isUuid(id)) throw rejected(404, "unknown-job");
    const row = await this.#db
      .selectFrom("jobs")
      .select(["state", "callback_verifier_hash", "handler"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) throw rejected(404, "unknown-job");
    if (FINISHED_STATES.includes(row.state)) throw rejected(404, "finished");
    if (
      !verifier ||
      !row.callback_verifier_hash ||
      !sameSecret(hashToken(verifier), row.callback_verifier_hash)
    )
      throw rejected(401, "verifier-mismatch");
    const limit = limitsFor(this.#limits, this.#handler(row.handler).handler).inputBytes;
    if (jsonBody !== undefined) {
      const errors = inexactJsonIntegers(jsonBody);
      if (errors.length)
        throw invalid(
          errors,
          "A Job integer changed during JSON parsing. Use a quoted decimal string.",
        );
    }
    const canonical = canonicalJson(body ?? null);
    if (canonical.bytes > limit)
      throw new ServiceError(
        413,
        "input-too-large",
        `The callback body is larger than ${limit} bytes`,
      );
    const now = this.#clock.now();
    const updated = await this.#db
      .updateTable("jobs")
      .set({
        resume: canonical.text,
        callback_verifier_hash: null,
        state: sql<JobState>`case when state = 'waiting' then 'queued' else state end`,
        run_after: sql<Date>`case when state = 'waiting' then ${now}::timestamptz else run_after end`,
      })
      .where("id", "=", id)
      .where("state", "in", ["waiting", "running", "queued"])
      .where("callback_verifier_hash", "=", row.callback_verifier_hash)
      .returning("id")
      .executeTakeFirst();
    if (!updated) throw rejected(404, "raced");
    this.#log.info("job callback accepted", { jobId: id });
  }
}

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
