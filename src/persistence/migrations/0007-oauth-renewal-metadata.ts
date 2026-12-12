import { type Kysely, sql } from "kysely";
import type { Sealer } from "../../sealing/sealer.ts";
import type { SealedJson } from "../schema.ts";

/** Backfill expiry readiness while the normal migration transaction owns all changes. */
export async function up(db: Kysely<unknown>, sealer?: Sealer): Promise<void> {
  await sql`alter table connections add column oauth_nonrenewable boolean not null default false`.execute(
    db,
  );
  let after: string | null = null;
  for (;;) {
    const batch = await sql<{ id: string; sealed: SealedJson | null }>`
      select c.id, c.sealed from connections c
      join definitions d on d.id = c.definition_id and d.generation = c.generation
      where c.status = 'connected' and c.credential_expires_at is not null
        and d.configuration->'authentication'->>'method' = 'authorization_code'
        and (${after}::uuid is null or c.id > ${after}::uuid)
      order by c.id limit 100
    `.execute(db);
    if (batch.rows.length === 0) return;
    if (!sealer) throw new Error("OAuth renewal metadata migration requires sealing keys");
    const nonrenewable: string[] = [];
    for (const row of batch.rows) {
      if (!row.sealed) throw new Error("An OAuth credential is unavailable during migration");
      const plain = sealer.open("credential", row.id, row.sealed);
      let credential: unknown;
      try {
        credential = JSON.parse(plain);
      } catch {
        throw new Error(`An OAuth credential is unreadable during migration (${row.id})`);
      }
      if (!credential || typeof credential !== "object" || Array.isArray(credential))
        throw new Error("An OAuth credential is unreadable during migration");
      if (!("refreshToken" in credential && credential.refreshToken)) nonrenewable.push(row.id);
    }
    if (nonrenewable.length)
      await sql`update connections set oauth_nonrenewable = true where id = any(${nonrenewable}::uuid[])`.execute(
        db,
      );
    after = batch.rows.at(-1)!.id;
  }
}
