import { checkServerIdentity } from "node:tls";
import { Kysely, type Kysely as KyselyType, PostgresDialect, sql, type Transaction } from "kysely";
import { type Migration, Migrator } from "kysely/migration";
import pg from "pg";
import { ServiceError } from "../platform/errors.ts";
import { isSchemaName } from "../platform/settings.ts";
import type { Sealer } from "../sealing/sealer.ts";
import { migrations } from "./migrations/index.ts";
import type { Database } from "./schema.ts";

export type Db = KyselyType<Database>;
export type Tx = Transaction<Database>;
export type Queryable = Db | Tx;

// bigint columns (revision, counts) stay strings unless converted; timestamps stay Date.
pg.types.setTypeParser(20, (value) => value);

/** Shared PostgreSQL limits, reapplied around authored migration statements. */
export const STATEMENT_TIMEOUT_MS = 30_000;
export const LOCK_TIMEOUT_MS = 10_000;

/**
 * How a connection verifies the server: `ca` replaces the public roots with a pinned CA or
 * self-signed server certificate, and `serverName` is the host name that certificate must be
 * issued to when it differs from the host in the URL. Neither turns verification off.
 */
export type DatabaseTls = { ca?: string | undefined; serverName?: string | undefined };

export type DatabaseOptions = {
  url: string;
  tls?: DatabaseTls | undefined;
  /**
   * The one schema every connection resolves unqualified names in, set as its search path.
   * Unset, the server's default search path applies. The `migrate` role creates it.
   */
  schema?: string | undefined;
  applicationName: string;
  poolSize?: number;
};

/** Node TLS options that verify the chain and the certificate's name, always. */
export function verifiedTls(tls: DatabaseTls = {}) {
  const { ca, serverName } = tls;
  return {
    rejectUnauthorized: true as const,
    ...(ca ? { ca } : {}),
    // The driver always sends the URL host as SNI and checks the certificate against it;
    // a configured server name replaces only the name the certificate is checked against.
    ...(serverName
      ? {
          checkServerIdentity: (
            _host: string,
            certificate: Parameters<typeof checkServerIdentity>[1],
          ) => checkServerIdentity(serverName, certificate),
        }
      : {}),
  };
}

/**
 * Opens a pool that always uses TLS and always verifies the server certificate.
 * Any `ssl*` parameters in the URL are removed so that verification cannot be turned off there.
 */
export function openDatabase(options: DatabaseOptions): { db: Db; pool: pg.Pool } {
  // Settings validate DATABASE_SCHEMA; this keeps any other caller from widening the startup options.
  if (options.schema !== undefined && !isSchemaName(options.schema))
    throw new TypeError("schema must be an unquoted lowercase PostgreSQL identifier");
  const url = new URL(options.url);
  for (const name of [...url.searchParams.keys()])
    if (name.startsWith("ssl") || name === "uselibpqcompat") url.searchParams.delete(name);
  // The driver gives URL options precedence over pool options. Keep other URL settings,
  // then apply the configured schema last so every connection uses the same search path.
  if (options.schema)
    url.searchParams.set(
      "options",
      `${url.searchParams.getAll("options").at(-1) ?? ""} -c search_path=${options.schema}`.trim(),
    );
  const pool = new pg.Pool({
    connectionString: url.href,
    ssl: verifiedTls(options.tls),
    max: options.poolSize ?? 10,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    application_name: options.applicationName,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    lock_timeout: LOCK_TIMEOUT_MS,
    idle_in_transaction_session_timeout: 60_000,
  });
  pool.on("connect", (client) => {
    client.on("error", () => {
      // Checked-out clients can fail between queries, including during provider requests.
      // pg rejects their queries and discards them on release; retain an error listener
      // while the pool's idle-client listener is detached so the process can keep serving.
    });
  });
  pool.on("error", () => {
    // pg has already removed the failed idle client from the pool.
  });
  return { db: new Kysely<Database>({ dialect: new PostgresDialect({ pool }) }), pool };
}

const MIGRATION_TABLE = "schema_migrations";

