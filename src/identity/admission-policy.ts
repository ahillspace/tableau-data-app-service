import { createHash } from "node:crypto";
import { z } from "zod";
import { writeAudit } from "../persistence/audit.ts";
import { type Db, transaction } from "../persistence/database.ts";
import type { Bootstrap } from "../platform/bootstrap.ts";
import { ServiceError } from "../platform/errors.ts";
import type { Log } from "../platform/log.ts";
import { fieldErrors } from "../platform/validation.ts";
import { loadMembership, type MembershipConfig, membershipRevision } from "./tableau-membership.ts";

const name = z
  .string()
  .max(500)
  .refine((value) => value.trim().length > 0 && !/[\p{Cc}\p{Cs}]/u.test(value), "printable-name");
const names = z
  .array(name)
  .min(1)
  .refine((values) => new Set(values).size === values.length, "unique")
  .default([]);
const site = z.strictObject({
  deploymentId: z.string().min(1),
  siteId: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^\s\p{Cc}\p{Cs}]+$/u, "site-id"),
  usernames: names,
  groups: names,
});

export type AdmissionSite = z.infer<typeof site>;
export type AdmissionPolicy = {
  sites: readonly AdmissionSite[];
  membership: readonly MembershipConfig[];
  revision: string;
};

/** This revision also initializes existing installations when they migrate. */
export const trustedSites: AdmissionPolicy = {
  sites: [],
  membership: [],
  revision: "trusted-sites",
};

function readSites(raw: string, bootstrap: Bootstrap): AdmissionSite[] {
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new ServiceError(500, "invalid-admission-policy", "Admission configuration is invalid", {
      fields: [{ path: "TDAS_ADMISSION_POLICY", rule: "json" }],
    });
  }
  const schema = z.strictObject({ sites: z.array(site).min(1) }).superRefine(({ sites }, ctx) => {
    const seen = new Set<string>();
    sites.forEach((rule, index) => {
      const path = ["sites", index];
      if (!bootstrap.deployments.some((d) => d.id === rule.deploymentId))
        ctx.addIssue({
          code: "custom",
          path: [...path, "deploymentId"],
          message: "known-deployment",
        });
      if (!rule.usernames.length && !rule.groups.length)
        ctx.addIssue({ code: "custom", path, message: "usernames-or-groups" });
      const key = siteKey(rule);
      if (seen.has(key)) ctx.addIssue({ code: "custom", path, message: "unique-site" });
      seen.add(key);
    });
  });
  const parsed = schema.safeParse(input);
  if (!parsed.success)
    throw new ServiceError(500, "invalid-admission-policy", "Admission configuration is invalid", {
      fields: fieldErrors(parsed.error, "TDAS_ADMISSION_POLICY"),
    });
  return parsed.data.sites;
}

// Deployment IDs are slugs. The remainder of the key is the exact Tableau site ID.
export function siteKey(site: Pick<AdmissionSite, "deploymentId" | "siteId">): string {
  return `${site.deploymentId}:${site.siteId}`;
}

export function loadAdmissionPolicy(
  env: Record<string, string | undefined>,
  bootstrap: Bootstrap,
  log: Log,
): AdmissionPolicy {
  const raw = env.TDAS_ADMISSION_POLICY;
  const sites = raw === undefined ? [] : readSites(raw, bootstrap);
  const membership = loadMembership(env, bootstrap.deployments, sites, log);
  if (!sites.length) return trustedSites;
  // A reordering changes neither the rule nor the set of replicas that can enforce it.
  const rules = sites
    .map((rule) => ({
      ...rule,
      usernames: rule.usernames.toSorted(),
      groups: rule.groups.toSorted(),
      origin: bootstrap.deployments.find((d) => d.id === rule.deploymentId)?.podOrigin,
    }))
    .sort((a, b) => (siteKey(a) < siteKey(b) ? -1 : 1));
  const revision = createHash("sha256")
    .update(JSON.stringify({ rules, membership: membershipRevision(membership) }))
    .digest("hex");
  return { sites, membership, revision };
}

/** Explicit host operation. Never let starting a replica adopt its own local settings. */
export async function activateAdmission(db: Db, policy: AdmissionPolicy): Promise<void> {
  await transaction(db, async (tx) => {
    // Writers wait for in-flight admissions holding the active revision FOR SHARE.
    await tx
      .updateTable("admission_policy")
      .set({ revision: policy.revision })
      .where("id", "=", 1)
      .returning("id")
      .executeTakeFirstOrThrow();
    await tx.deleteFrom("admission_decisions").execute();
    const named = policy.sites.filter((rule) => rule.usernames.length);
    await tx
      .deleteFrom("admission_bindings")
      .where((eb) =>
        eb.not(
          eb.or(
            named.map((rule) =>
              eb.and([
                eb("deployment_id", "=", rule.deploymentId),
                eb("site_id", "=", rule.siteId),
                eb("user_name", "in", rule.usernames),
              ]),
            ),
          ),
        ),
      )
      .execute();
    // A rollback cannot restore a delegation after access was withdrawn. Keep bound
    // users and users whose site still has a group rule, subject to fresh membership.
    if (policy.sites.length) {
      const grouped = policy.sites.filter((rule) => rule.groups.length);
      const eligible = tx
        .selectFrom("identities as i")
        .select("i.id")
        .where((eb) =>
          eb.or([
            eb.exists(
              eb
                .selectFrom("admission_bindings as b")
                .select("b.user_id")
                .whereRef("b.deployment_id", "=", "i.deployment_id")
                .whereRef("b.site_id", "=", "i.site_id")
                .whereRef("b.user_id", "=", "i.user_id"),
            ),
            ...grouped.map((rule) =>
              eb.and([
                eb("i.deployment_id", "=", rule.deploymentId),
                eb("i.site_id", "=", rule.siteId),
              ]),
            ),
          ]),
        );
      await tx
        .deleteFrom("admission_delegations")
        .where("identity_id", "not in", eligible)
        .execute();
    }
    await writeAudit(tx, {
      actor: "host",
      action: "admission.activate",
      detail: { restricted: policy.sites.length > 0 },
    });
  });
}
