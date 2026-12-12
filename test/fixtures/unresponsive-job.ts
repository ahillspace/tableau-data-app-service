/** A bounded child-only lifecycle fixture; its parent expects a nonzero fail-stop exit. */
import { sql } from "kysely";
import { listSites } from "../../src/identity/directory.ts";
import { JobService } from "../../src/jobs/service.ts";
import { JobWorker } from "../../src/jobs/worker.ts";
import { Log } from "../../src/platform/log.ts";
import { connectionsHarness } from "../support/connections.ts";
import { freshDatabase, testKeys } from "../support/db.ts";
import { appSignIn, identityHarness, tableauSignIn } from "../support/identity.ts";
import { TableauStandIn } from "../support/tableau.ts";

const renewalFailure = process.env.TDAS_JOB_FIXTURE_MODE === "renewal-failure";
const handlerStarted = Promise.withResolvers<void>();
const siblingStarted = Promise.withResolvers<void>();

const tableau = await new TableauStandIn().start();
const { db } = await freshDatabase();
const h = await identityHarness(db, tableau);
const log = new Log((line) => process.stdout.write(`${line}\n`));
const c = connectionsHarness(db, {
  keys: testKeys(),
  outbound: h.outbound,
  clock: h.clock,
  jobHandlers: [
    {
      name: "unresponsive",
      retrySafe: false,
      appliesTo: () => true,
      // The parent bounds renewal failure at ten seconds; only deadline mode uses this short cap.
      limits: { runtimeSeconds: renewalFailure ? 60 : 1 },
      run: async (context) => {
        process.stdout.write("handler-started\n");
        context.signal.addEventListener("abort", () => process.stdout.write("handler-aborted\n"));
        handlerStarted.resolve();
        return await new Promise(() => {});
      },
    },
    {
      name: "sibling",
      retrySafe: false,
      appliesTo: () => true,
      run: async () => {
        process.stdout.write("sibling-started\n");
        siblingStarted.resolve();
        return await new Promise(() => {});
      },
    },
  ],
});
const site = (await listSites(db))[0];
if (!site) throw new Error("No fixture site");
await c.definitions.create("fixture", {
  id: "work",
  displayName: "Work",
  authentication: { method: "static" },
  ownership: "personal",
  apiHosts: ["https://work.example"],
  audience: [site.id],
});
const signed = await tableauSignIn(h, tableau, {
  siteId: "site-a",
  siteContentUrl: "alpha",
  userId: "fixture-user",
  userName: "fixture@example.com",
});
const { principal } = await appSignIn(h, signed.cookie);
await c.connections.setPersonalCredential(principal, "work", {
  kind: "token",
  value: "fixture-key",
});
const jobs = new JobService({
  db,
  connections: c.connections,
  limits: {
    inputBytes: 4096,
    resultBytes: 4096,
    runtimeSeconds: 60,
    resultRetentionSeconds: 120,
    recordRetentionSeconds: 180,
  },
  publicOrigin: "https://service.test",
  clock: h.clock,
  log,
});
for (const handler of ["unresponsive", "sibling"])
  await jobs.submit(principal, {
    handler,
    definitionId: "work",
    input: null,
    submissionKey: handler,
  });
const worker = new JobWorker({
  db,
  connections: c.connections,
  jobs,
  clock: h.clock,
  log,
  concurrency: 2,
  abortGraceMs: 100,
  pollMs: 10,
  renewMs: 50,
});
worker.start();
if (renewalFailure) {
  // Renewals run during admission and checkout. Fail only the live target, with its sibling alive.
  await Promise.all([handlerStarted.promise, siblingStarted.promise]);
  await sql`create function reject_lease_renewal() returns trigger language plpgsql as $$ begin raise exception 'lease renewal unavailable'; end $$`.execute(
    db,
  );
  await sql`create trigger reject_lease_renewal before update on jobs for each row when (old.handler = 'unresponsive' and old.state = 'running' and new.state = 'running' and old.lease_expires_at is distinct from new.lease_expires_at) execute function reject_lease_renewal()`.execute(
    db,
  );
}
