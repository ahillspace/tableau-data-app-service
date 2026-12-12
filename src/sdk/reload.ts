/** Private, best-effort reload proof. The browser owns origin, tab and partition isolation. */
export class ReloadProof {
  readonly #window: Window | undefined;
  readonly #scope: string;
  #record: string | undefined;

  constructor(window: Window | undefined, origin: string, appId: string) {
    this.#window = window;
    this.#scope = JSON.stringify(["tdas.restore.v1", origin, appId]);
  }

  #storage(): Storage | undefined {
    const w = this.#window;
    // Window.origin reflects an opaque sandbox even when location.href is HTTPS.
    return w?.origin && w.origin !== "null" ? w.sessionStorage : undefined;
  }

  remove(): void {
    try {
      const storage = this.#storage();
      if (storage?.getItem(this.#scope) === this.#record) storage?.removeItem(this.#scope);
    } catch {
      // Persistence is optional, including when storage access itself is denied.
    }
  }

  /** Loads a proof or replaces it with a validated interactive token, within one second. */
  async exchange(current: () => boolean, token?: string): Promise<string | undefined> {
    let active = true;
    let database: IDBDatabase | undefined;
    let transaction: IDBTransaction | undefined;
    let timer: ReturnType<typeof setTimeout> | number | undefined;
    const valid = () => active && current();
    try {
      const storage = this.#storage();
      if (!storage) return;
      const record = !token ? storage.getItem(this.#scope) : undefined;
      if (!token && !record) return;
      if (token) {
        storage.removeItem(this.#scope);
      }
      const work = async () => {
        const w = this.#window as Window;
        database = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = w.indexedDB.open("tdas.restore.v1", 1);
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
          : await w.crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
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
        const [iv, ciphertext] = !token
          ? (JSON.parse(record as string) as [number[], number[]])
          : [Array.from(w.crypto.getRandomValues(new Uint8Array(12))), []];
        if (iv?.length !== 12) return;
        const parameters = {
          name: "AES-GCM",
          iv: new Uint8Array(iv),
          additionalData: encoder.encode(this.#scope),
        };
        const value = !token
          ? new TextDecoder().decode(
              await w.crypto.subtle.decrypt(parameters, key, new Uint8Array(ciphertext)),
            )
          : JSON.stringify([
              iv,
              Array.from(
                new Uint8Array(
                  await w.crypto.subtle.encrypt(parameters, key, encoder.encode(token)),
                ),
              ),
            ]);
        if (!valid() || !value || (!token && storage.getItem(this.#scope) !== record)) return;
        if (token) storage.setItem(this.#scope, value);
        this.#record = record ?? value;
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
