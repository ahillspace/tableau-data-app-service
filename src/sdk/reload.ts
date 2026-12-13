const DATABASE = "tdas.restore.v1";

/** Private, best-effort reload proof. The browser owns origin, tab and partition isolation. */
export class ReloadProof {
  readonly #window: Window | undefined;
  readonly #scope: string;
  #record: string | undefined;

  constructor(window: Window | undefined, origin: string, appId: string) {
    this.#window = window;
    this.#scope = JSON.stringify([DATABASE, origin, appId]);
  }

  #storage(): Storage | undefined {
    const w = this.#window;
    // Window.origin reflects an opaque sandbox even when location.href is HTTPS.
    return w?.origin && w.origin !== "null" ? w.sessionStorage : undefined;
  }

  remove(record = this.#record): void {
    try {
      const storage = this.#storage();
      if (storage?.getItem(this.#scope) === record) storage?.removeItem(this.#scope);
    } catch {
      // Persistence is optional, including when storage access itself is denied.
    }
  }

  /** Loads a proof or replaces it with a validated interactive token, within one second. */
  async exchange(current: () => boolean, token?: string): Promise<string | undefined> {
    let active = true;
    let pending: string | undefined;
    let database: IDBDatabase | undefined;
    let transaction: IDBTransaction | undefined;
    let timer: ReturnType<typeof setTimeout> | number | undefined;
    const valid = () => active && current();
    if (token) this.#record = undefined;
    try {
      const storage = this.#storage();
      if (!storage) return;
      const w = this.#window as Window;
      if (token) storage.removeItem(this.#scope);
      const cryptography = w.crypto;
      const record = token
        ? JSON.stringify([Array.from(cryptography.getRandomValues(new Uint8Array(12)))])
        : storage.getItem(this.#scope);
      if (!record) return;
      if (token) {
        // The IV reserves the selection across Service instances and SDK module copies.
        this.#record = pending = record;
        storage.setItem(this.#scope, record);
      }
      const work = async () => {
        const subtle = cryptography.subtle;
        database = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = w.indexedDB.open(DATABASE, 1);
          request.onupgradeneeded = () => {
            if (valid()) request.result.createObjectStore("key");
            else request.transaction?.abort();
          };
          request.onerror = request.onblocked = reject;
          request.onsuccess = () => {
            if (valid()) resolve(request.result);
            else {
              request.result.close();
              reject();
            }
          };
        });
        const candidate = !token
          ? undefined
          : await subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
              "encrypt",
              "decrypt",
            ]);
        if (!valid()) return;
        const key = await new Promise<CryptoKey | undefined>((resolve, reject) => {
          const tx = (database as IDBDatabase).transaction(
            "key",
            candidate ? "readwrite" : "readonly",
          );
          transaction = tx;
          const store = tx.objectStore("key");
          const request = store.get(0);
          request.onsuccess = () => {
            if (!valid()) return tx.abort();
            // Read and conditional insert share a transaction across concurrent first saves.
            try {
              if (!request.result && candidate) store.add(candidate, 0);
            } catch {
              tx.abort();
            }
          };
          tx.oncomplete = () => resolve((request.result as CryptoKey | undefined) ?? candidate);
          tx.onabort = tx.onerror = reject;
        });
        if (!key || key.extractable || !valid()) return;
        const encoder = new TextEncoder();
        const [iv, ciphertext] = JSON.parse(record) as [number[], number[]];
        if (iv?.length !== 12) return;
        const parameters = {
          name: "AES-GCM",
          iv: new Uint8Array(iv),
          additionalData: encoder.encode(this.#scope),
        };
        const result = await subtle[token ? "encrypt" : "decrypt"](
          parameters,
          key,
          token ? encoder.encode(token) : new Uint8Array(ciphertext),
        );
        const value = token
          ? JSON.stringify([iv, Array.from(new Uint8Array(result))])
          : new TextDecoder().decode(result);
        if (!valid() || !value || storage.getItem(this.#scope) !== record) return;
        if (token) storage.setItem(this.#scope, value);
        this.#record = token ? value : record;
        return token ?? value;
      };
      return await Promise.race([
        work(),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(resolve, 1_000);
        }),
      ]);
    } catch {
      // Storage and cryptography failures leave interactive and in-memory sign-in available.
    } finally {
      active = false;
      // A failed or superseded save may remove its marker, never a later selection.
      if (pending) this.remove(pending);
      clearTimeout(timer);
      try {
        transaction?.abort();
      } catch {
        /* Already completed. */
      }
      database?.close();
    }
  }
}
