import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { JobHandlerDefinition, JobStepResult } from "../connections/extensions.ts";
import type { ConnectionService } from "../connections/service.ts";
import { AdmissionDenied } from "../identity/admission.ts";
import { type Db, databaseTime, type Tx, transaction } from "../persistence/database.ts";
import type { Clock } from "../platform/clock.ts";
import { ServiceError, type ServiceErrorBody } from "../platform/errors.ts";
import type { Log } from "../platform/log.ts";
import { hashToken, randomToken } from "../platform/secrets.ts";
import { canonicalJson, type JobService, limitsFor } from "./service.ts";
import { type JobLimits, type JobState, outstandingTask } from "./types.ts";

export type WorkerOptions = {
  db: Db;
  connections: ConnectionService;
  jobs: JobService;
  clock: Clock;
  log: Log;
  concurrency: number;
  /** How long a claim is held without renewal. */
  leaseMs?: number;
  /** How often a running Job's lease is renewed and its cancel flag read. */
  renewMs?: number;
  /** How often the worker looks for due Jobs when idle. */
  pollMs?: number;
  /** Rows deleted per statement by retention cleanup. */
  batchSize?: number;
  /** Disposal grace after abort; the whole worker exits if trusted handler code does not settle. */
  abortGraceMs?: number;
};

type Claimed = {
  id: string;
  /** This claim's fencing token, written as the lease owner; every later write is guarded by it. */
  lease: string;
  handler: string;
  definition_id: string | null;
  owner_identity_id: string;
  input: unknown;
  /** The callback body this attempt runs with; meaningful only when `has_resume` is true. */
  resumed: unknown;
  has_resume: boolean;
  attempt: number;
  deadline_at: Date;
  /** The external task an earlier attempt started, if any. */
  external_task_id: string | null;
  external_task_settled: boolean;
};

/** What a claim's row says once this worker holds its lock, with the time read after the lock. */
type Locked = {
  now: Date;
  deadline: Date;
  pastDeadline: boolean;
  cancelRequested: boolean;
  /** An earlier attempt of this Job ended in a way the provider may have acted on. */
  earlierEffectsUnknown: boolean;
  hasCallback: boolean;
  /** Pending input can predate a newly issued verifier; only its consumption proves a new answer. */
  callbackAnswered: boolean;
};

type Ending =
  | { state: "succeeded"; result: string; size: number }
  | { state: "failed"; error: ServiceErrorBody["error"]; remoteEffectsUnknown: boolean }
  | { state: "cancelled"; remoteEffectsUnknown: boolean }
  | { state: "interrupted" };

/** A final write and the remote cleanup it authorizes only after that write commits. */
type CommittedEnding = {
  ending: Ending;
  task?: { handler: string; externalTaskId: string; owner: string; definitionId: string };
};

/**
 * What an attempt produced, before the row lock decides how it ends. A success whose result cannot be
 * stored is still a success: the provider acted, so a cancel or the deadline outranks its rejection.
 */
type Outcome = Ending | { state: "unpublishable"; error: ServiceErrorBody["error"] };

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_RENEW_MS = 10_000;
const DEFAULT_POLL_MS = 1_000;
const DEFAULT_BATCH = 500;

class Stop extends Error {
  readonly why: "cancel" | "deadline" | "lease-lost" | "shutdown";
  constructor(why: Stop["why"]) {
    super(`job stopped: ${why}`);
    this.why = why;
  }
}

const INTERRUPTED = {
  code: "interrupted",
  message: "The worker running this Job stopped; the provider may have acted",
};

/** Puts a pending callback back for the next attempt: a newer callback wins over the one in use. */
const REQUEUE_RESUME = { resume: sql<string | null>`coalesce(resume, resuming)`, resuming: null };

/** A replacement task cannot consume callback input belonging to its predecessor. */
function taskCallbackReset(job: Claimed, task: string | null, issued: boolean, locked: Locked) {
  if (job.external_task_id === null || job.external_task_id === task) return undefined;
  return {
    resuming: null,
    resume: issued && locked.callbackAnswered ? sql<string | null>`resume` : null,
    ...(!issued ? { callback_verifier_hash: null } : {}),
  };
}

/**
 * Runs Jobs from the Jobs table. Each worker process runs up to `concurrency` Jobs, claims with
 * `FOR UPDATE SKIP LOCKED`, renews its leases while running, and writes every state change guarded
 * by the claim's own fencing token, so neither another worker nor an earlier claim of the same Job
 * by this worker can overwrite the current claim.
 *
 * A callback body moves from `resume` to `resuming` when an attempt claims it and stays there until
 * that attempt commits its next state, so a crash at any point loses no callback.
 */
