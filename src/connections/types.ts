import type { Readable } from "node:stream";
import type { CredentialInput, Definition } from "../contracts/operator.ts";
import type { FieldError } from "../platform/errors.ts";

export type * from "../contracts/operator.ts";
export const SECRET_FIELDS = ["clientSecret", "signingSecret", "signingPrivateKey"] as const;
export type ConnectionDefinition = Definition & {
  retired: boolean;
  generation: number;
  version: number;
  secretGeneration: number;
};
export type StoredCredential = {
  input?: Exclude<CredentialInput, { kind: "import" }>;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  derivedKey?: string;
  cacheUntil?: string;
};
export type OutgoingRequest = { method?: string; target: string; headers: [string, string][] };
export type CredentialLease = {
  definition: ConnectionDefinition;
  connectionId: string | null;
  apply(request: OutgoingRequest): void;
  rejectSession?(): Promise<void>;
  prepareRequest?(
    url: URL,
    request: OutgoingRequest,
    body: Readable | Buffer | string | null | undefined,
    signal: AbortSignal,
  ): Promise<Buffer | null>;
};
export type ProtocolFetch = typeof fetch;
export type { FieldError };
