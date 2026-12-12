import type pg from "pg";

/** A credential is identified by its host identity, even if its name is later reused. */
export type HostCredential = { id: string; password: string };

/** After read-only preflight, let Storage authorize and fence the actual command. */
export type HostDispatch = <T>(inventory: string[], send: () => Promise<T>) => Promise<T>;

/** Observe each credential list after target and owner verification, including cleanup checks. */
export type HostInventoryCheck = (read: () => Promise<string[]>) => Promise<string[]>;

export type StorageHost = {
  inventory(check: HostInventoryCheck): Promise<string[]>;
  inspect(name: string, check: HostInventoryCheck): Promise<HostCredential | undefined>;
  create(name: string, dispatch: HostDispatch, check: HostInventoryCheck): Promise<HostCredential>;
  rotate(
    name: string,
    expectedId: string,
    dispatch: HostDispatch,
    check: HostInventoryCheck,
  ): Promise<HostCredential>;
  destroy(
    name: string,
    expectedId: string,
    dispatch: HostDispatch,
    check: HostInventoryCheck,
  ): Promise<void>;
};

/** Never propagate a provider error, which can contain the token or a database URL. */
export class HostError extends Error {
  readonly kind: "unavailable" | "conflict" | "unknown";
  constructor(kind: HostError["kind"]) {
    super(`Storage host operation: ${kind}`);
    this.kind = kind;
  }
}

/** The identity is the Postgres role OID on the verified database. A replacement
 * under the same name or a rename of the original role is an ownership conflict. */
export async function hostRoleId(
  db: pg.Pool | pg.PoolClient,
  name: string,
  expectedId?: string,
): Promise<string | undefined> {
  const { rows } = await db.query<{ id: string; name: string }>(
    "select oid::text as id, rolname as name from pg_catalog.pg_roles where rolname=$1 or oid::text=$2",
    [name, expectedId ?? null],
  );
  const row = rows[0];
  if (
    row &&
    (rows.length !== 1 || row.name !== name || (expectedId !== undefined && row.id !== expectedId))
  )
    throw new HostError("conflict");
  return row?.id;
}
