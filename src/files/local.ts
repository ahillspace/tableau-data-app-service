import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import {
  access,
  constants,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ServiceError } from "../platform/errors.ts";
import {
  compareKeys,
  FILES_MARKER_PREFIX,
  type FilesBackend,
  type ListedObject,
  MAX_FILE_KEY_LENGTH,
  prepareDownload,
  stableId,
} from "./backend.ts";
import type { LocalRootIdentity } from "./config.ts";

const REF_NAME = "_object.json";
const PAYLOAD_PATTERN = /^[0-9a-f-]{36}\.bin$/;
const STAGING_REF_PATTERN = /^\.[0-9a-f-]{36}\.ref$/;
const PHYSICAL_PATTERN = /^e\.[a-f0-9]{64}$/;

type ObjectRef = {
  version: 1;
  key: string;
  payload: string;
  contentType: string;
  cacheControl?: string | undefined;
  etag: string;
  createdAt: string;
  updatedAt: string;
  size: number;
};

const isCode = (error: unknown, code: string) =>
  (error as NodeJS.ErrnoException | undefined)?.code === code;

/** Corrupt committed metadata must be preserved until an operator repairs this key. */
class InvalidReference extends ServiceError {
  constructor() {
    super(502, "files-backend-error", "Files read failed", {
      fields: [{ path: "storage", rule: "local:EINVAL" }],
    });
  }
}

function backendError(error: unknown, op: string): ServiceError {
  if (error instanceof ServiceError) return error;
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown";
  return new ServiceError(502, "files-backend-error", `Files ${op} failed`, {
    fields: [{ path: "storage", rule: `local:${code}` }],
  });
}

function safeKey(key: string): boolean {
  return (
    key.length > 0 &&
    key.length <= MAX_FILE_KEY_LENGTH &&
    !key.includes("\0") &&
    !key.startsWith("/") &&
    !key.includes("//") &&
    !key.split("/").includes("..")
  );
}

function parseRef(raw: string): ObjectRef | undefined {
  try {
    const value = JSON.parse(raw) as Partial<ObjectRef>;
    if (
      value.version !== 1 ||
      typeof value.key !== "string" ||
      !safeKey(value.key) ||
      typeof value.payload !== "string" ||
      !PAYLOAD_PATTERN.test(value.payload) ||
      typeof value.contentType !== "string" ||
      typeof value.etag !== "string" ||
      typeof value.createdAt !== "string" ||
      typeof value.updatedAt !== "string" ||
      typeof value.size !== "number" ||
      !Number.isFinite(value.size) ||
      value.size < 0 ||
      (value.cacheControl !== undefined && typeof value.cacheControl !== "string")
    )
      return undefined;
    return value as ObjectRef;
  } catch {
    return undefined;
  }
}

/** Ordinary private files under one persistent root; one API instance per root. */
export class LocalStore implements FilesBackend {
  readonly #root: string;
  readonly #locks = new Map<string, Promise<void>>();
  readonly #uploads = new Map<string, number>();
  readonly #pendingReclaims = new Set<string>();
  #recovery: Promise<void> | undefined;
  readonly #rootIdentity: LocalRootIdentity;

  constructor(options: { root: string; rootIdentity?: LocalRootIdentity }) {
    this.#root = options.root;
    try {
      this.#rootIdentity = options.rootIdentity ?? statSync(options.root);
    } catch (error) {
      throw backendError(error, "root");
    }
  }

  async close(): Promise<void> {}

