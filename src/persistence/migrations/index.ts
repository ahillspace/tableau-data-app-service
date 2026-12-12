import type { Kysely } from "kysely";
import type { Migration } from "kysely/migration";
import type { Sealer } from "../../sealing/sealer.ts";
import * as initial from "./0001-initial.ts";
import * as appSignInLoopback from "./0002-app-sign-in-loopback.ts";
import * as connectRequestedScopes from "./0003-connect-requested-scopes.ts";
import * as jobTaskSettlement from "./0004-job-task-settlement.ts";
import * as serviceAdmission from "./0005-service-admission.ts";
import * as sessionChildIndexes from "./0006-session-child-indexes.ts";
import * as oauthRenewalMetadata from "./0007-oauth-renewal-metadata.ts";

/** Every migration, in order. A new table arrives as a new entry owned by its component. */
export const migrations: Record<
  string,
  Omit<Migration, "up"> & { up(db: Kysely<unknown>, sealer?: Sealer): Promise<void> }
> = {
  "0001-initial": initial,
  "0002-app-sign-in-loopback": appSignInLoopback,
  "0003-connect-requested-scopes": connectRequestedScopes,
  "0004-job-task-settlement": jobTaskSettlement,
  "0005-service-admission": serviceAdmission,
  "0006-session-child-indexes": sessionChildIndexes,
  "0007-oauth-renewal-metadata": oauthRenewalMetadata,
};
