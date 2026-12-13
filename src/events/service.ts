import type { ConnectionService } from "../connections/service.ts";
import { signInRequired } from "../identity/sessions.ts";
import type { Principal } from "../identity/types.ts";
import type { Clock } from "../platform/clock.ts";
import { invalid, notFound, ServiceError } from "../platform/errors.ts";
import type { Log } from "../platform/log.ts";
import type { EventBus, LossReason, ServiceEvent } from "./types.ts";
import { verifyDelivery } from "./verification.ts";

/** Events a slow client may have queued before the oldest are dropped. */
export const STREAM_BUFFER = 256;
/** Pending deliveries before per-stream fan-out, excluding the one currently being checked. */
export const FANOUT_BUFFER = 256;
const HEARTBEAT_MS = 25_000;
const RECHECK_MS = 30_000;
const MAX_DEFINITIONS = 50;

/** Where a stream writes: an SSE response, or a test double. */
export type StreamSink = {
  /** Returns false when the sink is full; `drain` fires when it can take more. */
  write(chunk: string): boolean;
  onDrain(listener: () => void): void;
  end(): void;
};

function frame(name: string, data: unknown, id?: string): string {
  return `${id && !/[\r\n\0]/.test(id) ? `id: ${id}\n` : ""}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

class Stream {
  readonly principal: Principal;
  readonly definitions: ReadonlySet<string>;
  readonly #sink: StreamSink;
  readonly #queue: string[] = [];
  #blocked = false;
  #lost: LossReason | undefined;
  #closed = false;
  readonly #onClose: () => void;
  readonly #clock: Clock;
  readonly #sessionUntil: EventsOptions["sessionUntil"];
  #deadline = 0;
  #timer: NodeJS.Timeout | undefined;

  constructor(
    principal: Principal,
    definitions: Set<string>,
    sink: StreamSink,
    clock: Clock,
    sessionUntil: EventsOptions["sessionUntil"],
    until: Date,
    onClose: () => void,
  ) {
    this.principal = principal;
    this.definitions = definitions;
    this.#sink = sink;
    this.#onClose = onClose;
    this.#clock = clock;
    this.#sessionUntil = sessionUntil;
    this.#schedule(until);
    sink.onDrain(() => {
      this.#blocked = false;
      this.#flush();
    });
  }

  // Each stream renews independently, so one slow membership lookup cannot stall fan-out.
  #schedule(until: Date): void {
    this.#deadline = Math.min(this.principal.expiresAt.getTime(), until.getTime());
    const delay = Math.min(RECHECK_MS, this.#deadline - this.#clock.now().getTime());
    this.#timer = setTimeout(() => void this.#renew(), delay);
    this.#timer.unref();
  }

  async #renew(): Promise<void> {
    if (this.#closed) return;
    this.#deadline = 0;
    const until = await this.#sessionUntil(this.principal).catch(() => undefined);
    if (this.#closed) return;
    const now = this.#clock.now();
    if (this.principal.expiresAt <= now) return this.close("session-expired");
    if (!until || until <= now) return this.close("session-ended");
    this.#schedule(until);
    this.#flush();
  }

  loss(reason: LossReason): void {
    this.#lost ??= reason;
    this.#flush();
  }

  event(serialized: string): void {
    if (this.#queue.length >= STREAM_BUFFER) {
      this.#queue.shift();
      this.#lost ??= "slow-client";
    }
    this.#queue.push(serialized);
    this.#flush();
  }

  heartbeat(): void {
    if (!this.#blocked) this.#write(": keep-alive\n\n");
  }

  #flush(): void {
    // Check at the write boundary, including frames queued before a slow client drained.
    while (!this.#blocked && !this.#closed && this.#clock.now().getTime() < this.#deadline) {
      if (this.#lost) {
        const reason = this.#lost;
        this.#lost = undefined;
        this.#write(frame("possible-loss", { reason }));
        continue;
      }
      const next = this.#queue.shift();
      if (next === undefined) return;
      this.#write(next);
    }
  }

  #write(chunk: string): void {
    if (this.#closed) return;
    if (!this.#sink.write(chunk)) this.#blocked = true;
  }

  close(reason?: string): void {
    if (this.#closed) return;
    if (reason) this.#write(frame("end", { reason }));
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#queue.length = 0;
    this.#sink.end();
    this.#onClose();
  }
}

export type EventsOptions = {
  bus: EventBus;
  connections: ConnectionService;
  clock: Clock;
  log: Log;
  /** Earliest session or admission expiry. An absent session returns undefined. Admission errors propagate. */
  sessionUntil(principal: Principal): Promise<Date | undefined>;
};

/**
 * Live events: verifies provider deliveries, publishes them to the bus, and delivers what the bus
 * carries to this replica's streams. An event reaches a stream subscribed to its definition whose
 * identity's site is in the definition's audience, for shared and personal definitions alike.
 */
export class EventService {
  readonly #bus: EventBus;
  readonly #connections: ConnectionService;
  readonly #clock: Clock;
  readonly #log: Log;
  readonly #sessionUntil: EventsOptions["sessionUntil"];
  readonly #streams = new Set<Stream>();
  #heartbeat: NodeJS.Timeout | undefined;
  /** Deliveries run one at a time so streams see events in the order the bus carried them. */
  readonly #pending: ServiceEvent[] = [];
  #delivering = false;
  #stopping = false;

  constructor(options: EventsOptions) {
    this.#bus = options.bus;
    this.#connections = options.connections;
    this.#clock = options.clock;
    this.#log = options.log;
    this.#sessionUntil = options.sessionUntil;
  }

  get ready(): boolean {
    return this.#bus.ready;
  }

  get streamCount(): number {
    return this.#streams.size;
  }

  async start(): Promise<void> {
    await this.#bus.start({
      onEvent: (event) => {
        if (
          this.#stopping ||
          ![...this.#streams].some((stream) => stream.definitions.has(event.definitionId))
        )
          return;
        if (this.#pending.length >= FANOUT_BUFFER) {
          const dropped = this.#pending.shift();
          for (const stream of this.#streams)
            if (dropped && stream.definitions.has(dropped.definitionId))
              stream.loss("fan-out-overflow");
        }
        this.#pending.push(event);
        void this.#drain();
      },
      onLoss: (reason) => {
        for (const stream of this.#streams) stream.loss(reason);
      },
    });
    this.#heartbeat = setInterval(() => {
      for (const stream of this.#streams) stream.heartbeat();
    }, HEARTBEAT_MS);
    this.#heartbeat.unref();
  }

  /**
   * Ends every open stream with `service-stopping` and refuses new ones. The HTTP server calls this
   * before it closes, because it waits for open responses and a stream never ends on its own.
   */
  closeStreams(): void {
    this.#stopping = true;
    this.#pending.length = 0;
    for (const stream of [...this.#streams]) stream.close("service-stopping");
  }

  async close(): Promise<void> {
    clearInterval(this.#heartbeat);
    this.closeStreams();
    await this.#bus.close();
  }

  /**
   * Opens a stream for definitions the caller's site may use. The stream starts with `possible-loss`
   * because nothing before it is replayed.
   */
  async open(
    principal: Principal,
    definitionIds: string[],
    sink: StreamSink,
  ): Promise<{ close(): void }> {
    if (principal.kind !== "app")
      throw new ServiceError(
        403,
        "app-session-required",
        "Event streams are opened from a Data App session",
      );
    if (this.#stopping)
      throw new ServiceError(503, "service-stopping", "This replica is shutting down; reconnect");
    const ids = [...new Set(definitionIds.filter(Boolean))];
    if (!ids.length) throw invalid([{ path: "definitions", rule: "required" }]);
    if (ids.length > MAX_DEFINITIONS)
      throw invalid([{ path: "definitions", rule: `max-items:${MAX_DEFINITIONS}` }]);
    const current = await this.#connections.definitions.current();
    for (const id of ids) {
      const definition = current.get(id);
      if (!definition) throw notFound("definition-not-found", `No definition ${id}`);
      if (!definition.enabled || definition.retired)
        throw new ServiceError(403, "definition-disabled", `The definition ${id} is disabled`);
      if (!definition.audience.includes(principal.trustedSiteId))
        throw new ServiceError(403, "not-in-audience", `Your Tableau site cannot use ${id}`);
      if (!definition.webhook)
        throw new ServiceError(
          409,
          "events-not-supported",
          `The definition ${id} has no event source`,
        );
    }
    const until = await this.#sessionUntil(principal);
    if (!until || until <= this.#clock.now()) throw signInRequired();
    // Shutdown may have begun while the definitions loaded; the stream is registered only if not.
    if (this.#stopping)
      throw new ServiceError(503, "service-stopping", "This replica is shutting down; reconnect");
    const stream: Stream = new Stream(
      principal,
      new Set(ids),
      sink,
      this.#clock,
      this.#sessionUntil,
      until,
      () => this.#streams.delete(stream),
    );
    this.#streams.add(stream);
    stream.loss("stream-start");
    if (!this.#bus.ready) stream.loss("fan-out-unavailable");
    return { close: () => stream.close() };
  }

  async #drain(): Promise<void> {
    if (this.#delivering) return;
    this.#delivering = true;
    try {
      while (!this.#stopping && this.#pending.length) {
        const event = this.#pending.shift();
        if (!event) continue;
        try {
          await this.#deliver(event);
        } catch (error) {
          this.#log.warn("event not delivered", { eventId: event.id, error });
          for (const stream of this.#streams)
            if (stream.definitions.has(event.definitionId)) stream.loss("fan-out-unavailable");
        }
      }
    } finally {
      this.#delivering = false;
    }
  }

  async #deliver(event: ServiceEvent): Promise<void> {
    const definition = await this.#connections.definitions.get(event.definitionId);
    if (!definition || !definition.enabled || definition.retired) return;
    const now = this.#clock.now().getTime();
    let serialized: string | undefined;
    for (const stream of this.#streams) {
      if (!stream.definitions.has(event.definitionId)) continue;
      if (stream.principal.expiresAt.getTime() <= now) {
        stream.close("session-expired");
        continue;
      }
      if (definition.audience.includes(stream.principal.trustedSiteId))
        stream.event((serialized ??= frame("event", event, event.id)));
    }
  }

  /**
   * Receives a provider delivery. The provider gets its answer as soon as the delivery is verified;
   * publishing happens after, so a slow or unavailable bus never delays the acknowledgment.
   */
  async ingest(
    definitionId: string,
    delivery: {
      headers: Record<string, string | string[] | undefined>;
      rawHeaders?: readonly string[];
      body: Buffer;
      query?: URLSearchParams;
    },
  ): Promise<{
    response: { status: number; contentType?: string; body?: string };
    publish(): Promise<void>;
  }> {
    const { webhook, signingSecret } = await this.#connections.webhookSnapshot(definitionId);
    const now = this.#clock.now();
    const outcome = verifyDelivery(webhook, { ...delivery, now }, signingSecret);
    const events: ServiceEvent[] = outcome.events.map((e) => ({
      id: e.id,
      definitionId,
      type: e.type,
      account: e.account,
      payload: e.payload,
      receivedAt: now.toISOString(),
    }));
    return {
      response: outcome.response,
      publish: async () => {
        for (const event of events) {
          try {
            await this.#bus.publish(event);
          } catch (error) {
            this.#log.warn("event not published", { definitionId, eventId: event.id, error });
            if (this.#bus.ready)
              for (const stream of this.#streams)
                if (stream.definitions.has(definitionId)) stream.loss("fan-out-unavailable");
          }
        }
      },
    };
  }
}
