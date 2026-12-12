import pg from "pg";
import type {
  PgClient,
  PgClientQuery,
  PgClientResult,
  WithPgClient,
} from "postgraphile/@dataplan/pg";
import { parse as parseArray } from "postgres-array";
import { type DatabaseTls, openDatabase } from "../persistence/database.ts";
import { ServiceError } from "../platform/errors.ts";
import { statementFailure } from "./sql.ts";

export const identifier = pg.escapeIdentifier;
export const literal = pg.escapeLiteral;

export function storagePool(url: string, tls: DatabaseTls, size: number): pg.Pool {
  return openDatabase({ url, tls, applicationName: "tdas-storage", poolSize: size }).pool;
}

/** Reassert runner-owned settings immediately before each authored statement. */
export async function restoreRunnerSettings(
  client: pg.PoolClient,
  statementTimeoutMs: number,
  lockTimeoutMs: number,
): Promise<void> {
  if (
    !Number.isSafeInteger(statementTimeoutMs) ||
    statementTimeoutMs < 0 ||
    !Number.isSafeInteger(lockTimeoutMs) ||
    lockTimeoutMs < 0
  )
    throw new Error("Invalid PostgreSQL runner timeout");
  await client.query("set local standard_conforming_strings = on");
  await client.query(`set local statement_timeout = '${statementTimeoutMs}ms'`);
  await client.query(`set local lock_timeout = '${lockTimeoutMs}ms'`);
}

/** Use PostgreSQL's single-statement protocol for SQL submitted by an author. */
export function oneStatement(client: pg.PoolClient, text: string, values: unknown[] = []) {
  const config: pg.QueryConfig<unknown[]> & { queryMode: "extended" } = {
    text,
    values,
    queryMode: "extended",
  };
  return client.query(config);
}

/** Bound the exploration response while draining rows without retaining the full result. */
export function exploreStatement(client: pg.PoolClient, text: string, values: unknown[] = []) {
  const maxBytes = 8 * 1024 * 1024;
  return new Promise<{
    fields: pg.FieldDef[];
    rows: Record<string, unknown>[];
    truncated: boolean;
  }>((resolve, reject) => {
    const rows: Record<string, unknown>[] = [];
    let bytes = 2;
    let truncated = false;
    const config: pg.QueryConfig & { queryMode: "extended" } = {
      text,
      values,
      queryMode: "extended",
      types: {
        getTypeParser: (oid, format) => {
          // Keep exact decimal and temporal values, plus explicit nonfinite float values.
          if (format !== "binary" && [1231, 1182, 1115, 1185].includes(oid))
            return (value: string) => parseArray(value);
          if (format !== "binary" && [1021, 1022].includes(oid))
            return (value: string) =>
              parseArray(value, (element) =>
                ["NaN", "Infinity", "-Infinity"].includes(element) ? element : Number(element),
              );
          if (format !== "binary" && [1082, 1114, 1184].includes(oid))
            return (value: string) => value;
          if (format !== "binary" && [700, 701].includes(oid))
            return (value: string) =>
              ["NaN", "Infinity", "-Infinity"].includes(value) ? value : Number(value);
          return pg.types.getTypeParser(oid, format);
        },
      },
    };
    const query = new pg.Query(config);
    query.on("row", (row: Record<string, unknown>) => {
      if (truncated) return;
      const size = Buffer.byteLength(JSON.stringify(row)) + (rows.length ? 1 : 0);
      if (bytes + size > maxBytes) {
        truncated = true;
        return;
      }
      bytes += size;
      rows.push(row);
    });
    query.on("error", reject);
    query.on("end", (result: pg.QueryResult) =>
      resolve({ fields: result.fields, rows, truncated }),
    );
    client.query(query);
  });
}

