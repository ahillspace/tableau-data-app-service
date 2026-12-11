import type { SealedJson } from "../persistence/schema.ts";
import { ServiceError } from "../platform/errors.ts";
import type { FilesDownloadPurpose, Sealer } from "../sealing/sealer.ts";
import { MAX_FILE_KEY_LENGTH, stableId } from "./backend.ts";

export const FILES_DOWNLOAD = "/v1/files/download";
export function downloadPath(recordId: string, token: string): string {
  return `${FILES_DOWNLOAD}/${encodeURIComponent(recordId)}?token=${encodeURIComponent(token)}`;
}

const RECORD_PATTERN = /^[a-f0-9]{32}$/;
// The grant stays in the query string, so the route parameter limit does not apply. This bound
// covers the largest HTTP-accepted key after sealing, including JSON escaping of control and
// non-ASCII path characters, and remains below the configured request-line ceiling.
const MAX_GRANT_TOKEN_LENGTH = 16384;

function readGrant(token: string): SealedJson | undefined {
  if (token.length === 0 || token.length > MAX_GRANT_TOKEN_LENGTH) return undefined;
  const bytes = Buffer.from(token, "base64url");
  if (bytes.toString("base64url") !== token) return undefined;
  try {
    const value = JSON.parse(bytes.toString("utf8")) as Partial<SealedJson>;
    if (
      typeof value.keyId !== "string" ||
      typeof value.nonce !== "string" ||
      typeof value.ciphertext !== "string" ||
      typeof value.tag !== "string"
    )
      return undefined;
    return value as SealedJson;
  } catch {
    return undefined;
  }
}

/**
 * Signed Files links: sealed bearer grants on the TDAS public origin, for every backend.
 *
 * A grant names one object key and an expiry, sealed under the installation's sealing key and
 * bound to the key's record ID, which is also the link's path. TDAS streams the object itself, so
 * a link reaches only the TDAS origin, never the backing store.
 */
export class Downloads {
  readonly #sealer: Sealer;
  readonly #origin: string;
  readonly #purpose: FilesDownloadPurpose;

  constructor(sealer: Sealer, publicOrigin: string, purpose: FilesDownloadPurpose) {
    this.#purpose = purpose;
    this.#sealer = sealer;
    this.#origin = publicOrigin;
  }

  sign(key: string, expiresIn: number): string {
    const recordId = stableId(key);
    const grant = JSON.stringify({ key, exp: Date.now() + expiresIn * 1000 });
    const sealed = this.#sealer.seal(this.#purpose, recordId, grant);
    const token = Buffer.from(JSON.stringify(sealed)).toString("base64url");
    return new URL(downloadPath(recordId, token), this.#origin).href;
  }

  /** The record ID comes from the URL path, so the binding is checked before decryption. */
  verify(recordId: string, token: string): { key: string; requireUnexpired(): void } {
    const reject = () =>
      new ServiceError(
        403,
        "files-download-invalid",
        "The signed download link is invalid or expired",
      );
    if (!RECORD_PATTERN.test(recordId)) throw reject();
    const sealed = readGrant(token);
    if (!sealed) throw reject();
    let key: unknown;
    let exp: unknown;
    try {
      const grant = JSON.parse(this.#sealer.open(this.#purpose, recordId, sealed)) as {
        key?: unknown;
        exp?: unknown;
      };
      key = grant.key;
      exp = grant.exp;
    } catch {
      throw reject();
    }
    if (
      typeof key !== "string" ||
      key.length === 0 ||
      key.length > MAX_FILE_KEY_LENGTH ||
      typeof exp !== "number" ||
      !Number.isFinite(exp) ||
      stableId(key) !== recordId
    )
      throw reject();
    const expiresAt = exp;
    const requireUnexpired = () => {
      if (expiresAt <= Date.now()) throw reject();
    };
    requireUnexpired();
    return { key, requireUnexpired };
  }
}

/** The name a download saves under: the object's last path segment, or `download`. */
export function downloadName(key: string): string {
  const last = key.slice(key.lastIndexOf("/") + 1).toWellFormed();
  return last === "" || last === "." || last === ".." ? "download" : last;
}

/** RFC 6266 attachment naming the object by its last path segment, with an ASCII fallback. */
export function attachmentDisposition(key: string): string {
  const name = downloadName(key);
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
