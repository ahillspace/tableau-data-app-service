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
  waitFor,
} from "./postgres.ts";

let postgres: LocalPostgres | undefined;
let redis: ChildProcess | undefined;
let root = "";

export async function globalSetup(): Promise<void> {
  root = mkdtempSync(join(tmpdir(), "tdas-test-"));
  makeCertificates(root, "localhost", "DNS:localhost,IP:127.0.0.1");
  postgres = await startPostgres(root, root);
  process.env.TDAS_TEST_PG = `postgresql://tdas@localhost:${postgres.port}/postgres`;
  process.env.TDAS_TEST_PG_CA = join(root, "ca.crt");
  process.env.TDAS_TEST_ROOT = root;

  const redisPort = await freePort();
  redis = spawn(
    binary("redis-server"),
    ["--port", String(redisPort), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no"],
    {
      stdio: "ignore",
    },
  );
  await waitFor(() => {
    try {
      execFileSync(binary("redis-cli"), ["-p", String(redisPort), "ping"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }, "Redis");
  process.env.TDAS_TEST_REDIS = `redis://127.0.0.1:${redisPort}`;
  process.env.TDAS_TEST_REDIS_BIN = binary("redis-server");
}

export async function globalTeardown(): Promise<void> {
  postgres?.process.kill("SIGINT");
  redis?.kill("SIGINT");
  await new Promise((r) => setTimeout(r, 300));
  if (root) rmSync(root, { recursive: true, force: true });
}
