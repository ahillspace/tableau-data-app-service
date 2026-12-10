import type { Migration } from "kysely/migration";
import * as initial from "./0001-initial.ts";
import * as appSignInLoopback from "./0002-app-sign-in-loopback.ts";
import * as connectRequestedScopes from "./0003-connect-requested-scopes.ts";
import * as jobTaskSettlement from "./0004-job-task-settlement.ts";

/** Every migration, in order. A new table arrives as a new entry owned by its component. */
export const migrations: Record<string, Migration> = {
  "0001-initial": initial,
  "0002-app-sign-in-loopback": appSignInLoopback,
  "0003-connect-requested-scopes": connectRequestedScopes,
  "0004-job-task-settlement": jobTaskSettlement,
};
