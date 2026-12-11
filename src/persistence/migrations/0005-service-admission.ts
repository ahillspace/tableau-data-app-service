import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table admission_policy (
      id integer primary key check (id = 1),
      revision text not null
    );
    insert into admission_policy (id, revision) values (1, 'trusted-sites');

    create table admission_bindings (
      deployment_id text not null,
      site_id text not null,
      user_name text not null,
      user_id text not null,
      primary key (deployment_id, site_id, user_name)
    );

    -- Each identity is already unique by deployment, site and Tableau user ID.
    create table admission_decisions (
      identity_id uuid primary key references identities (id) on delete cascade,
      revision text not null,
      allowed boolean not null,
      expires_at timestamptz not null
    );
  `.execute(db);
}
