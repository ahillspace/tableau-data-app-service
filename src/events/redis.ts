import { createHash, randomUUID } from "node:crypto";
import type { RedisClientType } from "redis";
import type { Log } from "../platform/log.ts";
import type { EventBus, LossReason, ServiceEvent } from "./types.ts";

export function eventChannel(publicOrigin: string): string {
  const installation = new URL(publicOrigin).origin;
  return `tableau-data-app-service:events:v1:${createHash("sha256").update(installation).digest("hex")}`;
}
const COMMAND_TIMEOUT_MS = 5_000;
const SUBSCRIBE_RETRY_MS = 1_000;
const LOSS_RETRY_MS = 1_000;

// No business fields: older replicas discard this at their subscription predicate.
type LossNotice = { control: "publication-loss"; source: string };

/**
 * Redis publish and subscribe fan-out. The `redis` module is imported only when this bus starts,
 * so an installation with events off never loads it or opens a connection.
 */
export class RedisEventBus implements EventBus {
  readonly #url: string;
  readonly #channel: string;
  readonly #log: Log;
  #publisher: RedisClientType | undefined;
  #subscriber: RedisClientType | undefined;
  #subscribed = false;
  #subscribing: Promise<void> | undefined;
  #subscribeRetry: NodeJS.Timeout | undefined;
  #wasReady = false;
  readonly #source = randomUUID();
  #pendingLoss = false;
  #notifyingLoss = false;
  #lossRetry: NodeJS.Timeout | undefined;
  #handlers: { onEvent(event: ServiceEvent): void; onLoss(reason: LossReason): void } | undefined;

  constructor(options: { url: string; publicOrigin: string; log: Log }) {
    this.#url = options.url;
    this.#channel = eventChannel(options.publicOrigin);
    this.#log = options.log;
  }

  get ready(): boolean {
    return (
      this.#subscribed && Boolean(this.#subscriber?.isReady) && Boolean(this.#publisher?.isReady)
    );
  }