/**
 * The migrator for the service's tables. With a schema it also keeps its history there, so
 * installations in other schemas of the same database are never mistaken for this one, and it
 * creates that schema before the first migration.
 */
export async function migrator(db: Db, schema?: string, sealer?: Sealer): Promise<Migrator> {
  let migrationSchema = schema;
  if (migrationSchema === undefined) {
    // Keep visible history even when it is later in a multi-schema search path.
    // With no history, PostgreSQL selects the schema where new tables belong.
    const result = await sql<{ schema: string | null }>`
      select coalesce(
        (select n.nspname from pg_catalog.pg_class c
         join pg_catalog.pg_namespace n on n.oid = c.relnamespace
         where c.oid = pg_catalog.to_regclass(${MIGRATION_TABLE})),
        pg_catalog.current_schema()
      ) as schema
    `.execute(db);
    migrationSchema = result.rows[0]?.schema ?? undefined;
  }
  if (migrationSchema === undefined)
    throw new Error("The database search path does not select an existing schema");
  return new Migrator({
    db,
    provider: {
      getMigrations: async () =>
        Object.fromEntries(
          Object.entries(migrations).map(([name, migration]) => [
            name,
            {
              ...migration,
              async up(db) {
                // Kysely runs these statements in its migration transaction. Keep raw SQL
                // beside the history without changing search paths on pooled connections.
                await sql`select pg_catalog.set_config(
                  'search_path', pg_catalog.quote_ident(${migrationSchema}), true
                )`.execute(db);
                await migration.up(db, sealer);
              },
            } satisfies Migration,
          ]),
        ),
    },
    migrationTableName: MIGRATION_TABLE,
    migrationLockTableName: "schema_migrations_lock",
    migrationTableSchema: migrationSchema,
  });
}

/** Applies pending migrations; `schema` must match the one the connections were opened with. */
export async function migrate(
  db: Db,
  options: { schema?: string | undefined; sealer?: Sealer | undefined } = {},
): Promise<string[]> {
  try {
    const runner = await migrator(db, options.schema, options.sealer);
    const result = await runner.migrateToLatest();
    if (result.error) throw result.error;
    return (result.results ?? []).filter((r) => r.status === "Success").map((r) => r.migrationName);
  } catch (cause) {
    throw new ServiceError(500, "migration-failed", "Database migration failed", { cause });
  }
}

/** Refuses to run against a schema that is behind or was created by another design. */
export async function assertSchemaCurrent(db: Db): Promise<void> {
  let recorded: Set<string>;
  try {
    // Read the same history columns the migrator needs before admitting either service role.
    const history = await sql<{
      name: string;
      timestamp: string;
    }>`select name, timestamp from ${sql.table(MIGRATION_TABLE)}`.execute(db);
    recorded = new Set(history.rows.map(({ name }) => name));
  } catch (cause) {
    // PostgreSQL reports undefined_table before the first migration creates its history.
    if (cause instanceof Error && "code" in cause && cause.code === "42P01") recorded = new Set();
    else
      throw new ServiceError(
        500,
        "schema-unknown",
        "The database schema is not this service's schema",
        { cause },
      );
  }
  const known = new Set(Object.keys(migrations));
  if ([...recorded].some((name) => !known.has(name)))
    throw new ServiceError(
      500,
      "schema-ahead",
      "The database includes migrations unknown to this binary; use the matching release",
    );
  if (recorded.size < known.size)
    throw new ServiceError(
      500,
      "schema-behind",
      "The database schema is behind; run the migrate role first",
    );
}

export async function schemaIsCurrent(db: Db): Promise<boolean> {
  try {
    await assertSchemaCurrent(db);
    return true;
  } catch {
    return false;
  }
}

export async function databaseTime(db: Queryable): Promise<Date> {
  const row = await sql<{ now: Date }>`select clock_timestamp() as now`.execute(db);
  return row.rows[0]?.now ?? new Date();
}

export function transaction<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction().execute(fn);
}

/** Whether a Postgres error is a unique-constraint violation. */
export function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string })?.code === "23505";
}
