import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { usesAwsCredentials } from "../contracts/operator.ts";
import type { Queryable, Tx } from "../persistence/database.ts";
import type { SealedJson } from "../persistence/schema.ts";
import { ServiceError } from "../platform/errors.ts";
import { definitionSecretRecordId } from "../sealing/reseal.ts";
import type { Sealer } from "../sealing/sealer.ts";
import { signAwsRequest, signBedrockInference, signS3Read } from "./aws-signing.ts";
import type { Account } from "./extensions.ts";
import { placeCredential } from "./placement.ts";
import { preparePlaidRead } from "./plaid.ts";
import type {
  ConnectionDefinition,
  CredentialLease,
  Definition,
  SecretField,
  StoredCredential,
} from "./types.ts";

export function requiredApplicationSecret(
  definition: Pick<Definition, "credentialPlacement" | "authentication">,
): SecretField | undefined {
  if (
    definition.credentialPlacement.kind === "meta-app-secret-proof" ||
    definition.credentialPlacement.kind === "plaid-item"
  )
    return "clientSecret";
  const { authentication } = definition;
  if (!("clientAuthentication" in authentication)) return undefined;
  switch (authentication.clientAuthentication.method) {
    case "client_secret_basic":
    case "client_secret_post":
      return "clientSecret";
    case "private_key_jwt":
      return "signingPrivateKey";
    case "none":
      return undefined;
  }
}

type AuthorizationMetadata = {
  status: "connected" | "needs-authorization" | "disconnected";
  authorized_at: Date;
  credential_expires_at: Date | null;
  oauth_nonrenewable: boolean;
};

/** Current metadata determines readiness without opening credentials or renewing authority. */
export function connectionAuthorizationReason(
  definition: Pick<Definition, "reauthorizationInterval" | "credentialPlacement">,
  connection: AuthorizationMetadata,
  now: Date,
): "credential-expired" | "reauthorization-interval" | "expired" | undefined {
  if (connection.status !== "connected") return undefined;
  const expired =
    connection.credential_expires_at != null && connection.credential_expires_at <= now;
  if (usesAwsCredentials(definition.credentialPlacement) && expired) return "credential-expired";
  if (
    definition.reauthorizationInterval !== undefined &&
    connection.authorized_at.getTime() + definition.reauthorizationInterval * 1000 <= now.getTime()
  )
    return "reauthorization-interval";
  if (connection.oauth_nonrenewable && expired) return "expired";
  return undefined;
}

/** Known authorization state and current metadata agree in checkout and safe reads. */
export function connectionNeedsAuthorization(
  definition: Pick<Definition, "reauthorizationInterval" | "credentialPlacement">,
  connection: AuthorizationMetadata,
  now: Date,
): boolean {
  return (
    connection.status === "needs-authorization" ||
    connectionAuthorizationReason(definition, connection, now) !== undefined
  );
}

/** Opens a connection's sealed credential. The record ID is the connection ID, so a value cannot move between rows. */
export function openCredential(
  sealer: Sealer,
  connectionId: string,
  sealed: SealedJson,
): StoredCredential {
  const plain = sealer.open("credential", connectionId, sealed);
  let parsed: unknown;
  try {
    parsed = JSON.parse(plain);
  } catch {
    throw new ServiceError(503, "credential-unavailable", "A stored credential is unreadable");
  }
  const value = parsed as Partial<StoredCredential>;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ServiceError(503, "credential-unavailable", "A stored credential is unreadable");
  return parsed as StoredCredential;
}

export function sealCredential(
  sealer: Sealer,
  connectionId: string,
  credential: StoredCredential,
): SealedJson {
  return sealer.seal("credential", connectionId, JSON.stringify(credential));
}

export function leaseFor(
  definition: ConnectionDefinition,
  connectionId: string | null,
  credential: StoredCredential | null,
  now: () => Date = () => new Date(),
  applicationAuth?: { kind: "meta-app-secret-proof" | "plaid-item"; value: string },
): CredentialLease {
  const placement = definition.credentialPlacement;
  const input = credential?.input;
  return {
    definition,
    connectionId,
    ...(usesAwsCredentials(placement) && input?.kind === "aws"
      ? {
          prepareRequest: (url, request, body, signal) =>
            placement.kind === "aws-s3-read"
              ? signS3Read(placement, input, url, request, body, signal, now)
              : placement.kind === "aws-bedrock-model"
                ? signBedrockInference(placement, input, url, request, body, signal, now)
                : signAwsRequest(placement, input, url, request, body, signal, now),
        }
      : {}),
    ...(placement.kind === "plaid-item" &&
    input?.kind === "token" &&
    applicationAuth?.kind === "plaid-item"
      ? {
          prepareRequest: (url, request, body, signal) =>
            preparePlaidRead(
              placement.clientId,
              applicationAuth.value,
              input.value,
              definition.apiHosts[0]!,
              url,
              request,
              body,
              signal,
            ),
        }
      : {}),
    apply(request) {
      if (credential)
        placeCredential(request, definition.credentialPlacement, credential, {
          apiBase: definition.apiHosts[0],
          clientId:
            "clientAuthentication" in definition.authentication
              ? definition.authentication.clientAuthentication.clientId
              : undefined,
          appSecretProof:
            applicationAuth?.kind === "meta-app-secret-proof" ? applicationAuth.value : undefined,
        });
    },
  };
}