  async start(handlers: {
    onEvent(event: ServiceEvent): void;
    onLoss(reason: LossReason): void;
  }): Promise<void> {
    this.#handlers = handlers;
    const { createClient } = await import("redis");
    const make = () =>
      createClient({
        url: this.#url,
        disableOfflineQueue: true,
        socket: {
          connectTimeout: COMMAND_TIMEOUT_MS,
          reconnectStrategy: (retries: number) => Math.min(2_000, 100 * 2 ** Math.min(retries, 4)),
        },
      }) as RedisClientType;
    this.#publisher = make();
    this.#subscriber = make();
    for (const client of [this.#publisher, this.#subscriber]) {
      client.on("connect", () => {
        // A TCP attempt can finish after close(), before destroy() could reach its socket.
        if (!this.#handlers) client.destroy();
      });
      client.on("error", (error: unknown) => {
        this.#log.warn("redis error", { error });
        this.#changed();
      });
      client.on("end", () => this.#changed());
      client.on("ready", () => {
        // node-redis resubscribes after a reconnect; this covers a subscribe that never succeeded.
        void this.#subscribe();
        this.#changed();
        this.#reportLoss();
      });
    }
    // connect() keeps retrying while Redis is unreachable, so startup does not wait for it: the
    // ready handlers subscribe and report readiness, and events resume whenever Redis is back.
    for (const client of [this.#publisher, this.#subscriber])
      client.connect().catch((error: unknown) => this.#log.warn("redis connect failed", { error }));
  }

  /** Single-flight: both clients report ready, and a second listener would duplicate events. */
  async #subscribe(): Promise<void> {
    if (!this.#handlers || this.#subscribed || !this.#subscriber?.isReady) return;
    clearTimeout(this.#subscribeRetry);
    this.#subscribeRetry = undefined;
    this.#subscribing ??= this.#listen()
      .catch((error: unknown) => {
        this.#log.warn("redis subscribe failed", { error });
        if (!this.#handlers) return;
        // A rejected command need not disconnect Redis, so no new ready event may arrive.
        this.#subscribeRetry = setTimeout(() => {
          this.#subscribeRetry = undefined;
          void this.#subscribe();
        }, SUBSCRIBE_RETRY_MS);
        this.#subscribeRetry.unref();
      })
      .finally(() => {
        this.#subscribing = undefined;
        this.#changed();
      });
    await this.#subscribing;
  }

  async #listen(): Promise<void> {
    const subscriber = this.#subscriber;
    if (!subscriber) return;
    await subscriber.subscribe(this.#channel, (message) => {
      let event: ServiceEvent | LossNotice;
      try {
        event = JSON.parse(message) as ServiceEvent | LossNotice;
      } catch {
        this.#log.warn("redis event unreadable");
        return;
      }
      if ("control" in event && event.control === "publication-loss") {
        if (event.source !== this.#source) this.#handlers?.onLoss("fan-out-unavailable");
        return;
      }
      this.#handlers?.onEvent(event as ServiceEvent);
    });
    if (this.#handlers && this.#subscriber === subscriber) this.#subscribed = true;
  }

  /** Reports loss on every transition: down means fan-out stopped, up means events may have been missed. */
  #changed(): void {
    const ready = this.ready;
    if (ready === this.#wasReady) return;
    this.#wasReady = ready;
    this.#log.info(ready ? "event fan-out ready" : "event fan-out unavailable");
    this.#handlers?.onLoss(ready ? "fan-out-reconnected" : "fan-out-unavailable");
  }

  #retryLoss(): void {
    if (!this.#handlers || this.#lossRetry) return;
    this.#lossRetry = setTimeout(() => {
      this.#lossRetry = undefined;
      this.#reportLoss();
    }, LOSS_RETRY_MS);
    this.#lossRetry.unref();
  }

  /** One coalesced notice, retried independently of business publications. */
  #reportLoss(): void {
    const publisher = this.#publisher;
    if (
      !this.#handlers ||
      !this.#pendingLoss ||
      !publisher?.isReady ||
      this.#notifyingLoss ||
      this.#lossRetry
    )
      return;
    this.#pendingLoss = false;
    this.#notifyingLoss = true;
    const notice: LossNotice = { control: "publication-loss", source: this.#source };
    void this.#send(notice)
      .catch((error: unknown) => {
        this.#log.warn("redis loss notice failed", { error });
        if (this.#handlers) this.#pendingLoss = true;
      })
      .finally(() => {
        this.#notifyingLoss = false;
        if (this.#pendingLoss) this.#retryLoss();
      });
  }

  /** Bound the response wait too: node-redis's command timeout only covers unsent commands. */
  async #send(message: ServiceEvent | LossNotice): Promise<void> {
    const publisher = this.#publisher;
    if (!publisher?.isReady) throw new Error("event fan-out is unavailable");
    const timeout = setTimeout(() => {
      this.#log.warn("redis publication timed out");
      // Reject every in-flight command and discard late replies before reconnecting.
      publisher.destroy();
      if (this.#handlers)
        publisher
          .connect()
          .catch((error: unknown) => this.#log.warn("redis connect failed", { error }));
    }, COMMAND_TIMEOUT_MS);
    timeout.unref();
    try {
      await publisher.publish(this.#channel, JSON.stringify(message));
    } finally {
      clearTimeout(timeout);
    }
  }

  async publish(event: ServiceEvent): Promise<void> {
    try {
      await this.#send(event);
    } catch (error) {
      this.#pendingLoss = true;
      this.#retryLoss();
      throw error;
    }
  }

  async close(): Promise<void> {
    this.#handlers = undefined;
    this.#pendingLoss = false;
    clearTimeout(this.#lossRetry);
    this.#lossRetry = undefined;
    clearTimeout(this.#subscribeRetry);
    this.#subscribeRetry = undefined;
    // Fan-out is lossy; shutdown discards pending commands instead of awaiting Redis replies.
    for (const client of [this.#publisher, this.#subscriber]) client?.destroy();
    this.#publisher = undefined;
    this.#subscriber = undefined;
    this.#subscribed = false;
  }
}
