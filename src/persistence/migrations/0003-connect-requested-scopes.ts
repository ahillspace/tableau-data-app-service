import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table connect_transactions add column requested_scopes jsonb`.execute(db);
  // Started consent from an older binary has no trustworthy scope snapshot; restart that setup.
  await sql`update connect_transactions set status = 'failed', failure = 'setup-upgraded', state_hash = null, pkce_verifier = null where status = 'pending' and started`.execute(
    db,
  );
}