export class JobWorker {
  readonly id = randomUUID();
  readonly #db: Db;
  readonly #connections: ConnectionService;
  readonly #jobs: JobService;
  readonly #clock: Clock;
  readonly #log: Log;
  readonly #concurrency: number;
  readonly #leaseMs: number;
  readonly #renewMs: number;
  readonly #pollMs: number;
  readonly #batch: number;
  readonly #abortGraceMs: number;
  readonly #running = new Map<string, { controller: AbortController; done: Promise<void> }>();
  #loop: Promise<void> | undefined;
  #stopping = false;
  #wake: (() => void) | undefined;
  #lastTick = 0;

  constructor(options: WorkerOptions) {
    this.#db = options.db;
    this.#connections = options.connections;
    this.#jobs = options.jobs;
    this.#clock = options.clock;
    this.#log = options.log.child({ worker: this.id });
    this.#concurrency = options.concurrency;
    this.#leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.#renewMs = options.renewMs ?? DEFAULT_RENEW_MS;
    this.#pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.#batch = options.batchSize ?? DEFAULT_BATCH;
    this.#abortGraceMs = options.abortGraceMs ?? 10_000;
  }

  get limits(): JobLimits {
    return this.#jobs.limits;
  }

  /** Jobs this worker is running now. */
  get active(): number {
    return this.#running.size;
  }

  /** When the loop last completed a pass, for the health check. */
  get lastTick(): number {
    return this.#lastTick;
  }

