import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { after, before, beforeEach, describe, test } from "node:test";
import { sql } from "kysely";
import type {
  JobCancelContext,
  JobHandlerDefinition,
  JobRunContext,
  JobStepResult,
} from "../src/connections/extensions.ts";
import type { Admission } from "../src/identity/admission.ts";
import { listSites, setSiteEnabled } from "../src/identity/directory.ts";
import type { Principal } from "../src/identity/types.ts";
import { canonicalJson, JobService } from "../src/jobs/service.ts";
import type { JobLimits } from "../src/jobs/types.ts";
import { JobWorker } from "../src/jobs/worker.ts";
import { type Db, migrate, openDatabase } from "../src/persistence/database.ts";
import { ServiceError } from "../src/platform/errors.ts";
import { Log } from "../src/platform/log.ts";
import { hashToken } from "../src/platform/secrets.ts";
import {
  type ConnectionsHarness,
  connectionsHarness,
  groupAdmission,
} from "./support/connections.ts";
import { caCert, freshDatabase, legacyOwner, testKeys } from "./support/db.ts";
import { readBody, type StandIn, standIn } from "./support/https.ts";
import {
  appSignIn,
  type IdentityHarness,
  identityHarness,
  tableauSignIn,
} from "./support/identity.ts";
import { TableauStandIn, type TableauUser } from "./support/tableau.ts";

const alice: TableauUser = {
  siteId: "site-a",
  siteContentUrl: "alpha",
  userId: "user-a",
  userName: "alice@example.com",
};
const bob: TableauUser = {
  siteId: "site-a",
  siteContentUrl: "alpha",
  userId: "user-b",
  userName: "bob@example.com",
};

type Behavior = (ctx: JobRunContext) => Promise<JobStepResult>;

/** Handlers whose behavior each test sets. */
const behaviors = new Map<string, Behavior>();
const cancelBehaviors = new Map<string, NonNullable<JobHandlerDefinition["cancel"]>>();
const cancels: string[] = [];
function handler(name: string, extra: Partial<JobHandlerDefinition> = {}): JobHandlerDefinition {
  return {
    name,
    retrySafe: false,
    appliesTo: () => true,
    run: (ctx) =>
      (behaviors.get(name) ?? (async () => ({ kind: "succeeded", result: ctx.input })))(ctx),
    ...extra,
  };
}