export const SECRET_PURPOSE = {
  clientSecret: "client-secret",
  signingSecret: "signing-secret",
  signingPrivateKey: "signing-private-key",
} as const;

export async function readDefinitionSecret(
  db: Queryable,
  sealer: Sealer,
  definitionId: string,
  field: SecretField,
): Promise<string | undefined> {
  const row = await db
    .selectFrom("definition_secrets")
    .select("sealed")
    .where("definition_id", "=", definitionId)
    .where("field", "=", field)
    .executeTakeFirst();
  if (!row) return undefined;
  return sealer.open(
    SECRET_PURPOSE[field],
    definitionSecretRecordId(definitionId, field),
    row.sealed,
  );
}

export type ConnectionSlot = { kind: "shared" } | { kind: "owner"; identityId: string };

/** Invalidates prior setup for one slot while the caller holds its definition write lock. */
export async function invalidatePendingSetup(
  tx: Tx,
  definitionId: string,
  slot: ConnectionSlot,
): Promise<void> {
  let query = tx
    .updateTable("connect_transactions")
    .set({
      status: "failed",
      failure: "connection-disconnected",
      state_hash: null,
      pkce_verifier: null,
    })
    .where("definition_id", "=", definitionId)
    .where("status", "=", "pending");
  query =
    slot.kind === "shared"
      ? query.where("shared", "=", true)
      : query.where("shared", "=", false).where("identity_id", "=", slot.identityId);
  await query.execute();
}

export type NewConnection = {
  definition: ConnectionDefinition;
  ownerIdentityId: string | null;
  credential: StoredCredential;
  account: Account | null;
  scopes: string[];
  now: Date;
};

/**
 * Stores a connection for an owner, ending any live connection it replaces, in the caller's transaction.
 * The caller has already locked the definition row and confirmed its generation.
 */
export async function replaceConnection(
  tx: Tx,
  sealer: Sealer,
  input: NewConnection,
): Promise<string> {
  const { definition, ownerIdentityId, now } = input;
  // Two first connections for the same slot would both find nothing to end and race to insert;
  // the slot lock makes the second one end the first instead.
  await sql`select pg_advisory_xact_lock(hashtextextended(${`connection:${definition.id}:${ownerIdentityId ?? "shared"}`}, 0))`.execute(
    tx,
  );
  let ending = tx
    .updateTable("connections")
    .set({
      status: "disconnected",
      sealed: null,
      disconnected_at: now,
      disconnect_reason: "replaced",
      updated_at: now,
    })
    .where("definition_id", "=", definition.id)
    .where("status", "<>", "disconnected");
  ending =
    ownerIdentityId === null
      ? ending.where("owner_identity_id", "is", null)
      : ending.where("owner_identity_id", "=", ownerIdentityId);
  await ending.execute();
  const id = randomUUID();
  await tx
    .insertInto("connections")
    .values({
      id,
      definition_id: definition.id,
      generation: definition.generation,
      owner_identity_id: ownerIdentityId,
      status: "connected",
      oauth_nonrenewable:
        definition.authentication.method === "authorization_code" && !input.credential.refreshToken,
      sealed: JSON.stringify(sealCredential(sealer, id, input.credential)),
      account: input.account?.id ?? null,
      account_name: input.account?.name ?? null,
      scopes: JSON.stringify(input.scopes),
      authorized_at: now,
      credential_set_at: now,
      credential_expires_at: input.credential.expiresAt
        ? new Date(input.credential.expiresAt)
        : input.credential.input?.kind === "aws" && input.credential.input.expiresAt
          ? new Date(input.credential.input.expiresAt)
          : null,
      updated_at: now,
    })
    .execute();
  return id;
}

/** Locks a definition row and returns its live generation, or undefined when it is retired or gone. */
export async function lockDefinition(
  tx: Tx,
  id: string,
): Promise<{ generation: number; enabled: boolean } | undefined> {
  const row = await tx
    .selectFrom("definitions")
    .select(["generation", "enabled", "retired"])
    .where("id", "=", id)
    .forShare()
    .executeTakeFirst();
  if (!row || row.retired) return undefined;
  return { generation: row.generation, enabled: row.enabled };
}