  start(): void {
    if (this.#loop) return;
    this.#stopping = false;
    this.#loop = this.#run();
  }

  /**
   * Stops claiming, gives running Jobs `graceMs` to finish, then aborts the rest. An aborted Job is
   * interrupted, or queued again when its handler declares retries safe.
   */
  async stop(graceMs = 10_000): Promise<void> {
    this.#stopping = true;
    this.#wake?.();
    // A pending claim can wait on a database lock. Running attempts get grace from stop.
    let expired = false;
    const abort = () => {
      expired = true;
      for (const run of this.#running.values()) run.controller.abort(new Stop("shutdown"));
    };
    const timer = setTimeout(abort, graceMs);
    await this.#loop;
    // A claim already committing when stop began may have joined the drain after the timer.
    if (expired) abort();
    await Promise.all([...this.#running.values()].map((run) => run.done));
    clearTimeout(timer);
    this.#loop = undefined;
  }

  async #run(): Promise<void> {
    while (!this.#stopping) {
      try {
        await this.sweep();
        while (!this.#stopping && this.#running.size < this.#concurrency) {
          const claimed = await this.claim();
          if (!claimed) break;
          this.#launch(claimed);
        }
        this.#lastTick = Date.now();
      } catch (error) {
        this.#log.error("job loop failed", { error });
      }
      if (this.#stopping) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.#pollMs);
        this.#wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.#wake = undefined;
    }
  }

  /** Claims one due Job, or nothing. */
  async claim(): Promise<Claimed | undefined> {
    if (this.#stopping) return undefined;
    try {
      return await transaction(this.#db, async (tx) => {
        const claimed = await this.#claim(tx);
        // Roll back the entire attempt, including its deadline and any consumed callback.
        if (this.#stopping) throw new Stop("shutdown");
        return claimed;
      });
    } catch (error) {
      if (error instanceof Stop && error.why === "shutdown") return undefined;
      throw error;
    }
  }

  async #claim(tx: Tx): Promise<Claimed | undefined> {
    const now = this.#clock.now();
    const token = randomUUID();
    const runtime = this.#jobs.limits.runtimeSeconds;
    const result = await sql<Claimed>`
      with picked as (
        select id from jobs
        where state = 'queued' and run_after <= ${now} and not cancel_requested
        order by run_after
        for update skip locked
        limit 1
      )
      update jobs set
        state = 'running',
        lease_owner = ${token},
        lease_expires_at = clock_timestamp() + make_interval(secs => ${this.#leaseMs / 1000}),
        attempt = jobs.attempt + 1,
        started_at = coalesce(jobs.started_at, ${now}),
        deadline_at = coalesce(jobs.deadline_at, ${now}::timestamptz + make_interval(secs => ${runtime})),
        resuming = jobs.resume,
        resume = null
      from picked
      where jobs.id = picked.id
      returning jobs.id, jobs.lease_owner as lease, jobs.handler, jobs.definition_id,
        jobs.owner_identity_id, jobs.input, jobs.resuming as resumed,
        (jobs.resuming is not null) as has_resume, jobs.attempt, jobs.deadline_at,
        jobs.external_task_id, jobs.external_task_settled
    `.execute(tx);
    const row = result.rows[0];
    if (!row) return undefined;
    // A handler's own runtime limit can be lower than the installation's.
    const handler = this.#connections.definitions.extensions.handler(row.handler)?.handler;
    if (handler?.limits?.runtimeSeconds !== undefined) {
      const started = await tx
        .selectFrom("jobs")
        .select("started_at")
        .where("id", "=", row.id)
        .executeTakeFirst();
      const own = new Date(
        (started?.started_at ?? now).getTime() +
          limitsFor(this.#jobs.limits, handler).runtimeSeconds * 1000,
      );
      if (own < row.deadline_at) {
        row.deadline_at = own;
        await tx
          .updateTable("jobs")
          .set({ deadline_at: own })
          .where("id", "=", row.id)
          .where("lease_owner", "=", token)
          .execute();
      }
    }
    return row;
  }

  #launch(job: Claimed): void {
    const controller = new AbortController();
    const done = this.execute(job, controller)
      .catch((error: unknown) => this.#log.error("job execution failed", { jobId: job.id, error }))
      .finally(() => {
        this.#running.delete(job.lease);
        this.#wake?.();
      });
    this.#running.set(job.lease, { controller, done });
  }

  /** Runs one claimed Job to its next state. Exposed for tests that drive a worker step by step. */
  async execute(job: Claimed, controller = new AbortController()): Promise<void> {
    const log = this.#log.child({ jobId: job.id, handler: job.handler, attempt: job.attempt });
    const registered = this.#connections.definitions.extensions.handler(job.handler);
    if (!registered || !job.definition_id) {
      await this.#end(job, {
        state: "failed",
        error: { code: "handler-not-found", message: "The Job's handler is not installed" },
        remoteEffectsUnknown: false,
      });
      return;
    }
    const handler = registered.handler;
    const definitionId = job.definition_id;
    const now = this.#clock.now();
    if (job.deadline_at.getTime() <= now.getTime()) {
      await this.#end(job, runtimeExceeded(false));
      return;
    }

    let disposal: NodeJS.Timeout | undefined;
    const aborting = () => {
      if (disposal) return;
      disposal = setTimeout(() => {
        // Returning capacity while arbitrary trusted JS is alive would permit concurrent effects.
        // Fail-stop the entire worker; only a confirmed process exit permits replacement recovery.
        this.#stopping = true;
        this.#log.error("job handler did not settle after abort; worker terminating", {
          jobId: job.id,
        });
        process.exit(1);
      }, this.#abortGraceMs);
    };
    let deadline: NodeJS.Timeout;
    const scheduleDeadline = () => {
      const remaining = job.deadline_at.getTime() - this.#clock.now().getTime();
      if (remaining <= 0) {
        controller.abort(new Stop("deadline"));
        return;
      }
      deadline = setTimeout(scheduleDeadline, Math.min(remaining, 2_147_483_647));
    };
    scheduleDeadline();
    let renewing: Promise<void> | undefined;
    const renew = setInterval(() => {
      renewing ??= this.#renew(job, controller).finally(() => {
        renewing = undefined;
      });
    }, this.#renewMs);
    let step: JobStepResult | undefined;
    let thrown: unknown;
    let stop: Stop | undefined;
    let enteredHandler = false;
    let callbackIssued = false;
    // A handler may catch a denied operation and return any step. Keep the first denial
    // for settlement and refuse further owner operations during this claim.
    let denial: AdmissionDenied | undefined;
    const asOwner = async <T>(operation: () => Promise<T>): Promise<T> => {
      if (denial) throw denial;
      try {
        return await operation();
      } catch (error) {
        if (error instanceof AdmissionDenied) denial ??= error;
        throw error;
      }
    };
    try {
      const authority = await this.#db
        .selectFrom("jobs")
        .select("id")
        .where("id", "=", job.id)
        .where("lease_owner", "=", job.lease)
        .where("state", "=", "running")
        .where("lease_expires_at", ">", sql<Date>`clock_timestamp()`)
        .executeTakeFirst();
      if (!authority) controller.abort(new Stop("lease-lost"));
      controller.signal.throwIfAborted();
      const caller = await asOwner(() =>
        this.#connections.admission.requireStored(job.owner_identity_id),
      );
      const definition = await this.#connections.definitions.get(definitionId);
      if (!definition || !handler.appliesTo(definition)) {
        await this.#end(job, {
          state: "failed",
          error: {
            code: "invalid-request",
            message: "The Job handler cannot use the current definition",
          },
          remoteEffectsUnknown: false,
        });
        return;
      }
      const checkout = () =>
        asOwner(() =>
          this.#connections.checkout(
            caller,
            definitionId,
            controller.signal,
            undefined,
            definition.generation,
          ),
        );
      await checkout();
      const fetch = this.#connections.extensionContext(definition, controller.signal, caller).fetch;
      controller.signal.throwIfAborted();
      enteredHandler = true;
      // Only running handler code can outlive its abort and cause concurrent effects.
      controller.signal.addEventListener("abort", aborting, { once: true });
      step = await handler.run({
        externalTaskId: job.external_task_id ?? undefined,
        input: job.input,
        resume: job.has_resume ? job.resumed : undefined,
        attempt: job.attempt,
        checkout,
        fetch: (input, init) => asOwner(() => fetch(input, init)),
        progress: (value) => this.#progress(job, value),
        callback: async () => {
          const callback = await this.#issueCallback(job);
          callbackIssued = true;
          return callback;
        },
        signal: controller.signal,
      });
    } catch (error) {
      thrown = error;
    } finally {
      clearTimeout(deadline!);
      clearTimeout(disposal);
      controller.signal.removeEventListener("abort", aborting);
      clearInterval(renew);
      // Shutdown after handler settlement must not replace its outcome while renewal drains.
      stop = controller.signal.reason instanceof Stop ? controller.signal.reason : undefined;
      // The caller can close the database as soon as this attempt settles.
      await renewing;
    }

    if (controller.signal.reason instanceof Stop && controller.signal.reason.why === "lease-lost") {
      log.warn("job lease lost; another worker owns the Job now");
      return;
    }
    if (denial) {
      await this.#end(
        job,
        {
          state: "failed",
          error: denial.toBody().error,
          remoteEffectsUnknown: enteredHandler,
        },
        step?.kind === "wait" ? step.externalTaskId : undefined,
      );
      return;
    }
    if (stop?.why === "shutdown") {
      await this.#interruptOwn(
        job,
        handler,
        step?.kind === "wait" ? step.externalTaskId : job.external_task_id,
        step?.kind === "wait",
        callbackIssued,
      );
      return;
    }
    if (stop?.why === "cancel" && !enteredHandler) {
      await this.#end(job, { state: "cancelled", remoteEffectsUnknown: false });
      return;
    }
    // A wait commits under the row lock, which also settles a cancel that arrived meanwhile.
    if (step?.kind === "wait") {
      await this.#wait(
        job,
        step.externalTaskId,
        step.checkAt,
        stop?.why === "deadline",
        callbackIssued,
      );
      return;
    }
    // A returned failure settles the attempt even when the deadline timer already dispatched.
    // `#fail` still gives a recorded cancel precedence and prevents retries past the deadline.
    if (step?.kind === "failed") {
      await this.#fail(job, handler, { code: step.code, message: step.message }, "settled");
      return;
    }
    // A cancel is settled under the row lock by `#end` and `#fail`, whatever the attempt produced.
    if (stop?.why === "deadline") {
      await this.#end(job, runtimeExceeded(enteredHandler));
      return;
    }
    if (thrown !== undefined || step === undefined) {
      const error =
        thrown instanceof ServiceError
          ? {
              code: thrown.code,
              message: thrown.message,
              ...(thrown.upstream ? { upstream: thrown.upstream } : {}),
            }
          : { code: "handler-failed", message: "The Job's handler failed" };
      if (!(thrown instanceof ServiceError)) log.warn("job handler threw", { error: thrown });
      // Once entered, a handler may have performed an earlier operation before throwing.
      // Admission failures have no effects from this attempt and can use settled retry rules.
      await this.#fail(job, handler, error, enteredHandler ? "uncertain" : "admission");
      return;
    }
    switch (step.kind) {
      case "succeeded": {
        let canonical: { text: string; bytes: number };
        try {
          canonical = canonicalJson(step.result ?? null);
        } catch {
          await this.#end(job, {
            state: "unpublishable",
            error: { code: "result-invalid", message: "The handler's result is not JSON" },
          });
          return;
        }
        const cap = limitsFor(this.#jobs.limits, handler).resultBytes;
        if (canonical.bytes > cap) {
          await this.#end(job, {
            state: "unpublishable",
            error: { code: "result-too-large", message: `The result is larger than ${cap} bytes` },
          });
          return;
        }
        await this.#end(job, { state: "succeeded", result: canonical.text, size: canonical.bytes });
        return;
      }
      case "cancelled":
        await this.#end(job, {
          state: "cancelled",
          remoteEffectsUnknown: step.remoteEffectsUnknown,
        });
        return;
    }
  }

  async #renew(job: Claimed, controller: AbortController): Promise<void> {
    try {
      const row = await this.#db
        .updateTable("jobs")
        .set({
          lease_expires_at: sql<Date>`clock_timestamp() + make_interval(secs => ${this.#leaseMs / 1000})`,
        })
        .where("id", "=", job.id)
        .where("lease_owner", "=", job.lease)
        .where("state", "=", "running")
        .where("lease_expires_at", ">", sql<Date>`clock_timestamp()`)
        .returning("cancel_requested")
        .executeTakeFirst();
      if (!row) controller.abort(new Stop("lease-lost"));
      else if (row.cancel_requested) controller.abort(new Stop("cancel"));
    } catch (error) {
      // Failure to confirm authority cannot be repaired by keeping possibly executing code alive.
      this.#stopping = true;
      controller.abort(new Stop("lease-lost"));
      this.#log.error("lease renewal failed; worker terminating", { jobId: job.id, error });
      process.exit(1);
    }
  }

  async #progress(job: Claimed, value: unknown): Promise<void> {
    const canonical = canonicalJson(value ?? null);
    await this.#db
      .updateTable("jobs")
      .set({ progress: canonical.text })
      .where("id", "=", job.id)
      .where("lease_owner", "=", job.lease)
      .where("state", "=", "running")
      .execute();
  }

  async #issueCallback(job: Claimed): Promise<{ url: string; verifier: string }> {
    const verifier = randomToken();
    const row = await this.#db
      .updateTable("jobs")
      .set({ callback_verifier_hash: hashToken(verifier) })
      .where("id", "=", job.id)
      .where("lease_owner", "=", job.lease)
      .where("state", "=", "running")
      .returning("id")
      .executeTakeFirst();
    if (!row) throw new Stop("lease-lost");
    return { url: this.#jobs.callbackUrl(job.id), verifier };
  }

  /**
   * Commits this claim's next state. The row is locked first, and only then are the time, the
   * deadline and the claim read, so a commit that waited on the lock is judged by when it actually
   * happens. The claim must still own a running Job with an unexpired lease. Returns undefined
   * when authority has ended, leaving an expired claim for lease recovery.
   */
  async #commit<T>(
    job: Claimed,
    write: (tx: Tx, locked: Locked) => Promise<T>,
  ): Promise<T | undefined> {
    return await transaction(this.#db, async (tx) => {
      const row = await tx
        .selectFrom("jobs")
        .select([
          "deadline_at",
          "lease_expires_at",
          "cancel_requested",
          "earlier_effects_unknown",
          sql<boolean>`resume is not null`.as("has_callback"),
          sql<boolean>`callback_verifier_hash is null`.as("callback_answered"),
        ])
        .where("id", "=", job.id)
        .where("lease_owner", "=", job.lease)
        .where("state", "=", "running")
        .forUpdate()
        .executeTakeFirst();
      if (!row) return undefined;
      const leaseNow = await databaseTime(tx);
      if (!row.lease_expires_at || row.lease_expires_at <= leaseNow) return undefined;
      const now = this.#clock.now();
      const deadline = row.deadline_at ?? job.deadline_at;
      return await write(tx, {
        now,
        deadline,
        pastDeadline: now.getTime() >= deadline.getTime(),
        cancelRequested: row.cancel_requested,
        earlierEffectsUnknown: row.earlier_effects_unknown,
        hasCallback: row.has_callback,
        callbackAnswered: row.callback_answered,
      });
    });
  }

  /**
   * Releases the slot. A callback that already arrived queues the Job again at once. A cancel that
   * arrives during the attempt is never lost: either it is seen under the row lock and the Job ends
   * cancelled, or it waits for this commit and finds the Job waiting. A wait asked for after the
   * deadline ends the Job as `runtime-exceeded`.
   */
  async #wait(
    job: Claimed,
    externalTaskId: string,
    checkAt: Date | undefined,
    deadlineAborted: boolean,
    callbackIssued: boolean,
  ): Promise<void> {
    const outcome = await this.#commit(job, async (tx, locked) => {
      if (locked.cancelRequested || locked.pastDeadline || deadlineAborted) {
        const ending: Ending = locked.cancelRequested
          ? { state: "cancelled", remoteEffectsUnknown: true }
          : runtimeExceeded(true);
        return this.#writeEnding(tx, job, ending, locked, {
          external_task_id: externalTaskId,
          external_task_settled: false,
          ...(deadlineAborted ? { earlier_effects_unknown: true } : {}),
        });
      }
      const callbackReset = taskCallbackReset(job, externalTaskId, callbackIssued, locked);
      const hasCallback =
        locked.hasCallback && (!callbackReset || (callbackIssued && locked.callbackAnswered));
      const state = hasCallback ? ("queued" as const) : ("waiting" as const);
      const due = checkAt && checkAt < locked.deadline ? checkAt : locked.deadline;
      await tx
        .updateTable("jobs")
        .set({
          state,
          run_after: state === "queued" ? locked.now : due,
          external_task_id: externalTaskId,
          external_task_settled: false,
          lease_owner: null,
          lease_expires_at: null,
          resuming: null,
          ...callbackReset,
        })
        .where("id", "=", job.id)
        .execute();
      return state;
    });
    if (outcome && typeof outcome === "object") await this.#afterEnding(job, outcome);
    else this.#log.info("job waiting", { jobId: job.id, state: outcome });
  }

  /** The columns every final state writes. */
  #finished(now: Date) {
    return {
      lease_owner: null,
      lease_expires_at: null,
      callback_verifier_hash: null,
      resume: null,
      resuming: null,
      finished_at: now,
      record_expires_at: new Date(now.getTime() + this.#jobs.limits.recordRetentionSeconds * 1000),
    };
  }

  /**
   * Temporary admission failures and handler-confirmed settled failures use declared retries.
   * Admission does not settle an existing remote task; a returned failure does. An
   * uncertain outcome, where the provider may have acted, is retried only when the handler also
   * declares replay safe; the uncertainty is kept for whatever the Job ends as. Nothing is retried
   * once the deadline has passed, and nothing is retried or failed once a cancel is recorded: the Job
   * ends `cancelled`, reporting unknown remote effects when this attempt's outcome was uncertain.
   */
  async #fail(
    job: Claimed,
    handler: JobHandlerDefinition,
    error: ServiceErrorBody["error"],
    outcome: "admission" | "settled" | "uncertain",
  ): Promise<void> {
    const uncertain = outcome === "uncertain";
    const retries = handler.retries;
    const result = await this.#commit(job, async (tx, locked) => {
      if (locked.cancelRequested) {
        const ending: Ending = { state: "cancelled", remoteEffectsUnknown: uncertain };
        return this.#writeEnding(
          tx,
          job,
          ending,
          locked,
          uncertain ? { earlier_effects_unknown: true } : {},
        );
      }
      // Past the deadline the failure stands as reported; nothing runs again.
      const replay =
        !locked.pastDeadline &&
        retries !== undefined &&
        job.attempt <= retries.attempts &&
        (!uncertain || handler.retrySafe);
      if (replay) {
        const delay = retries.backoffSeconds * 1000 * 2 ** (job.attempt - 1);
        const runAfter = new Date(locked.now.getTime() + delay);
        if (runAfter < locked.deadline) {
          await tx
            .updateTable("jobs")
            .set({
              state: "queued",
              run_after: runAfter,
              lease_owner: null,
              lease_expires_at: null,
              ...REQUEUE_RESUME,
              error: JSON.stringify(error),
              ...(outcome === "settled" ? { external_task_settled: true } : {}),
              ...(uncertain ? { earlier_effects_unknown: true } : {}),
            })
            .where("id", "=", job.id)
            .execute();
          return "retry" as const;
        }
      }
      const ending: Ending = {
        state: "failed",
        error,
        remoteEffectsUnknown:
          uncertain || (outcome === "admission" && outstandingTask(job) !== null),
      };
      return this.#writeEnding(
        tx,
        job,
        ending,
        locked,
        outcome === "settled" ? { external_task_settled: true } : {},
      );
    });
    if (result === "retry")
      this.#log.info("job will retry", {
        jobId: job.id,
        attempt: job.attempt,
        errorCode: error.code,
      });
    else if (result) await this.#afterEnding(job, result);
  }

  /**
   * Writes a final state for this claim, deciding under the row lock in this order. A recorded cancel
   * ends the Job `cancelled`: a handler's own cancel keeps what it reports, a failure keeps its
   * uncertainty, and a success reports unknown remote effects because the provider acted and its
   * result is discarded. Otherwise a success that commits at or past the deadline is not published.
   * Only then is a success whose result cannot be stored failed for that reason; the handler finished,
   * so its remote effects are known.
   */
  async #end(job: Claimed, outcome: Outcome, newTaskId?: string): Promise<void> {
    const task =
      newTaskId === undefined ? {} : { external_task_id: newTaskId, external_task_settled: false };
    const succeeded = outcome.state === "succeeded" || outcome.state === "unpublishable";
    const written = await this.#commit(job, async (tx, locked) => {
      if (locked.cancelRequested || outcome.state === "cancelled") {
        // The saved task has its own confirmation path. Only evidence from the attempt survives it.
        const uncertain = "remoteEffectsUnknown" in outcome ? outcome.remoteEffectsUnknown : true;
        return this.#writeEnding(
          tx,
          job,
          { state: "cancelled", remoteEffectsUnknown: uncertain },
          locked,
          uncertain ? { ...task, earlier_effects_unknown: true } : task,
        );
      }
      let final: Ending;
      if (succeeded && locked.pastDeadline) final = runtimeExceeded(true);
      else if (outcome.state === "unpublishable")
        final = { state: "failed", error: outcome.error, remoteEffectsUnknown: false };
      else if (outcome.state === "failed" && outstandingTask(job) !== null)
        final = { ...outcome, remoteEffectsUnknown: true };
      else final = outcome;
      return this.#writeEnding(tx, job, final, locked, task);
    });
    if (written) await this.#afterEnding(job, written);
  }

  /**
   * Writes a final state under the lock `#commit` holds. A succeeded Job reports no unknown remote
   * effects: an earlier uncertain attempt was replayed only because its handler declares replays
   * safe. Any other ending reports them when this attempt or an earlier one may have left any.
   */
  async #writeEnding(
    tx: Tx,
    job: Claimed,
    ending: Ending,
    locked: Locked,
    extra: {
      external_task_id?: string;
      external_task_settled?: boolean;
      earlier_effects_unknown?: boolean;
    } = {},
  ): Promise<CommittedEnding> {
    const externalTaskId = outstandingTask({ ...job, ...extra });
    const own =
      ending.state === "interrupted"
        ? true
        : ending.state === "succeeded"
          ? false
          : ending.remoteEffectsUnknown;
    const resultExpires = new Date(
      locked.now.getTime() + this.#jobs.limits.resultRetentionSeconds * 1000,
    );
    await tx
      .updateTable("jobs")
      .set({
        state: ending.state,
        ...this.#finished(locked.now),
        ...extra,
        error:
          ending.state === "failed"
            ? JSON.stringify(ending.error)
            : ending.state === "interrupted"
              ? JSON.stringify(INTERRUPTED)
              : null,
        remote_effects_unknown:
          ending.state !== "succeeded" &&
          (own ||
            locked.earlierEffectsUnknown ||
            (ending.state === "cancelled" && externalTaskId !== null)),
        ...(ending.state === "succeeded" ? { result_expires_at: resultExpires } : {}),
      })
      .where("id", "=", job.id)
      .execute();
    if (ending.state === "succeeded")
      await tx
        .insertInto("job_results")
        .values({
          job_id: job.id,
          result: ending.result,
          size: ending.size,
          expires_at: resultExpires,
        })
        .execute();
    return {
      ending,
      ...(ending.state === "cancelled" && externalTaskId && job.definition_id
        ? {
            task: {
              handler: job.handler,
              externalTaskId,
              owner: job.owner_identity_id,
              definitionId: job.definition_id,
            },
          }
        : {}),
    };
  }

  async #afterEnding(job: Claimed, committed: CommittedEnding): Promise<void> {
    const { ending, task } = committed;
    this.#log.info("job finished", {
      jobId: job.id,
      state: ending.state,
      ...(ending.state === "failed" ? { errorCode: ending.error.code } : {}),
    });
    if (task) await this.#jobs.cancelExternalTask(job.id, task);
  }

  /**
   * Settles an attempt that shutdown aborted. Its outcome is unknown, so a recorded cancel ends the
   * Job `cancelled` with unknown remote effects; otherwise it is queued again when its handler
   * declares replay safe and time remains, and interrupted when not.
   */
  async #interruptOwn(
    job: Claimed,
    handler: JobHandlerDefinition,
    externalTaskId: string | null,
    newTask = false,
    callbackIssued = false,
  ): Promise<void> {
    const task =
      externalTaskId === null
        ? {}
        : {
            external_task_id: externalTaskId,
            ...(newTask ? { external_task_settled: false } : {}),
          };
    const written = await this.#commit(job, async (tx, locked) => {
      if (locked.cancelRequested) {
        const ending: Ending = { state: "cancelled", remoteEffectsUnknown: true };
        return this.#writeEnding(tx, job, ending, locked, {
          ...task,
          earlier_effects_unknown: true,
        });
      }
      if (handler.retrySafe && !locked.pastDeadline) {
        await tx
          .updateTable("jobs")
          .set({
            state: "queued",
            run_after: locked.now,
            lease_owner: null,
            lease_expires_at: null,
            ...REQUEUE_RESUME,
            ...taskCallbackReset(job, externalTaskId, callbackIssued, locked),
            earlier_effects_unknown: true,
            ...task,
          })
          .where("id", "=", job.id)
          .execute();
        return undefined;
      }
      const ending: Ending = { state: "interrupted" };
      return this.#writeEnding(tx, job, ending, locked, task);
    });
    if (written) await this.#afterEnding(job, written);
  }

  /**
   * Moves Jobs whose time has come: expired leases become interrupted (lease expiry never proves prior code stopped), and waiting Jobs whose check time arrived run again or, past
   * their deadline, fail.
   */
  async sweep(): Promise<void> {
    const now = this.#clock.now();
    const expired = await this.#db
      .selectFrom("jobs")
      .select("id")
      .where("state", "=", "running")
      .where("lease_expires_at", "<=", sql<Date>`clock_timestamp()`)
      .limit(this.#batch)
      .execute();
    for (const { id } of expired) await this.#recoverExpired(id);

    // A cancel that arrived while an attempt was being queued again ends the Job here; claims skip it.
    const cancelled = await this.#db
      .updateTable("jobs")
      .set({
        state: "cancelled",
        remote_effects_unknown: sql<boolean>`earlier_effects_unknown or (external_task_id is not null and not external_task_settled)`,
        ...this.#finished(now),
      })
      .where("state", "in", ["queued", "waiting"])
      .where("cancel_requested", "=", true)
      .returning([
        "id",
        "handler",
        "external_task_id",
        "external_task_settled",
        "owner_identity_id",
        "definition_id",
      ])
      .execute();
    for (const job of cancelled) {
      const task = outstandingTask(job);
      if (task && job.definition_id)
        await this.#jobs.cancelExternalTask(job.id, {
          handler: job.handler,
          externalTaskId: task,
          owner: job.owner_identity_id,
          definitionId: job.definition_id,
        });
    }

    // Waiting Jobs whose check time arrived run again; past the deadline they fail.
    await this.#db
      .updateTable("jobs")
      .set({
        state: "failed",
        remote_effects_unknown: sql<boolean>`earlier_effects_unknown or (external_task_id is not null and not external_task_settled)`,
        ...this.#finished(now),
        error: JSON.stringify({
          code: "runtime-exceeded",
          message: "The Job ran past its runtime cap",
        }),
      })
      .where("state", "in", ["waiting", "queued"])
      .where("deadline_at", "<=", now)
      .execute();
    await this.#db
      .updateTable("jobs")
      .set({ state: "queued", run_after: now })
      .where("state", "=", "waiting")
      .where("run_after", "<=", now)
      .execute();
  }

  /**
   * Settles one Job whose lease expired, deciding under its row lock with the time, lease, cancel and
   * lease read after the lock is held. A recorded cancel ends it `cancelled`; otherwise it is
   * interrupted. Expiry never proves the old process stopped, even when replay is idempotent.
   */
  async #recoverExpired(id: string): Promise<void> {
    const retried = await transaction(this.#db, async (tx) => {
      const row = await tx
        .selectFrom("jobs")
        .select(["handler", "cancel_requested", "deadline_at", "lease_expires_at"])
        .where("id", "=", id)
        .where("state", "=", "running")
        .forUpdate()
        .executeTakeFirst();
      const now = this.#clock.now();
      const leaseNow = await databaseTime(tx);
      if (!row?.lease_expires_at || row.lease_expires_at.getTime() > leaseNow.getTime())
        return undefined;
      const update = tx.updateTable("jobs").where("id", "=", id);
      await update
        .set({
          state: row.cancel_requested ? "cancelled" : "interrupted",
          remote_effects_unknown: true,
          ...this.#finished(now),
          ...(row.cancel_requested ? {} : { error: JSON.stringify(INTERRUPTED) }),
        })
        .execute();
      return true;
    });
    if (retried !== undefined)
      this.#log.warn("job lease expired; attempt interrupted", { jobId: id });
  }

  /** Deletes expired results and finished-Job records in bounded batches. Returns rows deleted. */
  async cleanup(): Promise<{ results: number; records: number }> {
    const now = this.#clock.now();
    const results = await this.#db
      .deleteFrom("job_results")
      .where("job_id", "in", (eb) =>
        eb
          .selectFrom("job_results")
          .select("job_id")
          .where("expires_at", "<=", now)
          .limit(this.#batch),
      )
      .executeTakeFirst();
    const records = await this.#db
      .deleteFrom("jobs")
      .where("id", "in", (eb) =>
        eb
          .selectFrom("jobs")
          .select("id")
          .where("record_expires_at", "<=", now)
          .where("state", "in", ["succeeded", "failed", "cancelled", "interrupted"])
          .limit(this.#batch),
      )
      .executeTakeFirst();
    return { results: Number(results.numDeletedRows), records: Number(records.numDeletedRows) };
  }
}

function runtimeExceeded(remoteEffectsUnknown: boolean): Ending {
  return {
    state: "failed",
    error: { code: "runtime-exceeded", message: "The Job ran past its runtime cap" },
    remoteEffectsUnknown,
  };
}
