/**
 * Starts a private Postgres (with TLS and a throwaway CA) and Redis from the developer's local
 * installations, for the whole test run. Each test file creates its own database from this server.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  binary,
  freePort,
  type LocalPostgres,
  makeCertificates,
  startPostgres,
  stopPostgres,
  stopProcess,
  waitFor,
} from "./postgres.ts";

let postgres: LocalPostgres | undefined;
let redis: ChildProcess | undefined;
let root = "";

export async function globalSetup(): Promise<void> {
  try {
    root = mkdtempSync(join(tmpdir(), "tdas-test-"));
    makeCertificates(root, "localhost", "DNS:localhost,IP:127.0.0.1");
    postgres = await startPostgres(root, root);
    process.env.TDAS_TEST_PG = `postgresql://tdas@localhost:${postgres.port}/postgres`;
    process.env.TDAS_TEST_PG_CA = join(root, "ca.crt");
    process.env.TDAS_TEST_ROOT = root;

    const redisPort = await freePort();
    const redisServer = binary("redis-server");
    const redisCli = binary("redis-cli");
    redis = spawn(
      redisServer,
      ["--port", String(redisPort), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"],
      {
        stdio: "ignore",
      },
    );
    await waitFor(
      redis,
      () => {
        try {
          execFileSync(redisCli, ["-p", String(redisPort), "ping"], { stdio: "ignore" });
          return true;
        } catch {
          return false;
        }
      },
      "Redis",
    );
    process.env.TDAS_TEST_REDIS = `redis://127.0.0.1:${redisPort}`;
    process.env.TDAS_TEST_REDIS_BIN = redisServer;
  } catch (error) {
    try {
      await globalTeardown();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Test setup and cleanup failed", {
        cause: error,
      });
    }
    throw error;
  }
}

export async function globalTeardown(): Promise<void> {
  const stopped = await Promise.allSettled([stopPostgres(postgres), stopProcess(redis)]);
  const errors = stopped.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (errors.length) throw new AggregateError(errors, "Test dependency shutdown failed");
  postgres = undefined;
  redis = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
  for (const key of [
    "TDAS_TEST_PG",
    "TDAS_TEST_PG_CA",
    "TDAS_TEST_ROOT",
    "TDAS_TEST_REDIS",
    "TDAS_TEST_REDIS_BIN",
  ])
    delete process.env[key];
}
