import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  // Existing task IDs have no durable settlement evidence and remain conservatively outstanding.
  await sql`alter table jobs add column external_task_settled boolean not null default false`.execute(
    db,
  );
}
