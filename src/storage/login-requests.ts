export const ROLES = ["model", "reader", "editor"] as const;

export type PendingEnrollment = {
  request: {
    id: string;
    state: "waiting" | "running" | "retrying";
    retryAfterSeconds: number;
    observedAt: Date;
  };
};

/** The API, worker and host derive names solely from the server's workspace ID. */
export function workspaceNames(id: string) {
  const namespace = `w_${id.replaceAll("-", "")}`;
  return {
    namespace,
    model: `${namespace}_model`,
    reader: `${namespace}_reader`,
    editor: `${namespace}_editor`,
  };
}

/** Installed with the Storage schema. Only the provisioner can inspect or change requests. */
export const installLoginRequests = `
create table storage_control.login_requests (
  id uuid primary key,
  trusted_site_id uuid not null references storage_control.creator_sites on delete cascade,
  creator_id uuid not null,
  creation_digest text not null,
  label text not null,
  credentials jsonb,
  requested_at timestamptz not null default pg_catalog.clock_timestamp()
);
alter table storage_control.workspaces add column credential_version int not null default 0;
`;
