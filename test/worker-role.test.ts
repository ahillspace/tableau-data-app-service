import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import type { JobWorker } from "../src/jobs/worker.ts";
import type { Db } from "../src/persistence/database.ts";
import { Log } from "../src/platform/log.ts";
import type { Maintenance } from "../src/worker/maintenance.ts";
import { WorkerRole } from "../src/worker/role.ts";

test("a failed health bind leaves job dispatch and maintenance stopped", async () => {
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  let started = false;
  let maintained = false;
  const role = new WorkerRole({
    db: {} as Db,
    worker: {
      start: () => {
        started = true;
      },
      stop: async () => {},
    } as unknown as JobWorker,
    maintenance: {
      run: async () => {
        maintained = true;
      },
    } as unknown as Maintenance,
    log: new Log(() => {}),
  });
  try {
    await assert.rejects(role.start((listener.address() as { port: number }).port, "127.0.0.1"), {
      code: "EADDRINUSE",
    });
    assert.equal(started, false);
    assert.equal(maintained, false);
  } finally {
    await role.stop();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
});
