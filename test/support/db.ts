import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";
import pg from "pg";
import { type Db, migrate, migrator, openDatabase } from "../../src/persistence/database.ts";
import type { SealingKeys } from "../../src/platform/settings.ts";

export const caCert = (): string => readFileSync(process.env.TDAS_TEST_PG_CA as string, "utf8");

async function adminStatement(statement: string): Promise<void> {
  const admin = new pg.Client({
    connectionString: process.env.TDAS_TEST_PG,
    ssl: { ca: caCert() },
  });
  try {
    await admin.connect();
    await admin.query(statement);
  } catch (error) {
    // Keep the setup error if closing its failed connection also fails.
    await admin.end().catch(() => {});
    throw error;
  }
  await admin.end();
}

/** URL-only fixtures live until the private server stops, including across pool and role restarts. */
export async function freshDatabaseUrl(): Promise<string> {
  const name = `t_${randomBytes(6).toString("hex")}`;
  await adminStatement(`create database ${name}`);
  const url = new URL(process.env.TDAS_TEST_PG as string);
  url.pathname = `/${name}`;
  return url.href;
}

export async function freshDatabase(): Promise<{
  db: Db;
  url: string;
  close: () => Promise<void>;
}> {
  const url = await freshDatabaseUrl();
  const { db } = openDatabase({ url, tls: { ca: caCert() }, applicationName: "tdas-test" });
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      await db.destroy();
      const name = new URL(url).pathname.slice(1);
      await adminStatement(`drop database ${pg.escapeIdentifier(name)}`);
    })();
    return closing;
  };
  try {
    await migrate(db);
  } catch (error) {
    // A failed fixture has no caller to dispose it; retain the migration error if cleanup fails.
    await close().catch(() => {});
    throw error;
  }
  return { db, url, close };
}

/** Seed an owner on the historical schema without signing in through a newer binary. */
export async function legacyOwner(t: TestContext, version: string) {
  const { db } = openDatabase({
    url: await freshDatabaseUrl(),
    tls: { ca: caCert() },
    applicationName: "migration-test",
  });
  t.after(() => db.destroy());
  const previous = await (await migrator(db)).migrateTo(version);
  if (previous.error) throw previous.error;
  await db
    .insertInto("deployments")
    .values({ id: "cloud", kind: "tableau-cloud", pod_origin: "https://tableau.example" })
    .execute();
  const owner = await db
    .insertInto("identities")
    .values({
      deployment_id: "cloud",
      site_id: "site-a",
      site_content_url: "alpha",
      user_id: "migration-user",
      user_name: "migration@example.com",
      last_verified_at: new Date(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { db, ownerId: owner.id };
}

export function testKeys(...ids: string[]): SealingKeys {
  const keys = new Map<string, Buffer>();
  for (const id of ids.length ? ids : ["k1"]) keys.set(id, randomBytes(32));
  return { current: ids.at(-1) ?? "k1", keys };
}

export function sealingKeysEnv(keys: SealingKeys): string {
  return JSON.stringify({
    current: keys.current,
    keys: Object.fromEntries([...keys.keys].map(([id, key]) => [id, key.toString("base64")])),
  });
}
