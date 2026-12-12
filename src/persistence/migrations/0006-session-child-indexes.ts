import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create index app_sessions_sign_in_session on app_sessions (sign_in_session_id);
    create index restore_tokens_sign_in_session on restore_tokens (sign_in_session_id);
  `.execute(db);
}
