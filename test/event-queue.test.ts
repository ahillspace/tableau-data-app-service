import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConnectionService } from "../src/connections/service.ts";
import { EventService, FANOUT_BUFFER } from "../src/events/service.ts";
import type { EventBus, ServiceEvent } from "../src/events/types.ts";
import type { Principal } from "../src/identity/types.ts";
import { Log } from "../src/platform/log.ts";

test("pre-fanout admission skips irrelevant metadata and bounds queued ordinary events with loss notification", async () => {
  let emit!: (event: ServiceEvent) => void;
  const bus: EventBus = {
    ready: true,
    start: async (handlers) => {
      emit = handlers.onEvent;
    },
    publish: async () => {},
    close: async () => {},
  };
  let release!: () => void;
  let checking!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    checking = resolve;
  });
  let lookups = 0;
  const definition = {
    id: "ordinary",
    enabled: true,
    retired: false,
    audience: ["site"],
    webhook: {},
  };
  const connections = {
    definitions: {
      current: async () => new Map([["ordinary", definition]]),
      get: async () => {
        lookups++;
        if (lookups === 1) {
          checking();
          await gate;
        }
        return definition;
      },
    },
  } as unknown as ConnectionService;
  const service = new EventService({
    bus,
    connections,
    clock: { now: () => new Date() },
    log: new Log(() => {}),
    sessionUntil: async (principal) => principal.expiresAt,
  });
  const frames: string[] = [];
  await service.start();
  try {
    await service.open(
      { kind: "app", trustedSiteId: "site", expiresAt: new Date(Date.now() + 60_000) } as Principal,
      ["ordinary"],
      {
        write: (frame) => {
          frames.push(frame);
          return true;
        },
        onDrain: () => {},
        end: () => {},
      },
    );
    const event = (id: string, definitionId = "ordinary"): ServiceEvent => ({
      id,
      definitionId,
      type: "fixture",
      account: "fixture",
      payload: null,
      receivedAt: new Date().toISOString(),
    });
    emit(event("irrelevant", "unsubscribed"));
    assert.equal(lookups, 0);
    emit(event("active"));
    await entered;
    // Tiny inert event metadata only: this checks the finite queue boundary without traffic loading.
    for (let i = 0; i <= FANOUT_BUFFER; i++) emit(event(`queued-${i}`));
    assert.ok(frames.some((frame) => frame.includes('"reason":"fan-out-overflow"')));
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const ids = frames
      .filter((frame) => frame.startsWith("id:"))
      .map((frame) => /^id: ([^\n]+)/.exec(frame)?.[1]);
    assert.equal(ids.length, FANOUT_BUFFER + 1);
    assert.equal(ids[0], "active");
    assert.equal(ids.includes("queued-0"), false);
    assert.equal(ids.at(-1), `queued-${FANOUT_BUFFER}`);
  } finally {
    release();
    await service.close();
  }
});