  /** Recover before admitting this instance's first writer; reads remain read-only. */
  async #recover(): Promise<void> {
    await this.#requireRoot(false);
    this.#recovery ??= (async () => {
      try {
        for (const entry of await readdir(this.#root, { withFileTypes: true })) {
          if (entry.isDirectory() && PHYSICAL_PATTERN.test(entry.name)) {
            try {
              await this.#reclaim(join(this.#root, entry.name));
            } catch (error) {
              // Recovery cannot identify this key's live payload; leave its evidence intact.
              if (!(error instanceof InvalidReference)) throw error;
            }
          }
        }
      } catch (error) {
        this.#recovery = undefined;
        throw backendError(error, "reclaim");
      }
    })();
    return this.#recovery;
  }

  /** One fixed-length directory per logical key keeps physical names bounded. */
  #dirForKey(key: string): string {
    if (!safeKey(key)) throw new ServiceError(404, "files-not-found", "Object not found");
    return join(this.#root, `e.${createHash("sha256").update(key, "utf8").digest("hex")}`);
  }

  #bucketMarkerKey(workspaceId: string, bucket: string): string {
    return `${workspaceId}/${FILES_MARKER_PREFIX}${bucket}.json`;
  }

  /** Serializes the short read-open, publish and reclaim steps; streaming stays outside. */
  async #withKey<T>(key: string, run: () => Promise<T>): Promise<T> {
    return this.#withDirectory(this.#dirForKey(key), run);
  }

  async #withDirectory<T>(dir: string, run: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(dir) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = previous.then(() => gate);
    this.#locks.set(dir, chain);
    await previous;
    try {
      return await run();
    } finally {
      release();
      void chain.then(() => {
        if (this.#locks.get(dir) === chain) this.#locks.delete(dir);
      });
    }
  }

  async #requireRoot(checkAccess = true): Promise<void> {
    try {
      const root = await stat(this.#root);
      if (!root.isDirectory())
        throw Object.assign(new Error("Files root is not a directory"), { code: "ENOTDIR" });
      if (root.dev !== this.#rootIdentity.dev || root.ino !== this.#rootIdentity.ino)
        throw Object.assign(new Error("Files root has changed"), { code: "ESTALE" });
      if (checkAccess) await access(this.#root, constants.R_OK | constants.X_OK);
    } catch (error) {
      throw backendError(error, "root");
    }
  }

  async #readRefPath(path: string, verifyRootOnMissing = false): Promise<ObjectRef | undefined> {
    try {
      const ref = parseRef(await readFile(path, "utf8"));
      if (!ref) throw new InvalidReference();
      await this.#requireRoot(false);
      return ref;
    } catch (error) {
      if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR")) {
        if (verifyRootOnMissing) await this.#requireRoot();
        return undefined;
      }
      throw backendError(error, "read");
    }
  }

  async #stage(
    key: string,
    body: Uint8Array | Buffer | Readable,
    contentType: string,
    cacheControl?: string | undefined,
  ): Promise<{ dir: string; payloadPath: string; ref: ObjectRef }> {
    const dir = this.#dirForKey(key);
    const payload = `${randomUUID()}.bin`;
    const payloadPath = join(dir, payload);
    const handle = await this.#withKey(key, async () => {
      await mkdir(dir, { mode: 0o700 }).catch((error: unknown) => {
        if (!isCode(error, "EEXIST")) throw error;
      });
      return open(payloadPath, "wx", 0o600);
    }).catch((error: unknown) => {
      throw backendError(error, "upload");
    });
    const hash = createHash("sha256");
    let size = 0;
    const counter = new Transform({
      transform(chunk: Buffer | string, _encoding, callback) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        hash.update(bytes);
        size += bytes.byteLength;
        callback(null, bytes);
      },
    });
    const source = body instanceof Readable ? body : Readable.from([Buffer.from(body)]);
    try {
      await pipeline(source, counter, handle.createWriteStream());
    } catch (error) {
      await unlink(payloadPath).catch(() => {});
      throw backendError(error, "upload");
    }
    const etag = `"${hash.digest("hex")}"`;
    const now = new Date().toISOString();
    const ref: ObjectRef = {
      version: 1,
      key,
      payload,
      contentType,
      etag,
      createdAt: now,
      updatedAt: now,
      size,
      ...(cacheControl ? { cacheControl } : {}),
    };
    return { dir, payloadPath, ref };
  }

  async createBucket(workspaceId: string, bucket: string): Promise<void> {
    const key = this.#bucketMarkerKey(workspaceId, bucket);
    try {
      await this.putObject({
        key,
        body: Buffer.from(
          JSON.stringify({ bucket, workspaceId, createdAt: new Date().toISOString() }),
        ),
        contentType: "application/json",
        cacheControl: "no-store",
        ifNoneMatch: true,
      });
    } catch (error) {
      if (error instanceof ServiceError && error.code === "files-already-exists")
        throw new ServiceError(409, "files-bucket-already-exists", "The bucket already exists");
      throw error;
    }
  }

  async bucketExists(workspaceId: string, bucket: string): Promise<boolean> {
    return (
      (await this.#readRefPath(
        join(this.#dirForKey(this.#bucketMarkerKey(workspaceId, bucket)), REF_NAME),
        true,
      )) !== undefined
    );
  }

  async listBuckets(workspaceId: string): Promise<{ name: string }[]> {
    const prefix = `${workspaceId}/${FILES_MARKER_PREFIX}`;
    const refs = await this.#collect();
    return refs
      .filter(({ key }) => key.startsWith(prefix))
      .map(({ key }) => key.slice(prefix.length))
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -5))
      .sort(compareKeys)
      .map((name) => ({ name }));
  }

  async putObject(input: {
    key: string;
    body: Uint8Array | Buffer | Readable;
    contentLength?: number | undefined;
    contentType?: string | undefined;
    cacheControl?: string | undefined;
    ifNoneMatch?: boolean;
  }): Promise<{ etag?: string | undefined }> {
    await this.#recover();
    await this.#retryReclaim();
    const dir = this.#dirForKey(input.key);
    this.#uploads.set(dir, (this.#uploads.get(dir) ?? 0) + 1);
    try {
      return await this.#putObject(input);
    } finally {
      const remaining = this.#uploads.get(dir)! - 1;
      if (remaining) this.#uploads.set(dir, remaining);
      else {
        this.#uploads.delete(dir);
        try {
          await this.#withKey(input.key, async () => {
            await this.#reclaim(dir);
            this.#pendingReclaims.delete(dir);
          });
        } catch {
          // Publication decides the result; later writers retry this key under its lock.
          this.#pendingReclaims.add(dir);
        }
      }
    }
  }

  /** Retry one affected key per write, rotating persistent failures without blocking other keys. */
  async #retryReclaim(): Promise<void> {
    const dir = this.#pendingReclaims.values().next().value;
    if (dir === undefined) return;
    await this.#withDirectory(dir, async () => {
      if (!this.#pendingReclaims.delete(dir)) return;
      try {
        if (this.#uploads.has(dir)) this.#pendingReclaims.add(dir);
        else await this.#reclaim(dir);
      } catch {
        this.#pendingReclaims.add(dir);
      }
    });
  }

  async #reclaim(dir: string): Promise<void> {
    if (this.#uploads.has(dir)) return;
    try {
      const entries = await readdir(dir);
      const ref = await this.#readRefPath(join(dir, REF_NAME));
      if (entries.includes(REF_NAME) && !ref)
        throw Object.assign(
          new Error("Files reference from the directory snapshot is unavailable"),
          { code: "ESTALE" },
        );
      for (const entry of entries) {
        if (
          (PAYLOAD_PATTERN.test(entry) && entry !== ref?.payload) ||
          STAGING_REF_PATTERN.test(entry)
        )
          await unlink(join(dir, entry));
      }
      await rmdir(dir);
    } catch (error) {
      if (isCode(error, "ENOENT")) {
        // A brief outage can end before this check while leaving cleanup unfinished.
        await this.#requireRoot();
        try {
          await stat(dir);
        } catch (missing) {
          if (isCode(missing, "ENOENT")) return;
          throw backendError(missing, "reclaim");
        }
        throw backendError(error, "reclaim");
      } else if (!isCode(error, "ENOTEMPTY") && !isCode(error, "EEXIST"))
        throw backendError(error, "reclaim");
    }
  }

  async #putObject(
    input: Parameters<FilesBackend["putObject"]>[0],
  ): Promise<{ etag?: string | undefined }> {
    const staged = await this.#stage(
      input.key,
      input.body,
      input.contentType ?? "application/octet-stream",
      input.cacheControl,
    );
    const refPath = join(staged.dir, REF_NAME);
    const tempRef = join(staged.dir, `.${randomUUID()}.ref`);
    let publicationAttempted = false;
    try {
      const replacedPayload = await this.#withKey(input.key, async () => {
        if (input.ifNoneMatch) {
          const exists = await access(refPath).then(
            () => true,
            (error: unknown) => {
              if (isCode(error, "ENOENT")) return false;
              throw error;
            },
          );
          if (exists)
            throw new ServiceError(400, "files-already-exists", "The resource already exists");
        }
        const previous = input.ifNoneMatch ? undefined : await this.#readRefPath(refPath);
        if (previous) staged.ref.createdAt = previous.createdAt;
        await writeFile(tempRef, JSON.stringify(staged.ref), { flag: "wx", mode: 0o600 });
        publicationAttempted = true;
        // A missing read must not let an upsert overwrite a reference that reappears.
        if (input.ifNoneMatch || !previous) {
          try {
            await link(tempRef, refPath);
          } catch (error) {
            if (input.ifNoneMatch && isCode(error, "EEXIST"))
              throw new ServiceError(400, "files-already-exists", "The resource already exists");
            throw error;
          }
          return undefined;
        }
        await rename(tempRef, refPath);
        return previous.payload;
      });
      if (replacedPayload === undefined) await unlink(tempRef).catch(() => {});
      else if (replacedPayload !== staged.ref.payload)
        await unlink(join(staged.dir, replacedPayload)).catch(() => {});
      return { etag: staged.ref.etag };
    } catch (error) {
      await unlink(tempRef).catch(() => {});
      // Even EEXIST can follow a completed link on a mounted filesystem.
      // Once publication starts, only reference-aware reclamation may remove its payload.
      if (!publicationAttempted) await unlink(staged.payloadPath).catch(() => {});
      throw backendError(error, "upload");
    }
  }

  async getObject(
    key: string,
    signal?: AbortSignal,
  ): Promise<{
    body: Readable;
    size?: number;
    contentType?: string;
    cacheControl?: string;
    etag?: string;
  }> {
    const dir = this.#dirForKey(key);
    const { ref, handle } = await this.#withKey(key, async () => {
      const found = await this.#readRefPath(join(dir, REF_NAME), true);
      if (!found) throw new ServiceError(404, "files-not-found", "Object not found");
      try {
        return { ref: found, handle: await open(join(dir, found.payload), "r") };
      } catch (error) {
        throw backendError(error, "download");
      }
    });
    let body: Readable;
    try {
      if ((await handle.stat()).size !== ref.size)
        throw Object.assign(new Error("Files payload size differs from its reference"), {
          code: "EIO",
        });
      body = handle.createReadStream();
      await prepareDownload(body, signal);
    } catch (error) {
      await handle.close().catch(() => {});
      throw backendError(error, "download");
    }
    return {
      body,
      size: ref.size,
      contentType: ref.contentType,
      ...(ref.cacheControl ? { cacheControl: ref.cacheControl } : {}),
      etag: ref.etag,
    };
  }

  async deleteObjects(keys: string[]): Promise<void> {
    await this.#recover();
    await this.#retryReclaim();
    for (const key of keys) {
      const dir = this.#dirForKey(key);
      await this.#withKey(key, async () => {
        const path = join(dir, REF_NAME);
        const ref = await this.#readRefPath(path, true);
        if (!ref) {
          // Only removal must confirm absence before acknowledging a destructive result.
          let absent = false;
          try {
            await access(path);
          } catch (error) {
            if (!isCode(error, "ENOENT") && !isCode(error, "ENOTDIR"))
              throw backendError(error, "remove");
            absent = true;
          }
          if (!absent)
            throw backendError(
              Object.assign(new Error("Files reference reappeared while checking absence"), {
                code: "ESTALE",
              }),
              "remove",
            );
        } else {
          // A known reference must be removed before its payload can be reclaimed.
          await unlink(path).catch((error: unknown) => {
            // The reference may already be gone despite the reported failure.
            this.#pendingReclaims.add(dir);
            throw backendError(error, "remove");
          });
        }
        this.#pendingReclaims.delete(dir);
        try {
          await this.#reclaim(dir);
        } catch (error) {
          this.#pendingReclaims.add(dir);
          throw error;
        }
      });
    }
  }

  async #collect(): Promise<{ key: string; ref: ObjectRef }[]> {
    const found: { key: string; ref: ObjectRef }[] = [];
    let entries;
    try {
      await this.#requireRoot();
      entries = await readdir(this.#root, { withFileTypes: true });
    } catch (error) {
      throw backendError(error, "list");
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !PHYSICAL_PATTERN.test(entry.name)) continue;
      const ref = await this.#readRefPath(join(this.#root, entry.name, REF_NAME), true);
      if (ref) found.push({ key: ref.key, ref });
    }
    return found;
  }

  async listObjects(
    prefix: string,
    options: { limit: number; offset: number; search?: string | undefined },
  ): Promise<ListedObject[]> {
    type Candidate = { sortKey: string; row: ListedObject };
    const candidates: Candidate[] = [];
    const folders = new Set<string>();
    const search = options.search?.toLowerCase();
    for (const { key, ref } of await this.#collect()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (!rest) continue;
      const end = rest.indexOf("/");
      const name = end < 0 ? rest : rest.slice(0, end);
      if (!name) continue;
      if (search && !name.toLowerCase().includes(search)) continue;
      if (end >= 0) {
        const folderKey = `${prefix}${name}/`;
        if (folders.has(folderKey)) continue;
        folders.add(folderKey);
        candidates.push({
          sortKey: folderKey,
          row: {
            name,
            id: null,
            updated_at: null,
            created_at: null,
            last_accessed_at: null,
            metadata: null,
          },
        });
      } else {
        candidates.push({
          sortKey: key,
          row: {
            name,
            id: stableId(key),
            updated_at: ref.updatedAt,
            created_at: ref.createdAt,
            last_accessed_at: null,
            metadata: {
              size: ref.size,
              contentType: ref.contentType,
              ...(ref.cacheControl ? { cacheControl: ref.cacheControl } : {}),
              etag: ref.etag,
            },
          },
        });
      }
    }
    candidates.sort((a, b) => compareKeys(a.sortKey, b.sortKey));
    return candidates.slice(options.offset, options.offset + options.limit).map((c) => c.row);
  }
}