/** Begin on the actual restricted login. Even a failing cleanup cannot return a dirty connection. */
export async function onScopedConnection<T>(
  pool: pg.Pool,
  schema: string,
  readOnly: boolean,
  actor: string | undefined,
  work: (client: pg.PoolClient) => Promise<T>,
  validRevision?: (client: pg.PoolClient) => Promise<boolean>,
  migrating = false,
): Promise<T> {
  const client = await pool.connect();
  let connectionError: Error | undefined;
  const failed = (error: Error) => {
    connectionError ??= error;
  };
  // Checked-out clients emit connection errors separately from query rejections.
  client.on("error", failed);
  let clean = false;
  try {
    await client.query(readOnly ? "begin read only" : "begin");
    try {
      const {
        rows: [admission],
      } = await client.query<{ active: boolean }>(
        "select storage_control.enter_workspace() as active",
      );
      if (!admission?.active)
        throw new ServiceError(409, "storage-workspace-inactive", "The workspace is inactive");
      await client.query(
        "select pg_catalog.set_config('search_path', $1, true), pg_catalog.set_config('tdas.actor_id', $2, true)",
        [identifier(schema), actor ?? ""],
      );
      // A separate model lease leaves lifecycle transitions free to close admissions.
      // Migrations take it exclusively; executions pin the schema before touching model data.
      await client.query(
        `select pg_catalog.pg_advisory_xact_lock${migrating ? "" : "_shared"}(pg_catalog.hashtextextended($1, 7147460391271::bigint))`,
        [schema],
      );
      if (validRevision && !(await validRevision(client)))
        throw new ServiceError(
          409,
          "storage-model-changed",
          "The model changed during execution admission. Refresh the schema and try again.",
        );
      const result = await work(client);
      if (connectionError) throw connectionError;
      try {
        const commit = await client.query("commit");
        if (commit.command !== "COMMIT")
          throw new ServiceError(
            409,
            "storage-rolled-back",
            "PostgreSQL rolled back the operation",
          );
      } catch (error) {
        if (readOnly || error instanceof ServiceError) throw error;
        const code = (error as { code?: string }).code;
        const databaseError = error instanceof pg.DatabaseError;
        // Only server-reported SQL rejections can become author diagnostics.
        // Client errors may instead mean the commit acknowledgment was lost.
        if (
          migrating &&
          databaseError &&
          code &&
          (/^23[0-9A-Z]{3}$/.test(code) || ["55P03", "57014"].includes(code))
        )
          throw statementFailure(error);
        if (
          code &&
          /^[0-9A-Z]{5}$/.test(code) &&
          !code.startsWith("08") &&
          (!migrating || (databaseError && code !== "40003"))
        )
          throw error;
        throw new ServiceError(
          503,
          "storage-commit-unknown",
          "The connection ended during commit. Check the operation outcome before retrying.",
        );
      }
      return result;
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    }
  } finally {
    try {
      await client.query("discard all");
      clean = !connectionError;
    } catch {
      // A failed reset destroys the connection without changing an acknowledged commit.
    } finally {
      try {
        client.release(!clean);
      } finally {
        client.off("error", failed);
      }
    }
  }
}

/** Grafast can issue concurrent plans and nested transactions on this connection.
 * Savepoint work is serialized at each nesting level. Use unnamed commands so DISCARD ALL
 * clears server-side state without leaving a stale driver-side prepared statement cache.
 */
class ScopedPgClient implements PgClient {
  #queue: Promise<unknown> = Promise.resolve();
  readonly #client: pg.PoolClient;
  readonly #level: number;
  constructor(client: pg.PoolClient, level = 0) {
    this.#client = client;
    this.#level = level;
  }

  #serial<T>(run: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(run);
    this.#queue = result.catch(() => {});
    return result;
  }

  query<T>(opts: PgClientQuery): Promise<PgClientResult<T>> {
    const { text, arrayMode } = opts;
    const values = opts.values ?? [];
    return this.#serial(async () => {
      const { rows, rowCount } = arrayMode
        ? await this.#client.query({ text, values, rowMode: "array" })
        : await this.#client.query({ text, values });
      return { rows: rows as T[], rowCount };
    });
  }

  withTransaction<T>(work: (client: this) => Promise<T>): Promise<T> {
    return this.#serial(async () => {
      const name = `tdas_grafast_${this.#level}`;
      await this.#client.query(`savepoint ${name}`);
      try {
        const result = await work(new ScopedPgClient(this.#client, this.#level + 1) as this);
        await this.#client.query(`release savepoint ${name}`);
        return result;
      } catch (error) {
        await this.#client.query(`rollback to savepoint ${name}`);
        await this.#client.query(`release savepoint ${name}`);
        throw error;
      }
    });
  }
}

declare global {
  namespace Grafast {
    interface Context {
      storageWithPgClient: WithPgClient<PgClient>;
    }
  }
  namespace GraphileConfig {
    interface PgAdaptors {
      "tdas-storage": {
        client: PgClient;
        adaptorSettings: WithPgClient<PgClient>;
        makePgServiceOptions: never;
      };
    }
  }
}

export async function workspacePgService(
  pool: pg.Pool,
  schema: string,
  readOnly: boolean,
  validRevision?: (client: pg.PoolClient) => Promise<boolean>,
) {
  const { makePgService } = await import("postgraphile/adaptors/pg");
  const adaptorSettings: WithPgClient<PgClient> = (settings, work) =>
    onScopedConnection(
      pool,
      schema,
      readOnly || !settings,
      settings?.["tdas.actor_id"],
      async (c) => work(new ScopedPgClient(c)),
      validRevision,
    );
  return {
    ...makePgService({
      pool,
      schemas: [schema],
      pubsub: false,
      withPgClientKey: "storageWithPgClient",
    }),
    adaptor: {
      createWithPgClient: (withClient, variant) => {
        if (variant) throw new Error("Storage has no privileged schema adapter");
        return withClient;
      },
      makePgService: () => {
        throw new Error("Storage services require a workspace pool");
      },
    },
    adaptorSettings,
  } satisfies GraphileConfig.PgServiceConfiguration<"tdas-storage">;
}