const jobHandlers: JobHandlerDefinition[] = [
  handler("echo"),
  handler("requires-read", {
    appliesTo: (definition) => definition.scopes.includes("read"),
    cancel: async (ctx) => {
      cancels.push(ctx.externalTaskId);
      await ctx.checkout();
      return { kind: "confirmed-stopped" };
    },
  }),
  handler("incompatible", {
    appliesTo: (definition) => definition.authentication.method === "authorization_code",
  }),
  handler("safe", { retrySafe: true }),
  handler("flaky", { retries: { attempts: 2, backoffSeconds: 0 } }),
  handler("settlement", {
    retries: { attempts: 2, backoffSeconds: 0 },
    cancel: async (ctx) => {
      cancels.push(ctx.externalTaskId);
      return { kind: "confirmed-stopped" };
    },
  }),
  handler("replayable", { retrySafe: true, retries: { attempts: 1, backoffSeconds: 0 } }),
  handler("small", { limits: { inputBytes: 64, resultBytes: 64, runtimeSeconds: 60 } }),
  handler("acknowledged", { cancel: async () => ({ kind: "requested" }) }),
  handler("throwing-cancel", {
    cancel: async () => {
      throw new Error("Cancellation unavailable");
    },
  }),
  handler("void-cancel", { cancel: async () => {} }),
  handler("remote", {
    cancel: async (ctx) => {
      cancels.push(ctx.externalTaskId);
      const behavior = cancelBehaviors.get(ctx.externalTaskId);
      if (behavior) return behavior(ctx);
      return { kind: "confirmed-stopped" };
    },
  }),
];

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ServiceError, String(error));
    return error.code;
  }
  assert.fail("expected a ServiceError");
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => expired.reject(new Error(`Did not settle within ${ms}ms`)), ms);
  try {
    return await Promise.race([promise, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

const LIMITS: JobLimits = {
  inputBytes: 4096,
  resultBytes: 4096,
  runtimeSeconds: 3600,
  resultRetentionSeconds: 7 * 86400,
  recordRetentionSeconds: 30 * 86400,
};

test("the task settlement migration conservatively retains preexisting task identities", async (t) => {
  const { db, ownerId } = await legacyOwner(t, "0003-connect-requested-scopes");
  await db
    .insertInto("jobs")
    .values({
      owner_identity_id: ownerId,
      app_id: "legacy",
      handler: "echo",
      definition_id: "work",
      submission_key: "legacy-task-settlement",
      input: "1",
      input_hash: "legacy-hash",
      state: "waiting",
      attempt: 1,
      run_after: new Date(),
      external_task_id: "legacy-task",
      cancel_requested: false,
      remote_effects_unknown: false,
    })
    .execute();
  assert.equal((await migrate(db))[0], "0004-job-task-settlement");
  const row = await db
    .selectFrom("jobs")
    .select(["external_task_id", "external_task_settled"])
    .executeTakeFirstOrThrow();
  assert.deepEqual(row, { external_task_id: "legacy-task", external_task_settled: false });
});

test("Job JSON validates canonicalized array values and keeps canonical bytes", () => {
  const text = '[1,{"a":"\\\\u0000","z":"😀"},null]';
  assert.deepEqual(canonicalJson({ toJSON: () => [1, { z: "😀", a: "\\u0000" }, undefined] }), {
    text,
    bytes: Buffer.byteLength(text),
  });
  assert.deepEqual(canonicalJson({ ["omitted\u0000key"]: undefined }), { text: "{}", bytes: 2 });
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  for (const value of [
    ["bad\u0000value"],
    [null, [{ ["bad\u0000key"]: 1 }]],
    [{ toJSON: () => "bad\u0000value" }],
    ["\ud800"],
    [{ ["\udfff"]: 1 }],
    [Number.NaN],
    [Number.POSITIVE_INFINITY],
    [1n],
    cyclic,
  ]) {
    assert.throws(
      () => canonicalJson(value),
      (error) =>
        error instanceof ServiceError &&
        error.status === 400 &&
        error.code === "invalid-request" &&
        error.fields?.[0]?.path === "input" &&
        error.fields[0].rule === "json",
    );
  }
});

describe("jobs", () => {
  let tableau: TableauStandIn;
  let db: Db;
  let closeDb: (() => Promise<void>) | undefined;
  let h: IdentityHarness;
  let c: ConnectionsHarness;
  let jobs: JobService;
  let lines: string[];
  let a: Principal;
  let b: Principal;
  const keys = testKeys();

  const worker = (concurrency = 1, renewMs = 50) =>
    new JobWorker({
      db,
      connections: c.connections,
      jobs,
      clock: h.clock,
      log: new Log((line) => lines.push(line)),
      concurrency,
      leaseMs: 30_000,
      renewMs,
      pollMs: 20,
    });

  /** Claims and runs the next due Job on a worker. */
  async function step(w: JobWorker): Promise<string | undefined> {
    const claimed = await w.claim();
    if (!claimed) return undefined;
    await w.execute(claimed);
    return claimed.id;
  }

  const submit = (p: Principal, handlerName: string, input: unknown, key: string) =>
    jobs.submit(p, { handler: handlerName, definitionId: "work", input, submissionKey: key });

  function startJobs(admission?: Admission) {
    c = connectionsHarness(db, {
      keys,
      ...(admission ? { admission } : {}),
      outbound: h.outbound,
      clock: h.clock,
      jobHandlers,
    });
    lines = [];
    jobs = new JobService({
      db,
      connections: c.connections,
      limits: LIMITS,
      publicOrigin: "https://service.test",
      clock: h.clock,
      log: new Log((line) => lines.push(line)),
    });
  }

  before(async () => {
    tableau = await new TableauStandIn().start();
  });
  after(async () => {
    await h.close();
    await closeDb?.();
    await tableau.close();
  });
  beforeEach(async () => {
    behaviors.clear();
    cancelBehaviors.clear();
    cancels.length = 0;
    if (closeDb) {
      await h.close();
      await closeDb();
    }
    ({ db, close: closeDb } = await freshDatabase());
    h = await identityHarness(db, tableau);
    startJobs();
    const siteId = ((await listSites(db))[0] as { id: string }).id;
    await c.definitions.create("test", {
      id: "work",
      displayName: "Work",
      authentication: { method: "static" },
      ownership: "personal",
      apiHosts: ["https://work.example"],
      audience: [siteId],
    });
    a = (await appSignIn(h, (await tableauSignIn(h, tableau, alice)).cookie)).principal;
    b = (await appSignIn(h, (await tableauSignIn(h, tableau, bob)).cookie)).principal;
    await c.connections.setPersonalCredential(a, "work", { kind: "token", value: "alice-key" });
  });

  test("shutdown rolls back a claim waiting for the Jobs table lock", async () => {
    await submit(a, "small", null, "pending-claim");
    const snapshot = () => db.selectFrom("jobs").selectAll().executeTakeFirstOrThrow();
    const before = await snapshot();
    let starts = 0;
    behaviors.set("small", async () => {
      starts++;
      return { kind: "succeeded", result: null };
    });
    const w = worker();
    // Only the claim should contend with this table lock.
    w.sweep = async () => {};
    let drain: Promise<void> | undefined;
    try {
      await db.transaction().execute(async (holder) => {
        await sql`lock table jobs in share mode`.execute(holder);
        w.start();
        const deadline = Date.now() + 5000;
        while (
          !(
            await sql`select from pg_locks where relation='jobs'::regclass
          and not granted and pg_backend_pid()=any(pg_blocking_pids(pid))`.execute(holder)
          ).rows.length
        ) {
          assert.ok(Date.now() < deadline, "claim did not reach the lock");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        drain = w.stop();
      });
    } finally {
      await (drain ?? w.stop());
    }
    assert.equal(starts, 0);
    assert.deepEqual(await snapshot(), before);
    assert.equal(await step(worker()), before.id);
    assert.equal(starts, 1);
  });

  test("shutdown cancels a handler fetch that omits an explicit signal", async () => {
    let started!: () => void;
    const incoming = new Promise<void>((resolve) => {
      started = resolve;
    });
    await c.definitions.create("test", {
      id: "fetch",
      displayName: "Fetch",
      authentication: { method: "none" },
      ownership: "shared",
      apiHosts: ["https://work.example"],
      privateHosts: true,
      audience: [(await c.definitions.get("work"))!.audience[0]],
    });
    const server = await standIn((_request, response) => {
      started();
      response.flushHeaders();
    });
    let cancelledByAttempt = false;
    behaviors.set("echo", async (context) => {
      try {
        await context.fetch(`${server.origin}/active`);
        return { kind: "succeeded", result: null };
      } catch (error) {
        cancelledByAttempt = context.signal.aborted && error === context.signal.reason;
        throw error;
      }
    });
    const { job } = await jobs.submit(a, {
      handler: "echo",
      definitionId: "fetch",
      input: null,
      submissionKey: "scoped-fetch-shutdown",
    });
    const w = worker(1, 600_000);
    try {
      w.start();
      await incoming;
      await w.stop(0);
      assert.ok(cancelledByAttempt, "the handler fetch must reject with the worker's abort reason");
      const ended = await jobs.get(a, job.id);
      assert.equal(ended.state, "interrupted");
      assert.equal(ended.remoteEffectsUnknown, true);
      assert.equal(w.active, 0);
    } finally {
      await w.stop(0);
      await server.close();
    }
  });

  test("only conclusive task cancellation clears task uncertainty and never discarded-success uncertainty", async () => {
    for (const name of ["echo", "acknowledged", "throwing-cancel", "void-cancel", "remote"]) {
      behaviors.set(name, async () => ({ kind: "wait", externalTaskId: `task-${name}` }));
      const { job } = await submit(a, name, 1, `cancel-contract-${name}`);
      await step(worker());
      const ended = await jobs.cancelOwn(a, job.id);
      assert.equal(ended.remoteEffectsUnknown, name !== "remote");
    }
    let id = "";
    behaviors.set("remote", async (context) => {
      if (!context.externalTaskId)
        return { kind: "wait", externalTaskId: "completed-task", checkAt: h.clock.now() };
      await jobs.cancelOwn(a, id);
      return { kind: "succeeded", result: "completed-before-cancel-commit" };
    });
    const admitted = await submit(a, "remote", 1, "discarded-success");
    id = admitted.job.id;
    const w = worker();
    await step(w);
    await w.sweep();
    await step(w);
    assert.equal((await jobs.get(a, id)).state, "cancelled");
    assert.equal((await jobs.get(a, id)).remoteEffectsUnknown, true);
  });

  test("execution and resumed polls recheck handler applicability after definition edits", async () => {
    for (const resume of [false, true]) {
      await c.definitions.patch("test", "work", {
        expectedVersion: (await c.definitions.viewForOperators("work")).version,
        scopes: ["read"],
      });
      let runs = 0;
      behaviors.set("requires-read", async () => {
        runs++;
        return { kind: "wait", externalTaskId: "external", checkAt: h.clock.now() };
      });
      const { job } = await submit(a, "requires-read", 1, `edit-before-run-${resume}`);
      const w = worker();
      if (resume) await step(w);
      await c.definitions.patch("test", "work", {
        expectedVersion: (await c.definitions.viewForOperators("work")).version,
        scopes: [],
      });
      if (resume) await w.sweep();
      await step(w);
      const ended = await jobs.get(a, job.id);
      assert.equal(ended.state, "failed");
      assert.equal(ended.error?.code, "invalid-request");
      assert.equal(runs, resume ? 1 : 0);
      assert.equal(ended.remoteEffectsUnknown, resume);
    }
  });

  test("remote cancellation preserves uncertainty when the current definition no longer applies", async () => {
    await c.definitions.patch("test", "work", {
      expectedVersion: (await c.definitions.viewForOperators("work")).version,
      scopes: ["read"],
    });
    behaviors.set("requires-read", async () => ({ kind: "wait", externalTaskId: "changed-task" }));
    const { job } = await submit(a, "requires-read", 1, "cancel-definition-edit");
    await step(worker());
    await c.definitions.patch("test", "work", {
      expectedVersion: (await c.definitions.viewForOperators("work")).version,
      scopes: [],
    });
    const ended = await jobs.cancelOwn(a, job.id);
    assert.equal(ended.remoteEffectsUnknown, true);
    assert.equal(cancels.includes("changed-task"), false);
  });

  test("a deadline during setup skips handler entry and preserves only existing uncertainty", async () => {
    jobs = new JobService({
      db,
      connections: c.connections,
      limits: { ...LIMITS, runtimeSeconds: 1 },
      publicOrigin: "https://service.test",
      clock: h.clock,
      log: new Log(() => {}),
    });
    for (const prior of ["none", "external-task", "earlier-attempt"]) {
      let entered = 0;
      behaviors.set("echo", async () => {
        entered++;
        return { kind: "wait", externalTaskId: "existing-task", checkAt: h.clock.now() };
      });
      const { job } = await submit(a, "echo", 1, `deadline-setup-${prior}`);
      const w = worker();
      if (prior === "external-task") {
        await step(w);
        await w.sweep();
        entered = 0;
      }
      if (prior === "earlier-attempt")
        await db
          .updateTable("jobs")
          .set({ earlier_effects_unknown: true })
          .where("id", "=", job.id)
          .execute();
      const claim = await w.claim();
      assert.ok(claim);
      assert.equal(claim.id, job.id);
      let release!: () => void;
      let reached!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const setup = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const original = c.definitions.get.bind(c.definitions);
      c.definitions.get = async (...args) => {
        reached();
        await gate;
        return original(...args);
      };
      const controller = new AbortController();
      const execution = w.execute(claim, controller);
      try {
        await setup;
        for (let i = 0; !controller.signal.aborted; i++) {
          assert.ok(i < 400, "absolute deadline aborts bounded setup wait");
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      } finally {
        release();
        await execution;
        c.definitions.get = original;
      }
      const ended = await jobs.get(a, job.id);
      assert.equal(entered, 0);
      assert.equal(ended.state, "failed");
      assert.equal(ended.error?.code, "runtime-exceeded");
      assert.equal(ended.remoteEffectsUnknown, prior !== "none");
    }
  });

  for (const handlerName of ["echo", "safe"])
    test(`shutdown preserves a completed ${handlerName} result while draining renewal`, async () => {
      const renewed = Promise.withResolvers<void>();
      const completed = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      // Hold delivery of the renewal after Postgres has returned the cancellation flag.
      db = db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          const row = result.rows[0];
          if (row && Object.keys(row).length === 1 && "cancel_requested" in row) {
            renewed.resolve();
            await release.promise;
          }
          return result;
        },
      });
      behaviors.set(handlerName, async () => {
        await renewed.promise;
        completed.resolve();
        return { kind: "succeeded", result: `completed-${handlerName}` };
      });
      const { job } = await submit(a, handlerName, null, `drain-renewal-${handlerName}`);
      const w = worker(1, 5);
      w.start();
      let shutdown: Promise<void> | undefined;
      try {
        await within(completed.promise, 2000);
        shutdown = w.stop(0);
        await assert.rejects(within(shutdown, 100), /Did not settle/);
      } finally {
        release.resolve();
        await (shutdown ?? w.stop(0));
      }
      assert.equal((await jobs.get(a, job.id)).state, "succeeded");
      assert.equal(await jobs.result(a, job.id), `completed-${handlerName}`);
    });

  test("a cooperative cancel during asynchronous setup prevents handler entry", async () => {
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const setup = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let entered = false;
    behaviors.set("echo", async () => {
      entered = true;
      return { kind: "succeeded", result: "unexpected" };
    });
    const { job } = await submit(a, "echo", 1, "cancel-setup");
    const w = worker(1, 5);
    const claim = await w.claim();
    assert.ok(claim);
    const original = c.definitions.get.bind(c.definitions);
    c.definitions.get = async (...args) => {
      reached();
      await gate;
      return original(...args);
    };
    const controller = new AbortController();
    const execution = w.execute(claim, controller);
    try {
      await setup;
      await jobs.cancelOwn(a, job.id);
      for (let i = 0; !controller.signal.aborted; i++) {
        assert.ok(i < 100, "renewal observes cancellation during setup");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    } finally {
      release();
      await execution;
      c.definitions.get = original;
    }
    assert.equal(entered, false);
    assert.equal((await jobs.get(a, job.id)).state, "cancelled");
    assert.equal((await jobs.get(a, job.id)).remoteEffectsUnknown, false);
  });

  test("lease expiry never replays a handler while its old execution is still alive", async () => {
    let release!: () => void;
    let began!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    let runs = 0;
    behaviors.set("safe", async () => {
      runs++;
      began();
      await gate;
      return { kind: "succeeded", result: "late" };
    });
    const { job } = await submit(a, "safe", 1, "live-expiry");
    const original = worker(1, 60_000);
    const claimed = await original.claim();
    assert.ok(claimed);
    const execution = original.execute(claimed);
    await started;
    try {
      await db
        .updateTable("jobs")
        .set({ lease_expires_at: sql<Date>`clock_timestamp() - interval '1 second'` })
        .where("id", "=", job.id)
        .execute();
      const peer = worker();
      await peer.sweep();
      assert.equal((await jobs.get(a, job.id)).state, "interrupted");
      assert.equal(await peer.claim(), undefined);
      assert.equal(runs, 1);
    } finally {
      release();
      await execution;
    }
    assert.equal((await jobs.get(a, job.id)).state, "interrupted");
  });

  test("owner and operator lists page stably through retained Jobs with tied timestamps", async () => {
    const own: string[] = [];
    const created = h.clock.now();
    const realNow = h.clock.now.bind(h.clock);
    h.clock.now = () => created;
    for (let i = 0; i < 5; i++) own.push((await submit(a, "echo", i, `page-${i}`)).job.id);
    h.clock.now = realNow;
    const first = await jobs.listOwn(a, { limit: 2 });
    h.clock.offsetMs += 1000;
    const newer = await submit(a, "echo", 99, "new-during-pagination");
    const second = await jobs.listOwn(a, { limit: 2, before: first[1]!.id });
    const third = await jobs.listOwn(a, { limit: 2, before: second[1]!.id });
    assert.deepEqual(
      [...first, ...second, ...third].map((row) => row.id),
      own.sort().reverse(),
    );
    assert.equal((await jobs.listOwn(a, { before: third[0]!.id })).length, 0);
    assert.equal(await code(jobs.listOwn(b, { before: first[0]!.id })), "invalid-request");
    assert.equal(await code(jobs.listOwn(a, { before: "invalid" })), "invalid-request");
    const all = await jobs.list({ limit: 2, before: first[1]!.id });
    assert.deepEqual(
      all.map((row) => row.id),
      second.map((row) => row.id),
    );
    assert.ok(![...second, ...third].some((row) => row.id === newer.job.id));
  });

  test("a worker with a fast local clock cannot expire another worker's live lease", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    behaviors.set("echo", async () => {
      started();
      await pending;
      return { kind: "succeeded", result: "done" };
    });
    const { job } = await submit(a, "echo", 1, "clock-skew");
    const first = worker();
    const claimed = await first.claim();
    assert.ok(claimed);
    const execution = first.execute(claimed);
    await running;
    try {
      const fast = new JobWorker({
        db,
        connections: c.connections,
        jobs,
        concurrency: 1,
        clock: { now: () => new Date(h.clock.now().getTime() + 3600_000) },
        log: new Log(() => {}),
      });
      await fast.sweep();
      assert.equal((await jobs.get(a, job.id)).state, "running");
    } finally {
      release();
      await execution;
    }
    assert.equal((await jobs.get(a, job.id)).state, "succeeded");
  });

  test("handler applicability rejects incompatible definitions before admission", async () => {
    assert.equal(await code(submit(a, "incompatible", 1, "wrong-definition")), "invalid-request");
    assert.equal((await jobs.listOwn(a)).length, 0);
    assert.equal((await submit(a, "echo", 1, "matching-definition")).created, true);
  });

  test("JSONB-incompatible handler results settle as result-invalid without replay", async () => {
    for (const [index, result] of [
      "before\u0000after",
      "\ud800",
      { ["\udfff"]: "value" },
    ].entries()) {
      behaviors.set("safe", async () => ({ kind: "succeeded", result }));
      const { job } = await submit(a, "safe", 1, `invalid-json-result-${index}`);
      const w = worker();
      await step(w);
      const ended = await jobs.get(a, job.id);
      assert.equal(ended.state, "failed");
      assert.equal(ended.error?.code, "result-invalid");
      assert.equal(ended.remoteEffectsUnknown, false);
      assert.equal(await step(w), undefined);
    }
    behaviors.set("safe", async () => ({
      kind: "succeeded",
      result: "valid supplementary character: 😀",
    }));
    const { job } = await submit(a, "safe", 1, "valid-unicode-result");
    await step(worker());
    assert.equal(await jobs.result(a, job.id), "valid supplementary character: 😀");
  });

  test("cancelling a settled failing poll retains uncertainty until remote cancel confirms", async () => {
    for (const name of ["remote", "echo"]) {
      behaviors.set(name, async (context) => {
        if (!context.externalTaskId)
          return { kind: "wait", externalTaskId: `task-${name}`, checkAt: h.clock.now() };
        await jobs.cancelOwn(a, ids.get(name)!);
        return { kind: "failed", code: "poll-failed", message: "Status unavailable" };
      });
    }
    const ids = new Map<string, string>();
    for (const name of ["remote", "echo"]) {
      const { job } = await submit(a, name, 1, `cancel-poll-${name}`);
      ids.set(name, job.id);
      const w = worker();
      await step(w);
      await w.sweep();
      await step(w);
      const ended = await jobs.get(a, job.id);
      assert.equal(ended.state, "cancelled");
      assert.equal(ended.externalTaskId, `task-${name}`);
      assert.equal(ended.remoteEffectsUnknown, name === "echo");
    }
    assert.deepEqual(cancels, ["task-remote"]);
  });

  test("remote cancellation releases the worker slot and ignores late results", async () => {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const nextRan = Promise.withResolvers<void>();
    const contexts = new Map<string, JobCancelContext>();
    for (const task of ["late-confirm", "late-reject"])
      cancelBehaviors.set(task, async (context) => {
        contexts.set(task, context);
        entered.resolve();
        await gate.promise;
        if (task === "late-reject") throw new Error("late cancellation failure");
        return { kind: "confirmed-stopped" };
      });
    let polledId = "";
    behaviors.set("remote", async (context) => {
      if (!context.externalTaskId)
        return {
          kind: "wait",
          externalTaskId: String(context.input),
          ...(context.input === "late-confirm" ? { checkAt: h.clock.now() } : {}),
        };
      await jobs.cancelOwn(a, polledId);
      return { kind: "failed", code: "poll-failed", message: "Status unavailable" };
    });
    behaviors.set("echo", async () => {
      nextRan.resolve();
      return { kind: "succeeded", result: "next" };
    });
    const polled = await submit(a, "remote", "late-confirm", "cancel-deadline-poll");
    polledId = polled.job.id;
    const waiting = await submit(a, "remote", "late-reject", "cancel-deadline-wait");
    const w = worker(1);
    await step(w);
    await step(w);
    await w.sweep();
    const next = await submit(a, "echo", "next", "after-cancel-deadline");
    let cancellation: Promise<unknown> | undefined;
    try {
      w.start();
      await within(entered.promise, 1_000);
      cancellation = jobs.cancelOwn(a, waiting.job.id);
      assert.equal((await jobs.get(a, next.job.id)).state, "queued");
      await within(nextRan.promise, 12_000);
      await within(Promise.all([cancellation, w.stop(1_000)]), 2_000);
      assert.equal((await jobs.get(a, next.job.id)).state, "succeeded");
      assert.equal(w.active, 0);
      assert.equal(contexts.size, 2);
      for (const context of contexts.values()) {
        assert.equal(context.signal.aborted, true);
        await assert.rejects(context.checkout(), (error) => error === context.signal.reason);
        await assert.rejects(context.fetch("https://work.example/late"), (error) => {
          return error === context.signal.reason;
        });
      }
    } finally {
      gate.resolve();
      await within(Promise.all([cancellation, w.stop(0)]), 2_000);
    }
    await new Promise((resolve) => setImmediate(resolve));
    for (const id of [polled.job.id, waiting.job.id]) {
      const ended = await jobs.get(a, id);
      assert.equal(ended.state, "cancelled");
      assert.equal(ended.remoteEffectsUnknown, true);
    }
    assert.equal(lines.filter((line) => line.includes("remote cancel failed")).length, 2);
  });

  for (const action of ["confirmation", "fetch"])
    test(`remote cancellation rejects ${action} past its deadline before timer dispatch`, async (t) => {
      behaviors.set("remote", async () => ({ kind: "wait", externalTaskId: "delayed-timer" }));
      const { job } = await submit(a, "remote", null, `cancel-delayed-timer-${action}`);
      await step(worker());
      let elapsed = 0;
      t.mock.method(performance, "now", () => elapsed);
      let transportCalls = 0;
      t.mock.method(
        c.connections,
        "extensionContext",
        (_definition: unknown, signal: AbortSignal) => ({
          signal,
          fetch: async () => {
            transportCalls++;
            return new Response(null);
          },
        }),
      );
      let context: JobCancelContext | undefined;
      let fetchOutcome: Promise<unknown> | undefined;
      let abortedBeforeDeadlineCheck = false;
      cancelBehaviors.set("delayed-timer", async (scope) => {
        context = scope;
        elapsed = 10_001;
        abortedBeforeDeadlineCheck = scope.signal.aborted;
        if (action === "fetch")
          fetchOutcome = scope.fetch("https://work.example/late").then(
            () => "sent",
            (error: unknown) => error,
          );
        return { kind: "confirmed-stopped" };
      });
      const ended = await jobs.cancelOwn(a, job.id);
      assert.equal(ended.remoteEffectsUnknown, true, "overdue proof must not clear uncertainty");
      assert.equal(abortedBeforeDeadlineCheck, false, "the timer has not dispatched");
      assert.ok(context);
      assert.equal(context.signal.reason.name, "TimeoutError");
      if (action === "fetch") assert.equal(await fetchOutcome, context.signal.reason);
      assert.equal(transportCalls, 0, "an overdue fetch must not reach the transport");
    });

  test("a supported runtime beyond the Node timer range does not abort immediately", async () => {
    jobs = new JobService({
      db,
      connections: c.connections,
      limits: { ...LIMITS, runtimeSeconds: 30 * 86400 },
      publicOrigin: "https://service.test",
      clock: h.clock,
      log: new Log(() => {}),
    });
    behaviors.set("echo", async (context) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(context.signal.aborted, false);
      return { kind: "succeeded", result: "long-runtime" };
    });
    const { job } = await submit(a, "echo", 1, "long-runtime");
    await step(worker());
    assert.equal((await jobs.get(a, job.id)).state, "succeeded");
  });

  test("operator cancellation and its audit record commit atomically", async () => {
    const { job } = await submit(a, "echo", 1, "atomic-cancel");
    const op = { ...a, kind: "operator" } as Principal;
    await sql`create function reject_job_audit() returns trigger language plpgsql as $$ begin raise exception 'audit unavailable'; end $$`.execute(
      db,
    );
    await sql`create trigger reject_job_audit before insert on audit for each row execute function reject_job_audit()`.execute(
      db,
    );
    await assert.rejects(jobs.cancelAny(op, job.id), /audit unavailable/);
    assert.equal((await jobs.get(a, job.id)).state, "queued");
    assert.equal((await jobs.get(a, job.id)).cancelRequested, false);
    await sql`drop trigger reject_job_audit on audit`.execute(db);
    assert.equal((await jobs.cancelAny(op, job.id)).state, "cancelled");
    const audit = await db
      .selectFrom("audit")
      .select("detail")
      .where("action", "=", "job.cancel")
      .where("target", "=", job.id)
      .execute();
    assert.deepEqual(
      audit.map((row) => row.detail),
      [{ state: "cancelled" }],
    );
  });

  test("committed submission keys survive changed handler admission rules", async () => {
    const submission = {
      handler: "echo",
      definitionId: "work",
      input: { accepted: true },
      submissionKey: "upgrade",
    };
    const original = await jobs.submit(a, submission);
    const upgraded = connectionsHarness(db, {
      keys: testKeys(),
      outbound: h.outbound,
      clock: h.clock,
      jobHandlers: [
        handler("echo", {
          limits: { inputBytes: 1 },
          validateInput: () => [{ path: "input", rule: "new-contract" }],
        }),
      ],
    });
    const changed = new JobService({
      db,
      connections: upgraded.connections,
      limits: LIMITS,
      publicOrigin: "https://service.test",
      clock: h.clock,
      log: new Log(() => {}),
    });
    const repeated = await changed.submit(a, submission);
    assert.equal(repeated.created, false);
    assert.equal(repeated.job.id, original.job.id);
    assert.equal(
      await code(changed.submit(a, { ...submission, input: { changed: true } })),
      "submission-key-conflict",
    );
    assert.equal(
      await code(changed.submit(a, { ...submission, submissionKey: "fresh" })),
      "input-too-large",
    );
    const removed = connectionsHarness(db, {
      keys: testKeys(),
      outbound: h.outbound,
      clock: h.clock,
      jobHandlers: [],
    });
    const missing = new JobService({
      db,
      connections: removed.connections,
      limits: LIMITS,
      publicOrigin: "https://service.test",
      clock: h.clock,
      log: new Log(() => {}),
    });
    assert.equal((await missing.submit(a, submission)).job.id, original.job.id);
  });

  test("V20 admission is idempotent per submission key and committed before it answers", async () => {
    assert.equal(await code(submit(b, "echo", 1, "k1")), "not-connected");
    assert.equal(await code(submit(a, "missing", 1, "k1")), "handler-not-found");

    const first = await submit(a, "echo", { b: 1, a: [1, 2] }, "k1");
    assert.equal(first.created, true);
    assert.equal(first.job.state, "queued");
    // Committed: a separate pool sees it at once.
    const { db: other, close } = await (async () => {
      const { openDatabase } = await import("../src/persistence/database.ts");
      const { caCert } = await import("./support/db.ts");
      const url = new URL(process.env.TDAS_TEST_PG as string);
      const name = (
        await db
          .selectNoFrom((eb) => eb.fn<string>("current_database", []).as("n"))
          .executeTakeFirstOrThrow()
      ).n;
      url.pathname = `/${name}`;
      const opened = openDatabase({
        url: url.href,
        tls: { ca: caCert() },
        applicationName: "tdas-other",
      });
      return { db: opened.db, close: () => opened.db.destroy() };
    })();
    assert.ok(
      await other.selectFrom("jobs").select("id").where("id", "=", first.job.id).executeTakeFirst(),
    );
    await close();

    // Same key and the same input in another key order is the same Job.
    const again = await submit(a, "echo", { a: [1, 2], b: 1 }, "k1");
    assert.equal(again.created, false);
    assert.equal(again.job.id, first.job.id);
    assert.equal(
      await code(submit(a, "echo", { a: [2, 1], b: 1 }, "k1")),
      "submission-key-conflict",
    );

    // Concurrent submissions with one key admit one Job.
    const raced = await Promise.all(Array.from({ length: 8 }, () => submit(a, "echo", "x", "k2")));
    assert.equal(new Set(raced.map((r) => r.job.id)).size, 1);
    assert.equal(raced.filter((r) => r.created).length, 1);

    // Another owner's key space is separate, and another owner cannot read the Job.
    await c.connections.setPersonalCredential(b, "work", { kind: "token", value: "bob-key" });
    const bobs = await submit(b, "echo", "x", "k2");
    assert.notEqual(bobs.job.id, raced[0]?.job.id);
    assert.equal(await code(jobs.get(b, first.job.id)), "job-not-found");
    assert.deepEqual((await jobs.listOwn(a)).map((j) => j.submissionKey).sort(), ["k1", "k2"]);

    // With the database gone, admission fails instead of answering accepted.
    await db.destroy();
    await assert.rejects(submit(a, "echo", "y", "k3"));
    closeDb = undefined;
    ({ db, close: closeDb } = await freshDatabase());
  });

  test("a Job runs with the owner's current connection, reports progress and keeps its result after disconnect", async () => {
    behaviors.set("echo", async (ctx) => {
      const lease = await ctx.checkout();
      const request = { target: "/x", headers: [] as [string, string][] };
      lease.apply(request);
      await ctx.progress({ done: 1 });
      return { kind: "succeeded", result: { input: ctx.input, auth: request.headers[0]?.[1] } };
    });
    const { job } = await submit(a, "echo", "hello", "run-1");
    const w = worker();
    assert.equal(await step(w), job.id);
    const done = await jobs.get(a, job.id);
    assert.equal(done.state, "succeeded");
    assert.deepEqual(done.progress, { done: 1 });
    assert.equal(done.result?.available, true);
    assert.deepEqual(await jobs.result(a, job.id), { input: "hello", auth: "Bearer alice-key" });
    await c.connections.disconnectOwn(a, "work");
    assert.deepEqual(await jobs.result(a, job.id), { input: "hello", auth: "Bearer alice-key" });

    // A queued Job whose owner disconnected fails with not-connected when it runs.
    let entered = false;
    behaviors.set("echo", async () => {
      entered = true;
      return { kind: "succeeded", result: "must not execute" };
    });
    await c.connections.setPersonalCredential(a, "work", { kind: "token", value: "alice-key" });
    const second = await submit(a, "echo", "again", "run-2");
    await c.connections.disconnectOwn(a, "work");
    await step(w);
    const failed = await jobs.get(a, second.job.id);
    assert.equal(failed.state, "failed");
    assert.equal(failed.error?.code, "not-connected");
    assert.equal(failed.remoteEffectsUnknown, false);
    assert.equal(entered, false);
    assert.equal(await code(jobs.result(a, second.job.id)), "job-has-no-result");
  });

  test("loss of site trust ends a queued Job even when its handler permits retries", async () => {
    let runs = 0;
    behaviors.set("flaky", async () => {
      runs++;
      return { kind: "succeeded", result: null };
    });
    const { job } = await submit(a, "flaky", null, "untrusted");
    await setSiteEnabled(db, "test", a.trustedSiteId, false);
    await step(worker());
    const ended = await jobs.get(a, job.id);
    assert.equal(ended.state, "failed");
    assert.equal(ended.error?.code, "site-not-trusted");
    assert.equal(ended.remoteEffectsUnknown, false);
    assert.equal(runs, 0);
  });

  test("a callback can arrive after group removal but cannot authorize further work", async () => {
    const group = await groupAdmission(db, h.clock, a);
    startJobs(group.admission);
    let verifier = "";
    let runs = 0;
    behaviors.set("flaky", async (ctx) => {
      runs++;
      verifier = (await ctx.callback()).verifier;
      return { kind: "wait", externalTaskId: "in-flight" };
    });
    const { job } = await submit(a, "flaky", null, "waiting");
    await step(worker());
    await group.expire("deny");
    await jobs.callback(job.id, verifier, { done: true });
    await step(worker());
    const ended = await jobs.get(a, job.id);
    assert.equal(ended.state, "failed");
    assert.equal(ended.error?.code, "admission-denied");
    assert.equal(ended.remoteEffectsUnknown, true);
    assert.equal(runs, 1);
    for (const key of ["new", "waiting"])
      assert.equal(await code(submit(a, "flaky", null, key)), "admission-denied");
  });

  test("an admission outage defers a Job within its retry budget and rechecks before entry", async () => {
    const group = await groupAdmission(db, h.clock, a);
    startJobs(group.admission);
    let runs = 0;
    behaviors.set("replayable", async () => {
      runs++;
      return { kind: "succeeded", result: null };
    });
    const retry = await submit(a, "replayable", null, "retry");
    await group.expire("offline");
    const w = worker();
    await step(w);
    const queued = await jobs.get(a, retry.job.id);
    assert.equal(queued.state, "queued");
    assert.equal(queued.error?.code, "admission-unavailable");
    assert.equal(runs, 0);
    await step(w);
    const failed = await jobs.get(a, retry.job.id);
    assert.equal(failed.state, "failed");
    assert.equal(failed.error?.code, "admission-unavailable");
    assert.equal(failed.remoteEffectsUnknown, false);
    assert.equal(runs, 0);
    await group.expire("allow");
    const recovered = await submit(a, "replayable", null, "recover");
    await group.expire("offline");
    await step(w);
    await group.expire("allow");
    await step(w);
    assert.equal((await jobs.get(a, recovered.job.id)).state, "succeeded");
    assert.equal(runs, 1);
  });

  test("group removal during a handler prevents credential checkout and a delayed provider send", async (t) => {
    const group = await groupAdmission(db, h.clock, a);
    startJobs(group.admission);
    const upstream = t.mock.method(h.outbound, "request", async () => {
      throw new Error("must not send");
    });
    let checkoutError = "";
    behaviors.set("replayable", async (ctx) => {
      const body = new ReadableStream({
        async pull(controller) {
          await group.expire("deny");
          checkoutError = await code(ctx.checkout());
          controller.close();
        },
      });
      const request = new Request("https://work.example/charge", {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit);
      await ctx.fetch(request);
      return { kind: "succeeded", result: null };
    });
    const { job } = await submit(a, "replayable", null, "during-handler");
    await step(worker());
    const ended = await jobs.get(a, job.id);
    assert.equal(checkoutError, "admission-denied");
    assert.equal(ended.state, "failed");
    assert.equal(ended.error?.code, "admission-denied");
    assert.equal(ended.remoteEffectsUnknown, true);
    assert.equal(upstream.mock.callCount(), 0);
  });

  for (const result of ["failed", "succeeded", "wait"] as const) {
    test(`caught owner denial overrides a handler's ${result} result without replay`, async () => {
      const group = await groupAdmission(db, h.clock, a);
      startJobs(group.admission);
      let denied: string | undefined;
      behaviors.set("flaky", async (ctx) => {
        if (result === "failed" && !ctx.externalTaskId)
          return { kind: "wait", externalTaskId: "original", checkAt: h.clock.now() };
        await group.expire("deny");
        denied = await code(
          result === "succeeded" ? ctx.fetch("https://work.example/info") : ctx.checkout(),
        );
        if (result === "succeeded") return { kind: result, result: "cached" };
        if (result === "wait") return { kind: result, externalTaskId: "new-task" };
        return { kind: result, code: "provider-unavailable", message: "Cannot connect" };
      });
      const { job } = await submit(a, "flaky", null, result);
      const w = worker();
      await step(w);
      if (result === "failed") {
        await w.sweep();
        await step(w);
      }
      assert.equal(denied, "admission-denied");
      const ended = await jobs.get(a, job.id);
      assert.equal(ended.state, "failed");
      assert.equal(ended.error?.code, "admission-denied");
      assert.equal(ended.remoteEffectsUnknown, true);
      const task = await db
        .selectFrom("jobs")
        .select(["external_task_id", "external_task_settled"])
        .where("id", "=", job.id)
        .executeTakeFirstOrThrow();
      assert.equal(
        task.external_task_id,
        result === "wait" ? "new-task" : result === "failed" ? "original" : null,
      );
      assert.equal(task.external_task_settled, false);
      await group.expire("allow");
      assert.equal(await step(w), undefined);
    });
  }

  for (const result of ["failed", "succeeded", "wait"] as const) {
    for (const dispatched of [false, true]) {
      test(`caught owner denial past the deadline overrides ${result}, timer dispatch=${dispatched}`, async (t) => {
        const w = worker();
        behaviors.set("settlement", async () => ({
          kind: "wait",
          externalTaskId: "denied-task",
          checkAt: h.clock.now(),
        }));
        const { job } = await submit(a, "settlement", null, "denied-after-deadline");
        await step(w);
        await w.sweep();
        const claim = await w.claim();
        assert.ok(claim);
        t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
        claim.deadline_at = new Date(h.clock.now().getTime() + 50);
        await db
          .updateTable("jobs")
          .set({ deadline_at: claim.deadline_at })
          .where("id", "=", job.id)
          .execute();
        let denied: string | undefined;
        let aborted: boolean | undefined;
        let returned = false;
        behaviors.set("settlement", async (ctx) => {
          await setSiteEnabled(db, "test", a.trustedSiteId, false);
          denied = await code(ctx.checkout());
          h.clock.offsetMs += 100;
          if (dispatched)
            await within(
              new Promise<void>((resolve) =>
                ctx.signal.addEventListener("abort", () => resolve(), { once: true }),
              ),
              1000,
            );
          aborted = ctx.signal.aborted;
          returned = true;
          if (result === "succeeded") return { kind: result, result: "cached" };
          if (result === "wait") return { kind: result, externalTaskId: "denied-task" };
          return { kind: result, code: "provider-unavailable", message: "Cannot poll the task" };
        });
        try {
          await w.execute(claim);
        } finally {
          t.mock.timers.reset();
        }
        assert.equal(denied, "site-not-trusted");
        assert.equal(aborted, dispatched);
        assert.equal(returned, true);
        const ended = await jobs.get(a, job.id);
        assert.equal(ended.state, "failed");
        assert.equal(ended.error?.code, "site-not-trusted");
        assert.equal(ended.remoteEffectsUnknown, true);
        const task = await db
          .selectFrom("jobs")
          .select(["external_task_id", "external_task_settled"])
          .where("id", "=", job.id)
          .executeTakeFirstOrThrow();
        assert.deepEqual(task, {
          external_task_id: "denied-task",
          external_task_settled: false,
        });
        assert.deepEqual(cancels, []);
        await setSiteEnabled(db, "test", a.trustedSiteId, true);
        assert.equal(await step(w), undefined);
      });
    }
  }

  test("a handler's own admission error code does not suppress declared retries", async () => {
    behaviors.set("flaky", async (ctx) => {
      if (ctx.attempt > 1) return { kind: "succeeded", result: null };
      await ctx.checkout();
      const signal = AbortSignal.abort(
        new ServiceError(403, "admission-denied", "Provider queue full"),
      );
      const failure = await code(ctx.fetch("https://work.example/info", { signal }));
      return { kind: "failed", code: failure, message: "Provider queue full" };
    });
    const { job } = await submit(a, "flaky", null, "collision");
    const w = worker();
    await step(w);
    const queued = await jobs.get(a, job.id);
    assert.equal(queued.state, "queued");
    assert.equal(queued.error?.code, "admission-denied");
    await step(w);
    assert.equal((await jobs.get(a, job.id)).state, "succeeded");
  });

  test("recorded cancellation takes priority over a caught owner denial", async () => {
    const group = await groupAdmission(db, h.clock, a);
    startJobs(group.admission);
    const { job } = await submit(a, "flaky", null, "cancel-denied");
    let denied: string | undefined;
    behaviors.set("flaky", async (ctx) => {
      await group.expire("deny");
      denied = await code(ctx.checkout());
      await jobs.cancelOwn(a, job.id);
      return { kind: "succeeded", result: "cached" };
    });
    await step(worker());
    assert.equal(denied, "admission-denied");
    const ended = await jobs.get(a, job.id);
    assert.equal(ended.state, "cancelled");
    assert.equal(ended.remoteEffectsUnknown, true);
  });

  test("pre-entry authority failures retain earlier uncertainty and allow settled retries", async () => {
    const prior = await submit(a, "echo", 1, "prior-authority-failure");
    await db
      .updateTable("jobs")
      .set({ earlier_effects_unknown: true })
      .where("id", "=", prior.job.id)
      .execute();
    await c.connections.disconnectOwn(a, "work");
    await step(worker());
    assert.equal((await jobs.get(a, prior.job.id)).remoteEffectsUnknown, true);

    await c.connections.setPersonalCredential(a, "work", { kind: "token", value: "alice-key" });
    const retry = await submit(a, "flaky", 1, "retry-authority-failure");
    let entered = 0;
    behaviors.set("flaky", async () => {
      entered++;
      return { kind: "succeeded", result: "completed" };
    });
    await c.connections.disconnectOwn(a, "work");
    const w = worker();
    await step(w);
    assert.equal((await jobs.get(a, retry.job.id)).state, "queued");
    assert.equal(entered, 0);
    await c.connections.setPersonalCredential(a, "work", { kind: "token", value: "alice-key" });
    await step(w);
    assert.equal((await jobs.get(a, retry.job.id)).state, "succeeded");
    assert.equal(entered, 1);
  });

  test("a disconnected resumed Job retains uncertainty about its outstanding remote task", async () => {
    let entered = 0;
    behaviors.set("echo", async () => {
      entered++;
      return { kind: "wait", externalTaskId: "outstanding-task", checkAt: h.clock.now() };
    });
    const { job } = await submit(a, "echo", 1, "disconnected-resume");
    const w = worker();
    await step(w);
    assert.equal((await jobs.get(a, job.id)).state, "waiting");
    await c.connections.disconnectOwn(a, "work");
    await w.sweep();
    await step(w);
    const failed = await jobs.get(a, job.id);
    assert.equal(failed.state, "failed");
    assert.equal(failed.error?.code, "not-connected");
    assert.equal(failed.remoteEffectsUnknown, true);
    assert.equal(entered, 1);
  });

  test("failure outcomes distinguish admission, settlement and uncertainty for new and resumed attempts", async () => {
    for (const resumed of [false, true]) {
      for (const outcome of ["admission", "settled", "uncertain"] as const) {
        for (const prior of [false, true]) {
          for (const name of ["echo", "flaky"]) {
            const scenario = `${resumed}-${outcome}-${prior}-${name}`;
            const w = worker();
            behaviors.set(name, async () => ({
              kind: "wait",
              externalTaskId: scenario,
              checkAt: h.clock.now(),
            }));
            const { job } = await submit(a, name, 1, `outcome-${scenario}`);
            if (resumed) {
              await step(w);
              await w.sweep();
            }
            await db
              .updateTable("jobs")
              .set({ earlier_effects_unknown: prior })
              .where("id", "=", job.id)
              .execute();
            let entered = 0;
            behaviors.set(name, async (context) => {
              entered++;
              assert.equal(context.externalTaskId, resumed ? scenario : undefined);
              if (outcome === "uncertain") throw new Error("Provider result unknown");
              return {
                kind: "failed",
                code: "provider-failed",
                message: "Provider confirmed failure",
              };
            });
            if (outcome === "admission") await c.connections.disconnectOwn(a, "work");
            await step(w);
            const result = await jobs.get(a, job.id);
            const retries = name === "flaky" && outcome !== "uncertain";
            assert.equal(result.state, retries ? "queued" : "failed", scenario);
            assert.equal(entered, outcome === "admission" ? 0 : 1, scenario);
            if (!retries)
              assert.equal(
                result.remoteEffectsUnknown,
                prior || outcome === "uncertain" || (outcome === "admission" && resumed),
                scenario,
              );
            if (outcome === "admission")
              await c.connections.setPersonalCredential(a, "work", {
                kind: "token",
                value: "alice-key",
              });
            if (retries) {
              // Once a later handler confirms settlement, the old task ID is historical.
              behaviors.set(name, async () => ({
                kind: "failed",
                code: "provider-failed",
                message: "Provider confirmed failure",
              }));
              while (await step(w)) {}
              const terminal = await jobs.get(a, job.id);
              assert.equal(terminal.state, "failed", scenario);
              assert.equal(terminal.remoteEffectsUnknown, prior, scenario);
            }
          }
        }
      }
    }
  });

  test("settled task retries preserve resume context across reopening without reviving remote work", async () => {
    const location = new URL(process.env.TDAS_TEST_PG as string);
    location.pathname = `/${(await sql<{ name: string }>`select current_database() as name`.execute(db)).rows[0]!.name}`;
    const openWorker = () => {
      const opened = openDatabase({
        url: location.href,
        tls: { ca: caCert() },
        applicationName: "reopened-job-worker",
      });
      return {
        db: opened.db,
        worker: new JobWorker({
          db: opened.db,
          connections: c.connections,
          jobs,
          clock: h.clock,
          log: new Log(() => {}),
          concurrency: 1,
        }),
      };
    };
    for (const prior of [false, true]) {
      for (const action of [
        "deny",
        "cancel",
        "cancel-running",
        "sweep-cancel",
        "deadline",
        "lease-expiry",
        "wait-again",
      ] as const) {
        const key = `settled-reopen-${prior}-${action}`;
        let callback: Awaited<ReturnType<JobRunContext["callback"]>> | undefined;
        behaviors.set("settlement", async (ctx) => {
          callback = await ctx.callback();
          return { kind: "wait", externalTaskId: key };
        });
        const { job } = await submit(a, "settlement", 1, key);
        let current = openWorker();
        try {
          await step(current.worker);
          assert.ok(callback);
          await jobs.callback(job.id, callback.verifier, { known: key });
          await db
            .updateTable("jobs")
            .set({ earlier_effects_unknown: prior })
            .where("id", "=", job.id)
            .execute();
          behaviors.set("settlement", async (ctx) => {
            assert.equal(ctx.externalTaskId, key);
            assert.deepEqual(ctx.resume, { known: key });
            return { kind: "failed", code: "provider-failed", message: "Task definitively failed" };
          });
          await step(current.worker);
          assert.equal((await jobs.get(a, job.id)).state, "queued");
          await current.db.destroy();
          current = openWorker();
          const before = cancels.length;
          if (action === "deny") {
            await c.connections.disconnectOwn(a, "work");
            await step(current.worker);
            await c.connections.setPersonalCredential(a, "work", {
              kind: "token",
              value: "alice-key",
            });
          } else if (action === "cancel") {
            await jobs.cancelOwn(a, job.id);
          } else if (action === "cancel-running") {
            const claimed = await current.worker.claim();
            assert.ok(claimed);
            await jobs.cancelOwn(a, job.id);
            await c.connections.disconnectOwn(a, "work");
            await current.worker.execute(claimed);
            await c.connections.setPersonalCredential(a, "work", {
              kind: "token",
              value: "alice-key",
            });
          } else if (action === "deadline") {
            await db
              .updateTable("jobs")
              .set({ deadline_at: new Date(h.clock.now().getTime() - 1) })
              .where("id", "=", job.id)
              .execute();
            await current.worker.sweep();
          } else if (action === "lease-expiry") {
            assert.ok(await current.worker.claim());
            await db
              .updateTable("jobs")
              .set({ lease_expires_at: sql<Date>`clock_timestamp() - interval '1 second'` })
              .where("id", "=", job.id)
              .execute();
            await current.worker.sweep();
          } else if (action === "sweep-cancel") {
            await db
              .updateTable("jobs")
              .set({ cancel_requested: true })
              .where("id", "=", job.id)
              .execute();
            await current.worker.sweep();
          } else {
            behaviors.set("settlement", async (ctx) => {
              assert.equal(ctx.externalTaskId, key);
              assert.deepEqual(ctx.resume, { known: key });
              return { kind: "wait", externalTaskId: `${key}-new` };
            });
            await step(current.worker);
            await jobs.cancelOwn(a, job.id);
          }
          const terminal = await jobs.get(a, job.id);
          assert.equal(terminal.remoteEffectsUnknown, prior || action === "lease-expiry", key);
          assert.equal(
            terminal.state,
            action === "deny" || action === "deadline"
              ? "failed"
              : action === "lease-expiry"
                ? "interrupted"
                : "cancelled",
            key,
          );
          assert.deepEqual(
            cancels.slice(before),
            action === "wait-again" ? [`${key}-new`] : [],
            key,
          );
        } finally {
          await current.db.destroy();
        }
      }
    }
  });

  test("V21 an expired claim is interrupted without replay even when its handler declares replay safe", async () => {
    const unsafe = await submit(a, "echo", 1, "crash-1");
    const safe = await submit(a, "safe", 1, "crash-2");
    const crashed = worker();
    // The worker claims both and dies before finishing either.
    assert.ok(await crashed.claim());
    assert.ok(await crashed.claim());

    const survivor = worker();
    await survivor.sweep();
    assert.equal((await jobs.get(a, unsafe.job.id)).state, "running");
    await db
      .updateTable("jobs")
      .set({ lease_expires_at: sql<Date>`clock_timestamp() - interval '1 second'` })
      .where("state", "=", "running")
      .execute();
    await survivor.sweep();
    const interrupted = await jobs.get(a, unsafe.job.id);
    assert.equal(interrupted.state, "interrupted");
    assert.equal(interrupted.remoteEffectsUnknown, true);
    assert.equal(interrupted.error?.code, "interrupted");
    assert.equal((await jobs.get(a, safe.job.id)).state, "interrupted");
    assert.equal(await step(survivor), undefined);

    // The crashed worker's late ending cannot overwrite what the survivor decided.
    const stale = await db
      .selectFrom("jobs")
      .select("state")
      .where("id", "=", unsafe.job.id)
      .executeTakeFirstOrThrow();
    assert.equal(stale.state, "interrupted");
  });

  test("a cancel that commits while lease recovery waits for the row lock ends the Job cancelled", async () => {
    for (const [name, key] of [
      ["echo", "expire-unsafe"],
      ["safe", "expire-safe"],
    ] as const) {
      const { job } = await submit(a, name, 1, key);
      const crashed = worker();
      assert.equal((await crashed.claim())?.id, job.id);
      await db
        .updateTable("jobs")
        .set({ lease_expires_at: sql<Date>`clock_timestamp() - interval '1 second'` })
        .where("state", "=", "running")
        .execute();
      const survivor = worker();
      let sweeping: Promise<void> | undefined;
      await db.transaction().execute(async (holder) => {
        await sql`select id from jobs where id = ${job.id} for update`.execute(holder);
        sweeping = survivor.sweep();
        for (let i = 0; ; i++) {
          const { rows } = await sql<{ n: string }>`
            select count(*) as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
          `.execute(db);
          if (Number(rows[0]?.n) > 0) break;
          assert.ok(i < 250, "lease recovery never waited on the lock");
          await new Promise((r) => setTimeout(r, 20));
        }
        // What a cancel of a running Job commits.
        await holder
          .updateTable("jobs")
          .set({ cancel_requested: true })
          .where("id", "=", job.id)
          .execute();
      });
      await sweeping;
      const ended = await jobs.get(a, job.id);
      assert.equal(ended.state, "cancelled", name);
      assert.equal(ended.remoteEffectsUnknown, true, name);
      assert.equal(ended.error, undefined, name);
      assert.equal(await survivor.claim(), undefined, name);
    }
  });

  for (const [name, failure, expectedCode] of [
    [
      "read timeout",
      Object.assign(new Error("read timed out"), { code: "ETIMEDOUT" }),
      "upstream-timeout",
    ],
    [
      "socket timeout",
      Object.assign(
        new Error("socket failed", {
          cause: Object.assign(new Error("read timed out"), { code: "ETIMEDOUT" }),
        }),
        { code: "UND_ERR_SOCKET" },
      ),
      "upstream-timeout",
    ],
    [
      "SSL read interruption",
      Object.assign(new Error("SSL read failed"), {
        code: "ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC",
      }),
      "upstream-interrupted",
    ],
  ] as const) {
    test(`a Job response-body ${name} cannot report that its request was not sent`, async (t) => {
      let performed = 0;
      const server = await standIn((request, response) => {
        void readBody(request).then(() => {
          performed++;
          response.writeHead(200, { "content-type": "application/json" });
          response.write('{"partial":');
        });
      });
      t.after(() => server.close());
      await c.definitions.create("test", {
        id: "body-failure",
        displayName: "Body failure",
        authentication: { method: "none" },
        ownership: "shared",
        apiHosts: [server.origin],
        privateHosts: true,
        audience: [(await c.definitions.get("work"))!.audience[0]],
      });
      const request = h.outbound.request.bind(h.outbound);
      let receivedPartialBody = false;
      t.mock.method(h.outbound, "request", async (...args: Parameters<typeof request>) => {
        const response = await request(...args);
        assert.equal(response.status, 200);
        const source = response.body;
        // Model a platform read failure only after real HTTPS headers and body bytes arrive.
        return {
          ...response,
          body: Readable.from(
            (async function* () {
              for await (const chunk of source) {
                receivedPartialBody = true;
                yield chunk;
                throw failure;
              }
            })(),
          ),
        };
      });
      behaviors.set("echo", async (context) => {
        await context.fetch(`${server.origin}/charge`, { method: "POST", body: "one operation" });
        return { kind: "succeeded", result: null };
      });
      const { job } = await jobs.submit(a, {
        handler: "echo",
        definitionId: "body-failure",
        input: null,
        submissionKey: name.replaceAll(" ", "-"),
      });
      await step(worker());
      const ended = await jobs.get(a, job.id);
      assert.equal(receivedPartialBody, true);
      assert.equal(performed, 1);
      assert.equal(ended.state, "failed");
      assert.equal(ended.attempt, 1);
      assert.equal(ended.remoteEffectsUnknown, true);
      assert.equal(ended.error?.code, expectedCode);
      assert.equal(ended.error?.upstream, "may-have-been-sent");
    });
  }

  test("settled failures retry only when the handler opts in", async () => {
    let calls = 0;
    behaviors.set("flaky", async () => {
      calls++;
      return calls < 3
        ? { kind: "failed", code: "busy", message: "try later" }
        : { kind: "succeeded", result: calls };
    });
    behaviors.set("echo", async () => ({ kind: "failed", code: "busy", message: "no" }));
    const flaky = await submit(a, "flaky", 1, "f1");
    const plain = await submit(a, "echo", 1, "f2");
    const w = worker();
    while (await step(w)) {}
    assert.equal((await jobs.get(a, flaky.job.id)).state, "succeeded");
    assert.equal(calls, 3);
    const failed = await jobs.get(a, plain.job.id);
    assert.equal(failed.state, "failed");
    assert.equal(failed.attempt, 1);
  });

  test("an attempt whose outcome is unknown is replayed only when the handler declares replay safe", async () => {
    // A provider that performs each operation it receives, counted here, and then drops the
    // connection, so the handler never learns whether its operation happened.
    let performed = 0;
    const lossy: StandIn = await standIn((req, _res) => {
      void readBody(req).then(() => {
        performed++;
        req.socket.destroy();
      });
    });
    try {
      await c.definitions.create("test", {
        id: "lossy",
        displayName: "Lossy",
        authentication: { method: "static" },
        ownership: "personal",
        apiHosts: [lossy.origin],
        audience: [((await listSites(db))[0] as { id: string }).id],
        privateHosts: true,
      });
      await c.connections.setPersonalCredential(a, "lossy", { kind: "token", value: "alice-key" });
      const operate: Behavior = async (ctx) => {
        await ctx.fetch(`${lossy.origin}/charge`, {
          method: "POST",
          body: "1",
          signal: ctx.signal,
        });
        return { kind: "succeeded", result: "unreachable" };
      };
      const run = (name: string, key: string) =>
        jobs.submit(a, { handler: name, definitionId: "lossy", input: 1, submissionKey: key });
      const w = worker();

      // Declared retries cover settled failures only; this outcome is not settled.
      behaviors.set("flaky", operate);
      const unsafe = await run("flaky", "lost-1");
      while (await step(w)) {}
      assert.equal(performed, 1);
      const ended = await jobs.get(a, unsafe.job.id);
      assert.equal(ended.state, "failed");
      assert.equal(ended.attempt, 1);
      assert.equal(ended.error?.upstream, "may-have-been-sent");
      assert.equal(ended.remoteEffectsUnknown, true);

      // A handler that throws after acting is just as uncertain, whatever it throws.
      performed = 0;
      behaviors.set("flaky", async (ctx) => {
        await operate(ctx).catch(() => {});
        throw new ServiceError(400, "bad-input", "The handler gave up", { upstream: "not-sent" });
      });
      const thrown = await run("flaky", "lost-2");
      while (await step(w)) {}
      assert.equal(performed, 1);
      assert.equal((await jobs.get(a, thrown.job.id)).remoteEffectsUnknown, true);

      // A handler that declares replay safe is replayed, and the uncertainty stays on the record.
      performed = 0;
      behaviors.set("replayable", operate);
      const safe = await run("replayable", "lost-3");
      while (await step(w)) {}
      assert.equal(performed, 2);
      const replayed = await jobs.get(a, safe.job.id);
      assert.equal(replayed.state, "failed");
      assert.equal(replayed.attempt, 2);
      assert.equal(replayed.remoteEffectsUnknown, true);

      // An uncertain first attempt followed by a settled failure still reports the first attempt.
      performed = 0;
      let attempts = 0;
      behaviors.set("replayable", async (ctx) =>
        ++attempts === 1
          ? await operate(ctx)
          : { kind: "failed", code: "rejected", message: "The provider refused" },
      );
      const mixed = await run("replayable", "lost-4");
      while (await step(w)) {}
      assert.equal(performed, 1);
      const settled = await jobs.get(a, mixed.job.id);
      assert.equal(settled.state, "failed");
      assert.equal(settled.error?.code, "rejected");
      assert.equal(settled.remoteEffectsUnknown, true);
    } finally {
      await lossy.close();
    }
  });

  test("an attempt whose lease expires while its commit waits cannot publish or retry", async () => {
    for (const ending of ["succeeded", "wait", "failed", "thrown"] as const) {
      const w = worker();
      behaviors.set("replayable", async () => {
        if (ending === "thrown") throw new Error("lost response");
        if (ending === "wait") return { kind: "wait", externalTaskId: "pending-task" };
        if (ending === "failed") return { kind: "failed", code: "rejected", message: "Rejected" };
        return { kind: "succeeded", result: "too late" };
      });
      const { job } = await submit(a, "replayable", null, `expired-commit-${ending}`);
      const claim = await w.claim();
      assert.ok(claim);
      let running: Promise<void> | undefined;
      await db.transaction().execute(async (holder) => {
        await sql`select id from jobs where id = ${job.id} for update`.execute(holder);
        running = w.execute(claim);
        for (let i = 0; ; i++) {
          const { rows } = await sql<{ n: string }>`
            select count(*) as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
          `.execute(db);
          if (Number(rows[0]?.n) > 0) break;
          assert.ok(i < 250, "the worker's commit never waited on the lock");
          await new Promise((r) => setTimeout(r, 20));
        }
        await holder
          .updateTable("jobs")
          .set({ lease_expires_at: sql<Date>`clock_timestamp() - interval '1 second'` })
          .where("id", "=", job.id)
          .execute();
      });
      await running;
      assert.equal((await jobs.get(a, job.id)).state, "running", ending);
      assert.equal(
        (await db.selectFrom("job_results").select("job_id").where("job_id", "=", job.id).execute())
          .length,
        0,
        ending,
      );
      await w.sweep();
      const recovered = await jobs.get(a, job.id);
      assert.equal(recovered.state, "interrupted", ending);
      assert.equal(recovered.remoteEffectsUnknown, true, ending);
      assert.equal(await w.claim(), undefined, ending);
    }
  });

  for (const dispatched of [false, true]) {
    for (const priorUncertainty of [false, true]) {
      test(`a settled failure past the deadline survives timer dispatch=${dispatched}, prior uncertainty=${priorUncertainty}`, async (t) => {
        const w = worker();
        behaviors.set("settlement", async () => ({
          kind: "wait",
          externalTaskId: "settled-late-task",
          checkAt: h.clock.now(),
        }));
        const { job } = await submit(a, "settlement", null, "late-settled-failure");
        await step(w);
        await w.sweep();
        const claim = await w.claim();
        assert.ok(claim);
        // Freeze wall time before setup so its duration cannot expire the handler's deadline.
        // Keep native timers intact, then advance the fixture clock only inside the handler.
        t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
        claim.deadline_at = new Date(h.clock.now().getTime() + 50);
        await db
          .updateTable("jobs")
          .set({ deadline_at: claim.deadline_at, earlier_effects_unknown: priorUncertainty })
          .where("id", "=", job.id)
          .execute();
        behaviors.set("settlement", async ({ signal, externalTaskId }) => {
          assert.equal(externalTaskId, "settled-late-task");
          h.clock.offsetMs += 100;
          if (dispatched)
            await within(
              new Promise<void>((resolve) =>
                signal.addEventListener("abort", () => resolve(), { once: true }),
              ),
              1000,
            );
          assert.equal(signal.aborted, dispatched);
          return { kind: "failed", code: "provider-rejected", message: "The task was rejected" };
        });
        try {
          await w.execute(claim);
        } finally {
          t.mock.timers.reset();
        }
        const ended = await jobs.get(a, job.id);
        assert.equal(ended.state, "failed");
        assert.deepEqual(ended.error, {
          code: "provider-rejected",
          message: "The task was rejected",
        });
        assert.equal(ended.remoteEffectsUnknown, priorUncertainty);
        assert.equal(await w.claim(), undefined);
        assert.deepEqual(cancels, []);
        const stored = await db
          .selectFrom("jobs")
          .select("external_task_settled")
          .where("id", "=", job.id)
          .executeTakeFirstOrThrow();
        assert.equal(stored.external_task_settled, true);
      });
    }
  }

  test("a success that reaches its commit after the deadline is not published", async () => {
    const w = worker();
    const shortDeadline = async () => {
      const claimed = await w.claim();
      assert.ok(claimed);
      claimed.deadline_at = new Date(h.clock.now().getTime() + 60_000);
      await db
        .updateTable("jobs")
        .set({ deadline_at: claimed.deadline_at })
        .where("id", "=", claimed.id)
        .execute();
      return claimed;
    };
    const unpublished = async (id: string) => {
      const ended = await jobs.get(a, id);
      assert.equal(ended.state, "failed");
      assert.equal(ended.error?.code, "runtime-exceeded");
      assert.equal(ended.remoteEffectsUnknown, true);
      assert.equal(ended.result, undefined);
      const stored = await db.selectFrom("job_results").select("job_id").where("job_id", "=", id);
      assert.equal((await stored.execute()).length, 0);
      return ended;
    };

    // The handler crosses the deadline before the pending timer can dispatch.
    behaviors.set("echo", async () => {
      h.clock.offsetMs += 61_000;
      return { kind: "succeeded", result: "late" };
    });
    const blocked = await submit(a, "echo", 1, "late-1");
    await w.execute(await shortDeadline());
    await unpublished(blocked.job.id);

    // The commit waits on another session's lock on the row, and the deadline passes meanwhile.
    behaviors.set("echo", async () => ({ kind: "succeeded", result: "late" }));
    const waited = await submit(a, "echo", 2, "late-2");
    const claimed = await shortDeadline();
    let running: Promise<void> | undefined;
    let released: Date | undefined;
    await db.transaction().execute(async (holder) => {
      await sql`select id from jobs where id = ${claimed.id} for update`.execute(holder);
      running = w.execute(claimed);
      // Wait until the worker's commit is blocked on the row lock in this database.
      for (let i = 0; ; i++) {
        const { rows } = await sql<{ n: string }>`
          select count(*) as n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
        `.execute(db);
        if (Number(rows[0]?.n) > 0) break;
        assert.ok(i < 250, "the worker's commit never waited on the lock");
        await new Promise((r) => setTimeout(r, 20));
      }
      // The handler returned in time; the deadline passes while its commit waits.
      h.clock.offsetMs += 61_000;
      released = h.clock.now();
    });
    await running;
    const ended = await unpublished(waited.job.id);
    assert.ok(new Date(ended.finishedAt as string) >= (released as Date));

    // A late success is not published even when its result could not have been stored anyway.
    behaviors.set("small", async () => {
      h.clock.offsetMs += 61_000;
      return { kind: "succeeded", result: "y".repeat(100) };
    });
    const oversized = await submit(a, "small", 1, "late-3");
    await w.execute(await shortDeadline());
    await unpublished(oversized.job.id);
    behaviors.set("small", async () => {
      h.clock.offsetMs += 61_000;
      return { kind: "succeeded", result: 1n };
    });
    const invalid = await submit(a, "small", 1, "late-4");
    await w.execute(await shortDeadline());
    await unpublished(invalid.job.id);
  });

  test("a cancel that commits while an ending waits for the row lock wins over that ending", async () => {
    const w = worker();
    /** Runs the next Job; a cancel commits after the handler returns but before its commit locks the row. */
    const cancelledDuringCommit = async (id: string) => {
      const claimed = await w.claim();
      assert.equal(claimed?.id, id);
      let running: Promise<void> | undefined;
      await db.transaction().execute(async (holder) => {
        await sql`select id from jobs where id = ${id} for update`.execute(holder);
        running = w.execute(claimed);
        for (let i = 0; ; i++) {
          const { rows } = await sql<{ n: string }>`
            select count(*) as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
          `.execute(db);
          if (Number(rows[0]?.n) > 0) break;
          assert.ok(i < 250, "the worker's commit never waited on the lock");
          await new Promise((r) => setTimeout(r, 20));
        }
        // What a cancel of a running Job commits.
        await holder
          .updateTable("jobs")
          .set({ cancel_requested: true })
          .where("id", "=", id)
          .execute();
      });
      await running;
      const ended = await jobs.get(a, id);
      const stored = await db.selectFrom("job_results").select("job_id").where("job_id", "=", id);
      assert.equal((await stored.execute()).length, 0);
      return ended;
    };

    // A success is discarded; the provider acted, so its effects are unknown.
    behaviors.set("echo", async () => ({ kind: "succeeded", result: "done" }));
    const succeeded = await submit(a, "echo", 1, "cx-1");
    const s = await cancelledDuringCommit(succeeded.job.id);
    assert.equal(s.state, "cancelled");
    assert.equal(s.result, undefined);
    assert.equal(s.remoteEffectsUnknown, true);

    // So is a success whose result could not be stored: the handler finished, so the provider acted.
    behaviors.set("small", async () => ({ kind: "succeeded", result: "y".repeat(100) }));
    const oversized = await submit(a, "small", 1, "cx-4");
    const o = await cancelledDuringCommit(oversized.job.id);
    assert.equal(o.state, "cancelled");
    assert.equal(o.remoteEffectsUnknown, true);
    behaviors.set("small", async () => ({ kind: "succeeded", result: 1n }));
    const invalid = await submit(a, "small", 1, "cx-5");
    const i = await cancelledDuringCommit(invalid.job.id);
    assert.equal(i.state, "cancelled");
    assert.equal(i.remoteEffectsUnknown, true);

    // A settled failure that would retry ends cancelled instead, with nothing left unknown.
    behaviors.set("flaky", async () => ({ kind: "failed", code: "busy", message: "try later" }));
    const settled = await submit(a, "flaky", 1, "cx-2");
    const f = await cancelledDuringCommit(settled.job.id);
    assert.equal(f.state, "cancelled");
    assert.equal(f.attempt, 1);
    assert.equal(f.remoteEffectsUnknown, false);

    // An uncertain outcome that would be replayed ends cancelled and keeps its uncertainty.
    behaviors.set("replayable", async () => {
      throw new Error("lost");
    });
    const uncertain = await submit(a, "replayable", 1, "cx-3");
    const u = await cancelledDuringCommit(uncertain.job.id);
    assert.equal(u.state, "cancelled");
    assert.equal(u.attempt, 1);
    assert.equal(u.remoteEffectsUnknown, true);
    assert.equal(await w.claim(), undefined);
  });

  test("shutdown cancellation cleans up its persisted task once and retains independent uncertainty", async () => {
    for (const ending of ["throw", "wait"] as const) {
      const initialTask = `prior-${ending}`;
      behaviors.set("remote", async () => ({
        kind: "wait",
        externalTaskId: initialTask,
        checkAt: h.clock.now(),
      }));
      const { job } = await submit(a, "remote", null, `shutdown-poll-${ending}`);
      const w = worker(1, 600_000);
      await step(w);
      await w.sweep();
      let started!: () => void;
      const running = new Promise<void>((resolve) => {
        started = resolve;
      });
      behaviors.set("remote", async (context) => {
        assert.equal(context.externalTaskId, initialTask);
        started();
        await new Promise<void>((resolve) =>
          context.signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        if (ending === "wait") return { kind: "wait", externalTaskId: "replacement-task" };
        throw new Error("poll aborted");
      });
      try {
        w.start();
        await running;
        assert.equal((await jobs.cancelOwn(a, job.id)).state, "running");
        const before = cancels.length;
        await w.stop(0);
        const ended = await jobs.get(a, job.id);
        const task = ending === "wait" ? "replacement-task" : initialTask;
        assert.equal(ended.state, "cancelled");
        assert.equal(ended.externalTaskId, task);
        assert.deepEqual(cancels.slice(before), [task]);
        // Stopping the task does not settle effects of the locally interrupted poll.
        assert.equal(ended.remoteEffectsUnknown, true);
        const persisted = await db
          .selectFrom("jobs")
          .select("earlier_effects_unknown")
          .where("id", "=", job.id)
          .executeTakeFirstOrThrow();
        assert.equal(persisted.earlier_effects_unknown, true);
      } finally {
        await w.stop(0);
      }
    }
  });

  test("confirmed cancellation of a pending poll clears task-only uncertainty when its deadline precedes entry", async () => {
    behaviors.set("remote", async () => ({
      kind: "wait",
      externalTaskId: "task-before-deadline",
      checkAt: h.clock.now(),
    }));
    const { job } = await submit(a, "remote", null, "deadline-before-entry-cancel");
    const w = worker();
    await step(w);
    await w.sweep();
    const poll = await w.claim();
    assert.ok(poll);
    await jobs.cancelOwn(a, job.id);
    poll.deadline_at = h.clock.now();
    await w.execute(poll);
    const ended = await jobs.get(a, job.id);
    assert.equal(ended.state, "cancelled");
    assert.deepEqual(cancels, ["task-before-deadline"]);
    assert.equal(ended.remoteEffectsUnknown, false);
  });

  test("a wait returned on deadline hands its task to a concurrent cancellation", async () => {
    const w = worker(1, 60_000);
    behaviors.set("remote", async () => ({
      kind: "wait",
      externalTaskId: "initial-task",
      checkAt: h.clock.now(),
    }));
    const { job } = await submit(a, "remote", null, "deadline-cancel-task");
    await step(w);
    await w.sweep();
    const poll = await w.claim();
    assert.ok(poll);
    // Renewal has not observed cancellation when the local deadline aborts the poll.
    await jobs.cancelOwn(a, job.id);
    behaviors.set("remote", async ({ signal }) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return { kind: "wait", externalTaskId: "replacement-task" };
    });
    poll.deadline_at = new Date(h.clock.now().getTime() + 250);
    await w.execute(poll);
    const ended = await jobs.get(a, job.id);
    assert.equal(ended.state, "cancelled");
    assert.equal(ended.externalTaskId, "replacement-task");
    assert.deepEqual(cancels, ["replacement-task"]);
    assert.equal(ended.remoteEffectsUnknown, true);
  });

  test("expiry recovery cannot infer that a cancelled running poll has stopped", async () => {
    behaviors.set("remote", async () => ({
      kind: "wait",
      externalTaskId: "possibly-live-task",
      checkAt: h.clock.now(),
    }));
    const { job } = await submit(a, "remote", null, "expired-cancelled-poll");
    const w = worker();
    await step(w);
    await w.sweep();
    assert.equal((await w.claim())?.id, job.id);
    assert.equal((await jobs.cancelOwn(a, job.id)).state, "running");
    await db
      .updateTable("jobs")
      .set({ lease_expires_at: new Date(0) })
      .where("id", "=", job.id)
      .execute();
    await worker().sweep();
    const ended = await jobs.get(a, job.id);
    assert.equal(ended.state, "cancelled");
    assert.equal(ended.externalTaskId, "possibly-live-task");
    assert.equal(ended.remoteEffectsUnknown, true);
    assert.deepEqual(cancels, []);
  });

  test("a cancel recorded before a shutdown interrupts the attempt ends the Job cancelled", async () => {
    for (const [name, key] of [
      ["echo", "shut-unsafe"],
      ["safe", "shut-safe"],
    ] as const) {
      let started!: () => void;
      const running = new Promise<void>((r) => {
        started = r;
      });
      behaviors.set(name, async (ctx) => {
        started();
        await new Promise<void>((resolve) =>
          ctx.signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        throw new Error("aborted");
      });
      const { job } = await submit(a, name, 1, key);
      // Lease renewal never runs here, so only the shutdown's own commit can see the cancel.
      const w = worker(1, 600_000);
      w.start();
      await running;
      assert.equal((await jobs.cancelOwn(a, job.id)).state, "running");
      await w.stop(0);
      const ended = await jobs.get(a, job.id);
      assert.equal(ended.state, "cancelled", name);
      assert.equal(ended.remoteEffectsUnknown, true, name);
      assert.equal(ended.error, undefined, name);
      assert.equal(await w.claim(), undefined, name);
    }
  });

  test("V22 a waiting Job releases its slot and resumes once on a verified callback", async () => {
    let issued: { url: string; verifier: string } | undefined;
    behaviors.set("remote", async (ctx) => {
      if (ctx.resume !== undefined)
        return { kind: "succeeded", result: { resumedWith: ctx.resume } };
      issued = await ctx.callback();
      return { kind: "wait", externalTaskId: "task-9" };
    });
    const waiting = await submit(a, "remote", 1, "w1");
    const other = await submit(a, "echo", 2, "w2");
    const w = worker(1);
    w.start();
    try {
      for (let i = 0; i < 100 && (await jobs.get(a, other.job.id)).state !== "succeeded"; i++)
        await new Promise((r) => setTimeout(r, 20));
      // The waiting Job gave up its only slot, so the second Job ran.
      assert.equal((await jobs.get(a, other.job.id)).state, "succeeded");
      const parked = await jobs.get(a, waiting.job.id);
      assert.equal(parked.state, "waiting");
      assert.equal(parked.externalTaskId, "task-9");
      assert.equal(w.active, 0);
      assert.ok(issued);
      assert.equal(issued.url, `https://service.test/v1/jobs/callbacks/${waiting.job.id}`);

      assert.equal(
        await code(jobs.callback(waiting.job.id, "wrong", { ok: true })),
        "job-callback-invalid",
      );
      assert.equal(
        await code(jobs.callback(waiting.job.id, undefined, { ok: true })),
        "job-callback-invalid",
      );
      await jobs.callback(waiting.job.id, issued.verifier, { ok: true });
      // The verifier is single use.
      assert.equal(
        await code(jobs.callback(waiting.job.id, issued.verifier, { ok: true })),
        "job-callback-invalid",
      );
      for (let i = 0; i < 100 && (await jobs.get(a, waiting.job.id)).state !== "succeeded"; i++)
        await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(await jobs.result(a, waiting.job.id), { resumedWith: { ok: true } });
      assert.equal(
        await code(jobs.callback(waiting.job.id, issued.verifier, {})),
        "job-callback-invalid",
      );
      assert.ok(lines.some((l) => l.includes("job callback rejected")));
      assert.ok(!lines.some((l) => l.includes(issued?.verifier as string)));
    } finally {
      await w.stop();
    }
  });

  test("JSON arrays retain validation and caps through submission, progress, callbacks and results", async () => {
    const numbers = Array.from({ length: 256 }, (_, i) => i);
    const rows = Array.from({ length: 20 }, (_, i) => ({ id: i, label: `row-${i} 😀` }));
    const oversized = Array.from({ length: 2000 }, (_, i) => i);
    let verifier = "";
    assert.equal(await code(submit(a, "echo", ["bad\u0000"], "bad-array")), "invalid-request");
    assert.equal(await code(submit(a, "echo", oversized, "large-array")), "input-too-large");
    behaviors.set("remote", async (ctx) => {
      assert.deepEqual(ctx.input, numbers);
      if (ctx.resume !== undefined) return { kind: "succeeded", result: [ctx.input, ctx.resume] };
      assert.equal(await code(ctx.progress([numbers, { ["bad\u0000key"]: 1 }])), "invalid-request");
      await ctx.progress(numbers);
      verifier = (await ctx.callback()).verifier;
      return { kind: "wait", externalTaskId: "array-report" };
    });
    const { job } = await submit(a, "remote", numbers, "array-report");
    const w = worker();
    await step(w);
    assert.deepEqual((await jobs.get(a, job.id)).progress, numbers);
    assert.equal(await code(jobs.callback(job.id, verifier, ["bad\u0000"])), "invalid-request");
    assert.equal(await code(jobs.callback(job.id, verifier, oversized)), "input-too-large");
    await jobs.callback(job.id, verifier, rows);
    await step(w);
    assert.equal((await jobs.get(a, job.id)).state, "succeeded");
    assert.deepEqual(await jobs.result(a, job.id), [numbers, rows]);
  });

  test("a callback that arrives before the wait is recorded still resumes the Job", async () => {
    behaviors.set("remote", async (ctx) => {
      if (ctx.resume !== undefined) return { kind: "succeeded", result: ctx.resume };
      const { verifier } = await ctx.callback();
      await jobs.callback(
        (await db.selectFrom("jobs").select("id").executeTakeFirstOrThrow()).id,
        verifier,
        "early",
      );
      return { kind: "wait", externalTaskId: "t" };
    });
    const { job } = await submit(a, "remote", 1, "early");
    const w = worker();
    await step(w);
    assert.equal((await jobs.get(a, job.id)).state, "queued");
    await step(w);
    assert.equal(await jobs.result(a, job.id), "early");
  });

  test("a callback received during a poll cannot resume a replacement external task", async () => {
    for (const earlyReplacement of [false, true]) {
      const w = worker();
      let firstVerifier = "";
      let replacementVerifier = "";
      const { job } = await submit(a, "remote", null, `replace-callback-${earlyReplacement}`);
      behaviors.set("remote", async (ctx) => {
        if (!ctx.externalTaskId) {
          firstVerifier = (await ctx.callback()).verifier;
          return { kind: "wait", externalTaskId: "task-a", checkAt: h.clock.now() };
        }
        if (ctx.externalTaskId === "task-a") {
          await jobs.callback(job.id, firstVerifier, { task: "a" });
          replacementVerifier = (await ctx.callback()).verifier;
          if (earlyReplacement) await jobs.callback(job.id, replacementVerifier, { task: "b" });
          return { kind: "wait", externalTaskId: "task-b" };
        }
        return { kind: "succeeded", result: ctx.resume };
      });
      await step(w);
      await w.sweep();
      await step(w);
      assert.equal((await jobs.get(a, job.id)).state, earlyReplacement ? "queued" : "waiting");
      if (!earlyReplacement) {
        assert.equal(await w.claim(), undefined);
        await jobs.callback(job.id, replacementVerifier, { task: "b" });
      }
      await step(w);
      assert.deepEqual(await jobs.result(a, job.id), { task: "b" });
    }
  });

  for (const timing of ["during", "after"] as const) {
    test(`replacement tasks discard superseded callbacks ${timing} a poll-only transition`, async () => {
      const w = worker();
      let verifier = "";
      const { job } = await submit(a, "safe", null, `replace-poll-${timing}`);
      behaviors.set("safe", async (ctx) => {
        if (!ctx.externalTaskId) {
          verifier = (await ctx.callback()).verifier;
          return { kind: "wait", externalTaskId: "a", checkAt: h.clock.now() };
        }
        if (ctx.externalTaskId === "a") {
          if (timing === "during") await jobs.callback(job.id, verifier, { task: "a" });
          return { kind: "wait", externalTaskId: "b", checkAt: h.clock.now() };
        }
        return { kind: "succeeded", result: ctx.resume ?? null };
      });
      await step(w);
      await w.sweep();
      await step(w);
      if (timing === "after")
        assert.equal(
          await code(jobs.callback(job.id, verifier, { task: "a" })),
          "job-callback-invalid",
        );
      assert.equal((await jobs.get(a, job.id)).state, "waiting");
      await w.sweep();
      await step(w);
      assert.equal(await jobs.result(a, job.id), null);
    });
  }

  for (const replacementCallback of ["none", "issued", "early"] as const) {
    test(`replacement tasks discard superseded callbacks on shutdown with ${replacementCallback} registration`, async () => {
      const w = worker();
      let verifier = "";
      const { job } = await submit(a, "safe", null, `replace-shutdown-${replacementCallback}`);
      behaviors.set("safe", async (ctx) => {
        verifier = (await ctx.callback()).verifier;
        return { kind: "wait", externalTaskId: "a" };
      });
      await step(w);
      await jobs.callback(job.id, verifier, { task: "a" });
      const started = Promise.withResolvers<unknown>();
      behaviors.set("safe", async (ctx) => {
        try {
          if (replacementCallback !== "none") {
            const next = await ctx.callback();
            if (replacementCallback === "early")
              await jobs.callback(job.id, next.verifier, { task: "b" });
          }
          started.resolve(ctx.resume);
          await new Promise<void>((resolve) =>
            ctx.signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          return { kind: "wait", externalTaskId: "b", checkAt: h.clock.now() };
        } catch (error) {
          started.reject(error);
          throw error;
        }
      });
      w.start();
      try {
        assert.deepEqual(await within(started.promise, 2_000), { task: "a" });
        await within(w.stop(0), 2_000);
      } finally {
        await within(w.stop(0), 2_000);
      }
      behaviors.set("safe", async (ctx) => {
        return {
          kind: "succeeded",
          result: {
            externalTaskId: ctx.externalTaskId,
            resume: ctx.resume ?? null,
          },
        };
      });
      await step(worker());
      assert.deepEqual(await jobs.result(a, job.id), {
        externalTaskId: "b",
        resume: replacementCallback === "early" ? { task: "b" } : null,
      });
    });
  }

  test("shutdown retains the in-use callback when retrying the same task", async () => {
    const w = worker();
    let verifier = "";
    const { job } = await submit(a, "safe", null, "same-task-shutdown-resume");
    behaviors.set("safe", async (ctx) => {
      verifier = (await ctx.callback()).verifier;
      return { kind: "wait", externalTaskId: "same" };
    });
    await step(w);
    await jobs.callback(job.id, verifier, { task: "same" });
    const started = Promise.withResolvers<unknown>();
    behaviors.set("safe", async (ctx) => {
      started.resolve(ctx.resume);
      await new Promise<void>((resolve) =>
        ctx.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return { kind: "wait", externalTaskId: "same" };
    });
    w.start();
    try {
      assert.deepEqual(await within(started.promise, 2_000), { task: "same" });
      await within(w.stop(0), 2_000);
    } finally {
      await within(w.stop(0), 2_000);
    }
    behaviors.set("safe", async (ctx) => ({ kind: "succeeded", result: ctx.resume }));
    await step(worker());
    assert.deepEqual(await jobs.result(a, job.id), { task: "same" });
  });

  for (const ending of ["wait", "failed"] as const) {
    test(`same-task callback registration retains accepted input across ${ending}`, async () => {
      const w = worker();
      let verifier = "";
      const { job } = await submit(a, "flaky", null, `same-task-register-${ending}`);
      behaviors.set("flaky", async (ctx) => {
        verifier = (await ctx.callback()).verifier;
        return { kind: "wait", externalTaskId: "a", checkAt: h.clock.now() };
      });
      await step(w);
      await w.sweep();
      behaviors.set("flaky", async (ctx) => {
        await jobs.callback(job.id, verifier, { task: "a" });
        await ctx.callback();
        return ending === "wait"
          ? { kind: "wait", externalTaskId: "a" }
          : { kind: "failed", code: "busy", message: "Try again" };
      });
      await step(w);
      assert.equal((await jobs.get(a, job.id)).state, "queued");
      behaviors.set("flaky", async (ctx) => ({ kind: "succeeded", result: ctx.resume ?? null }));
      await step(w);
      assert.deepEqual(await jobs.result(a, job.id), { task: "a" });
    });
  }

  test("a new answer to a same-task registration supersedes the accepted prior answer", async () => {
    const w = worker();
    let verifier = "";
    const { job } = await submit(a, "safe", null, "same-task-new-answer");
    behaviors.set("safe", async (ctx) => {
      verifier = (await ctx.callback()).verifier;
      return { kind: "wait", externalTaskId: "a", checkAt: h.clock.now() };
    });
    await step(w);
    await w.sweep();
    behaviors.set("safe", async (ctx) => {
      await jobs.callback(job.id, verifier, { answer: "old" });
      const next = await ctx.callback();
      await jobs.callback(job.id, next.verifier, { answer: "new" });
      return { kind: "wait", externalTaskId: "a" };
    });
    await step(w);
    behaviors.set("safe", async (ctx) => ({ kind: "succeeded", result: ctx.resume }));
    await step(w);
    assert.deepEqual(await jobs.result(a, job.id), { answer: "new" });
  });

  test("an expired resumed attempt is interrupted without replaying its callback", async () => {
    let seen: unknown[] = [];
    behaviors.set("safe", async (ctx) => {
      if (ctx.resume !== undefined) {
        seen.push(ctx.resume);
        return { kind: "succeeded", result: { got: ctx.resume } };
      }
      await ctx.callback();
      return { kind: "wait", externalTaskId: "t" };
    });
    const { job } = await submit(a, "safe", 1, "resume-crash");
    const w = worker();
    await step(w);
    assert.equal((await jobs.get(a, job.id)).state, "waiting");
    // Issue a verifier the test can use, as the handler's external task would.
    const verifier = "v-crash";
    await db
      .updateTable("jobs")
      .set({ callback_verifier_hash: hashToken(verifier) })
      .where("id", "=", job.id)
      .execute();
    await jobs.callback(job.id, verifier, null);

    // The worker claims the resumed attempt and dies before it commits anything.
    const crashed = worker();
    assert.ok(await crashed.claim());
    await db
      .updateTable("jobs")
      .set({ lease_expires_at: sql<Date>`clock_timestamp() - interval '1 second'` })
      .where("state", "=", "running")
      .execute();
    await w.sweep();
    assert.equal((await jobs.get(a, job.id)).state, "interrupted");
    assert.equal(await step(w), undefined);
    assert.deepEqual(seen, []);
  });

  test("a stale claim cannot write over a newer claim of the same Job by the same worker", async () => {
    let runs = 0;
    behaviors.set("safe", async () => {
      runs++;
      return { kind: "succeeded", result: runs };
    });
    const { job } = await submit(a, "safe", 1, "fence");
    const w = worker();
    const first = await w.claim();
    assert.ok(first);
    await db
      .updateTable("jobs")
      .set({ lease_expires_at: sql<Date>`clock_timestamp() - interval '1 second'` })
      .where("state", "=", "running")
      .execute();
    await w.sweep();
    assert.equal(await w.claim(), undefined);
    // Dispatch itself is fenced before invoking a handler with expired authority.
    await w.execute(first);
    assert.equal((await jobs.get(a, job.id)).state, "interrupted");
    assert.equal(runs, 0);
  });

  test("a cancel that arrives while a running Job asks to wait ends it and stops the external task", async () => {
    behaviors.set("remote", async () => {
      await jobs.cancelOwn(
        a,
        (await db.selectFrom("jobs").select("id").executeTakeFirstOrThrow()).id,
      );
      return { kind: "wait", externalTaskId: "racing-task" };
    });
    const { job } = await submit(a, "remote", 1, "race");
    const w = worker();
    await step(w);
    const ended = await jobs.get(a, job.id);
    assert.equal(ended.state, "cancelled");
    assert.deepEqual(cancels, ["racing-task"]);
    assert.equal(ended.remoteEffectsUnknown, false);

    // A waiting Job left with a cancel request is ended by the sweep, never claimed.
    behaviors.set("remote", async () => ({ kind: "wait", externalTaskId: "left" }));
    const left = await submit(a, "remote", 2, "race-2");
    await step(w);
    await db
      .updateTable("jobs")
      .set({ cancel_requested: true, run_after: new Date(0) })
      .where("id", "=", left.job.id)
      .execute();
    await w.sweep();
    assert.equal((await jobs.get(a, left.job.id)).state, "cancelled");
    assert.deepEqual(cancels, ["racing-task", "left"]);
    assert.equal(await step(w), undefined);
  });

  test("waiting Jobs check back at their own time, and cancel asks the handler to stop the task", async () => {
    let checks = 0;
    behaviors.set("remote", async (context) => {
      assert.equal(context.externalTaskId, checks === 0 ? undefined : "t1");
      checks++;
      return {
        kind: "wait",
        externalTaskId: `t${checks}`,
        checkAt: new Date(h.clock.now().getTime() + 60_000),
      };
    });
    const { job } = await submit(a, "remote", 1, "poll");
    const w = worker();
    await step(w);
    assert.equal(await step(w), undefined);
    h.clock.offsetMs += 61_000;
    const replacement = worker();
    await replacement.sweep();
    assert.equal(await step(replacement), job.id);
    assert.equal(checks, 2);
    const cancelled = await jobs.cancelOwn(a, job.id);
    assert.equal(cancelled.state, "cancelled");
    assert.deepEqual(cancels, ["t2"]);
    assert.equal((await jobs.get(a, job.id)).remoteEffectsUnknown, false);
  });

  test("cancelling a Job queued to check its external task stops that task", async () => {
    behaviors.set("remote", async () => ({
      kind: "wait",
      externalTaskId: "checked",
      checkAt: new Date(h.clock.now().getTime() + 60_000),
    }));
    const { job } = await submit(a, "remote", 1, "queued-check");
    const w = worker();
    await step(w);
    h.clock.offsetMs += 61_000;
    await w.sweep();
    assert.equal((await jobs.get(a, job.id)).state, "queued");
    const cancelled = await jobs.cancelOwn(a, job.id);
    assert.equal(cancelled.state, "cancelled");
    assert.deepEqual(cancels, ["checked"]);
    assert.equal(cancelled.remoteEffectsUnknown, false);
  });

  test("cancelling a queued Job ends it, and a running Job ends cancelled when its handler returns", async () => {
    const queued = await submit(a, "echo", 1, "c1");
    assert.equal((await jobs.cancelOwn(a, queued.job.id)).state, "cancelled");
    assert.equal(await code(jobs.cancelOwn(b, queued.job.id)), "job-not-found");

    let started!: () => void;
    const running = new Promise<void>((r) => {
      started = r;
    });
    behaviors.set("echo", async (ctx) => {
      started();
      await new Promise<void>((resolve) =>
        ctx.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return { kind: "cancelled", remoteEffectsUnknown: false };
    });
    const { job } = await submit(a, "echo", 2, "c2");
    const w = worker();
    w.start();
    try {
      await running;
      assert.equal((await jobs.cancelOwn(a, job.id)).state, "running");
      for (let i = 0; i < 100 && (await jobs.get(a, job.id)).state === "running"; i++)
        await new Promise((r) => setTimeout(r, 20));
      const ended = await jobs.get(a, job.id);
      assert.equal(ended.state, "cancelled");
      assert.equal(ended.remoteEffectsUnknown, false);
    } finally {
      await w.stop();
    }
  });

  test("expired result reads reject without loading retained payloads before cleanup", async () => {
    let payloadBytes = 0;
    const observedDb = db.withPlugin({
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        for (const row of result.rows) {
          if (Object.hasOwn(row, "result"))
            payloadBytes += Buffer.byteLength(JSON.stringify(row.result));
        }
        return result;
      },
    });
    jobs = new JobService({
      db: observedDb,
      connections: c.connections,
      limits: { ...LIMITS, resultBytes: 1024 * 1024 },
      publicOrigin: "https://service.test",
      clock: h.clock,
      log: new Log(() => {}),
    });
    const report = Array.from({ length: 2000 }, (_, id) => ({ id, value: "x".repeat(40) }));
    behaviors.set("echo", async () => ({ kind: "succeeded", result: report }));
    const { job } = await submit(a, "echo", null, "expired-payload");
    const w = worker();
    await step(w);
    assert.deepEqual(await jobs.result(a, job.id), report);
    assert.ok(payloadBytes > 100_000);
    payloadBytes = 0;
    assert.equal(await code(jobs.result(b, job.id)), "job-not-found");
    assert.equal(payloadBytes, 0);

    h.clock.offsetMs += LIMITS.resultRetentionSeconds * 1000 + 1000;
    for (let i = 0; i < 4; i++) assert.equal(await code(jobs.result(a, job.id)), "result-expired");
    assert.equal(payloadBytes, 0, "expired payloads must not reach the database client");
    assert.equal((await jobs.get(a, job.id)).result?.available, false);
    const retained = await db
      .selectFrom("job_results")
      .select("job_id")
      .where("job_id", "=", job.id)
      .execute();
    assert.equal(retained.length, 1, "the result has not yet been removed by cleanup");
    assert.equal((await w.cleanup()).results, 1);
    assert.equal(await code(jobs.result(a, job.id)), "result-expired");
    assert.equal(payloadBytes, 0);
  });

  test("V23 caps and retention windows are enforced", async () => {
    assert.equal(await code(submit(a, "small", "x".repeat(80), "cap-1")), "input-too-large");
    assert.equal(await code(submit(a, "echo", "x".repeat(5000), "cap-2")), "input-too-large");
    behaviors.set("small", async () => ({ kind: "succeeded", result: "y".repeat(100) }));
    const big = await submit(a, "small", "ok", "cap-3");
    const w = worker();
    await step(w);
    const tooLarge = await jobs.get(a, big.job.id);
    assert.equal(tooLarge.state, "failed");
    assert.equal(tooLarge.error?.code, "result-too-large");

    // The runtime cap runs from first start and includes waits.
    behaviors.set("small", async (ctx) =>
      ctx.resume === undefined
        ? { kind: "wait", externalTaskId: "slow" }
        : { kind: "succeeded", result: 1 },
    );
    const slow = await submit(a, "small", "ok", "cap-4");
    await step(w);
    h.clock.offsetMs += 61_000;
    await w.sweep();
    const exceeded = await jobs.get(a, slow.job.id);
    assert.equal(exceeded.state, "failed");
    assert.equal(exceeded.error?.code, "runtime-exceeded");

    // A running handler is aborted at its deadline.
    behaviors.set("small", async (ctx) => {
      await new Promise<void>((resolve) =>
        ctx.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return { kind: "succeeded", result: "late" };
    });
    const hung = await submit(a, "small", "ok", "cap-5");
    const claimed = await w.claim();
    assert.ok(claimed);
    claimed.deadline_at = new Date(h.clock.now().getTime() + 50);
    await w.execute(claimed);
    assert.equal((await jobs.get(a, hung.job.id)).error?.code, "runtime-exceeded");

    // Results expire after their window; the record stays and still answers its submission key.
    const kept = await submit(a, "echo", "keep", "ret-1");
    await step(w);
    assert.equal(await jobs.result(a, kept.job.id), "keep");
    h.clock.offsetMs += 7 * 86400_000 + 1000;
    assert.equal(await code(jobs.result(a, kept.job.id)), "result-expired");
    assert.equal((await jobs.get(a, kept.job.id)).result?.available, false);
    const cleaned = await w.cleanup();
    assert.ok(cleaned.results >= 1);
    assert.equal(cleaned.records, 0);
    const repeat = await submit(a, "echo", "keep", "ret-1");
    assert.equal(repeat.job.id, kept.job.id);
    assert.equal(repeat.created, false);
    assert.equal(await code(jobs.result(a, kept.job.id)), "result-expired");

    h.clock.offsetMs += 23 * 86400_000;
    const purged = await w.cleanup();
    assert.ok(purged.records >= 1);
    assert.equal(await code(jobs.get(a, kept.job.id)), "job-not-found");
  });

  test("operators list and cancel every Job", async () => {
    await c.connections.setPersonalCredential(b, "work", { kind: "token", value: "bob-key" });
    await submit(a, "echo", 1, "o1");
    const bobs = await submit(b, "echo", 1, "o2");
    assert.equal((await jobs.list({})).length, 2);
    const op = { ...a, kind: "operator" as const };
    assert.equal((await jobs.cancelAny(op, bobs.job.id)).state, "cancelled");
    const audit = await db
      .selectFrom("audit")
      .select(["action", "target"])
      .where("action", "=", "job.cancel")
      .execute();
    assert.deepEqual(audit, [{ action: "job.cancel", target: bobs.job.id }]);
  });
});
