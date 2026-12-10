import assert from "node:assert/strict";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { PassThrough } from "node:stream";
import { after, before, describe, test } from "node:test";
import { ServiceError } from "../src/platform/errors.ts";
import { classifyAddress, Outbound, type Resolver } from "../src/platform/outbound.ts";
import { loopback, readBody, type StandIn, standIn, testCa } from "./support/https.ts";

const timeouts = { connectTimeoutMs: 2000, headersTimeoutMs: 2000, idleTimeoutMs: 2000 };

async function drain(body: NodeJS.ReadableStream): Promise<string> {
  let out = "";
  for await (const chunk of body) out += chunk.toString();
  return out;
}

async function refusal(promise: Promise<unknown>): Promise<ServiceError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ServiceError, `expected ServiceError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected a refusal");
}

describe("outbound HTTPS", () => {
  let server: StandIn;
  let hits = 0;
  before(async () => {
    server = await standIn((req, res) => {
      hits++;
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "https://elsewhere.example/" });
        res.end();
      } else if (req.url === "/big-headers") {
        res.writeHead(200, { "x-big": "a".repeat(512 * 1024) });
        res.end("ok");
      } else if (req.url === "/drop") {
        req.socket.destroy();
      } else if (req.url === "/slow") {
        setTimeout(() => res.end("late"), 1500).unref();
      } else {
        res.writeHead(200, { connection: "close", "x-seen-host": String(req.headers.host) });
        res.end("ok");
      }
    });
  });
  after(() => server.close());

  test("an adapter can discard a successful TLS response body after rejecting its report metadata", async () => {
    const outbound = new Outbound({ ...timeouts, extraCa: [testCa()], resolver: loopback });
    try {
      const response = await outbound.request(new URL(server.origin + "/discard"), {
        method: "GET",
        headers: [],
        privateHosts: true,
      });
      const closed = new Promise<void>((resolve) => response.body.once("close", resolve));
      response.body.destroy();
      await closed;
    } finally {
      await outbound.close();
    }
  });

  test("classifies addresses", () => {
    assert.equal(classifyAddress("8.8.8.8"), "allowed");
    assert.equal(classifyAddress("127.0.0.1"), "private");
    assert.equal(classifyAddress("10.1.2.3"), "private");
    assert.equal(classifyAddress("fd12::1"), "private");
    assert.equal(classifyAddress("fe80::1"), "private");
    assert.equal(classifyAddress("224.0.0.1"), "private");
    assert.equal(classifyAddress("::ffff:127.0.0.1"), "private");
    assert.equal(classifyAddress("169.254.169.254"), "metadata");
    assert.equal(classifyAddress("::ffff:169.254.169.254"), "metadata");
    assert.equal(classifyAddress("fd00:ec2::254"), "metadata");
  });

  test("V18 refuses loopback without privateHosts at socket time", async () => {
    const outbound = new Outbound({ ...timeouts, extraCa: [testCa()], resolver: loopback });
    try {
      const error = await refusal(
        outbound.request(new URL(`${server.origin}/`), {
          method: "GET",
          headers: [],
          privateHosts: false,
        }),
      );
      assert.equal(error.code, "destination-refused");
      assert.equal(error.upstream, "not-sent");
      assert.match(error.message, /localhost/);
      assert.doesNotMatch(error.message, /127\.0\.0\.1/);
    } finally {
      await outbound.close();
    }
  });

  test("V18 refuses metadata addresses even with privateHosts, including after a DNS change", async () => {
    let answer = "127.0.0.1";
    const resolver: Resolver = async () => [{ address: answer, family: 4 }];
    const outbound = new Outbound({ ...timeouts, extraCa: [testCa()], resolver });
    try {
      const first = await outbound.request(new URL(`${server.origin}/`), {
        method: "GET",
        headers: [],
        privateHosts: true,
      });
      assert.equal(first.status, 200);
      assert.equal(await drain(first.body), "ok");
      answer = "169.254.169.254";
      const error = await refusal(
        outbound.request(new URL(`${server.origin}/`), {
          method: "GET",
          headers: [],
          privateHosts: true,
        }),
      );
      assert.equal(error.code, "destination-refused");
      const literal = await refusal(
        outbound.request(new URL("https://169.254.169.254/latest"), {
          method: "GET",
          headers: [],
          privateHosts: true,
        }),
      );
      assert.equal(literal.code, "destination-refused");
    } finally {
      await outbound.close();
    }
  });

  test("V18 refuses plain HTTP", async () => {
    const outbound = new Outbound(timeouts);
    try {
      const error = await refusal(
        outbound.request(new URL("http://example.com/"), {
          method: "GET",
          headers: [],
          privateHosts: false,
        }),
      );
      assert.equal(error.code, "destination-refused");
    } finally {
      await outbound.close();
    }
  });

  test("TLS is verified against trust anchors and hostnames", async () => {
    const untrusted = new Outbound({ ...timeouts, resolver: loopback });
    const mismatched = new Outbound({
      ...timeouts,
      extraCa: [testCa()],
      resolver: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    try {
      const a = await refusal(
        untrusted.request(new URL(`${server.origin}/`), {
          method: "GET",
          headers: [],
          privateHosts: true,
        }),
      );
      assert.equal(a.code, "upstream-tls-failed");
      const b = await refusal(
        mismatched.request(new URL(`https://wrong-name.test:${server.port}/`), {
          method: "GET",
          headers: [],
          privateHosts: true,
        }),
      );
      assert.equal(b.code, "upstream-tls-failed");
    } finally {
      await untrusted.close();
      await mismatched.close();
    }
  });

  test("redirects are returned, not followed", async () => {
    const outbound = new Outbound({ ...timeouts, extraCa: [testCa()], resolver: loopback });
    try {
      const response = await outbound.request(new URL(`${server.origin}/redirect`), {
        method: "GET",
        headers: [],
        privateHosts: true,
      });
      assert.equal(response.status, 302);
      assert.deepEqual(
        response.headers.find(([name]) => name === "location"),
        ["location", "https://elsewhere.example/"],
      );
      await drain(response.body);
    } finally {
      await outbound.close();
    }
  });

  test("sets no limit of its own on the size of a provider's response headers", async () => {
    const outbound = new Outbound({ ...timeouts, extraCa: [testCa()], resolver: loopback });
    try {
      const response = await outbound.request(new URL(`${server.origin}/big-headers`), {
        method: "GET",
        headers: [],
        privateHosts: true,
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.find(([name]) => name === "x-big")?.[1].length, 512 * 1024);
      await drain(response.body);
    } finally {
      await outbound.close();
    }
  });

  test("V19 never retries and says whether the provider may have received the request", async () => {
    const outbound = new Outbound({
      ...timeouts,
      headersTimeoutMs: 300,
      extraCa: [testCa()],
      resolver: loopback,
    });
    try {
      hits = 0;
      for (const method of ["GET", "POST", "PUT"]) {
        const error = await refusal(
          outbound.request(new URL(`${server.origin}/drop`), {
            method,
            headers: [],
            privateHosts: true,
          }),
        );
        assert.equal(error.code, "upstream-interrupted");
        assert.equal(error.upstream, "may-have-been-sent");
      }
      assert.equal(hits, 3);

      hits = 0;
      const slow = await refusal(
        outbound.request(new URL(`${server.origin}/slow`), {
          method: "GET",
          headers: [],
          privateHosts: true,
        }),
      );
      assert.equal(slow.code, "upstream-timeout");
      assert.equal(slow.upstream, "may-have-been-sent");
      assert.equal(hits, 1);

      const closed = await new Promise<number>((resolve) => {
        const probe = createServer();
        probe.listen(0, "127.0.0.1", () => {
          const port = (probe.address() as { port: number }).port;
          probe.close(() => resolve(port));
        });
      });
      const unreachable = await refusal(
        outbound.request(new URL(`https://localhost:${closed}/`), {
          method: "GET",
          headers: [],
          privateHosts: true,
        }),
      );
      assert.equal(unreachable.code, "upstream-unreachable");
      assert.equal(unreachable.upstream, "not-sent");
    } finally {
      await outbound.close();
    }
  });
});

test("protocol fetch accepts Request method, body and signal with normal init overrides", async () => {
  const seen: Array<{ method: string; body: string; marker: string | undefined }> = [];
  const server = await standIn(async (req, res) => {
    seen.push({
      method: req.method ?? "",
      body: (await readBody(req)).toString(),
      marker: req.headers["x-marker"] as string | undefined,
    });
    res.end("ok");
  });
  const outbound = new Outbound({ ...timeouts, resolver: loopback, extraCa: [testCa()] });
  try {
    const fetch = outbound.fetcher(true);
    const first = new Request(`${server.origin}/normal`, {
      method: "PATCH",
      body: "request-body",
      headers: { "x-marker": "request" },
    });
    await (await fetch(first)).text();
    await (
      await fetch(new Request(`${server.origin}/override`, { method: "POST", body: "old" }), {
        method: "PUT",
        body: "new",
        headers: { "x-marker": "override" },
      })
    ).text();
    const parts = new ReadableStream<Uint8Array>({
      start(producer) {
        for (const part of ["part-1", "part-2", "part-3"])
          producer.enqueue(new TextEncoder().encode(part));
        producer.close();
      },
    });
    await (
      await fetch(
        new Request(`${server.origin}/chunks`, {
          method: "POST",
          body: parts,
          headers: { "x-marker": "chunks" },
          duplex: "half",
        } as RequestInit & { duplex: "half" }),
      )
    ).text();
    const controller = new AbortController();
    controller.abort(new Error("fixture cancelled"));
    await assert.rejects(
      fetch(new Request(`${server.origin}/cancelled`, { signal: controller.signal })),
      /fixture cancelled/,
    );
    assert.deepEqual(seen, [
      { method: "PATCH", body: "request-body", marker: "request" },
      { method: "PUT", body: "new", marker: "override" },
      { method: "POST", body: "part-1part-2part-3", marker: "chunks" },
    ]);
  } finally {
    await outbound.close();
    await server.close();
  }
});

test("protocol fetch aborts while an ordinary delayed request producer remains open", async () => {
  let hits = 0;
  const server = await standIn((_req, res) => {
    hits++;
    res.end("unused");
  });
  const outbound = new Outbound({ ...timeouts, resolver: loopback, extraCa: [testCa()] });
  let pulled!: () => void;
  const waiting = new Promise<void>((resolve) => {
    pulled = resolve;
  });
  let cancelled: unknown;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1]));
    },
    pull() {
      pulled();
      return new Promise<void>(() => {});
    },
    cancel(reason) {
      cancelled = reason;
      return new Promise<void>(() => {});
    },
  });
  const controller = new AbortController();
  const reason = new Error("ordinary producer cancelled");
  let timer: NodeJS.Timeout | undefined;
  try {
    const input = new Request(`${server.origin}/delayed`, {
      method: "POST",
      body: stream,
      signal: controller.signal,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const result = outbound.fetcher(true)(input);
    await waiting;
    controller.abort(reason);
    const bound = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("abort waited for producer")), 1000);
    });
    await assert.rejects(Promise.race([result, bound]), (error: unknown) => error === reason);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(cancelled, reason);
    assert.equal(hits, 0);
  } finally {
    clearTimeout(timer);
    await outbound.close();
    await server.close();
  }
});

test("scoped protocol fetch combines owner cancellation with each normalized request signal", async () => {
  let started!: () => void;
  const incoming = new Promise<void>((resolve) => {
    started = resolve;
  });
  let hits = 0;
  const server = await standIn((_req, res) => {
    hits++;
    started();
    res.flushHeaders();
  });
  const outbound = new Outbound({ ...timeouts, resolver: loopback, extraCa: [testCa()] });
  try {
    const owner = new AbortController();
    const fetch = outbound.fetcher(true, owner.signal);
    const request = new AbortController();
    const requestReason = new Error("request cancelled");
    request.abort(requestReason);
    await assert.rejects(
      fetch(new Request(`${server.origin}/request`, { signal: request.signal })),
      (error: unknown) => error === requestReason,
    );
    assert.equal(hits, 0);

    const active = fetch(`${server.origin}/owner`);
    await incoming;
    const reason = new Error("owner cancelled");
    owner.abort(reason);
    await assert.rejects(active, (error: unknown) => error === reason);
    await assert.rejects(fetch(`${server.origin}/after`), (error: unknown) => error === reason);
    assert.equal(hits, 1);
  } finally {
    await outbound.close();
    await server.close();
  }
});

test("scoped protocol fetch cancels body preparation without a caller-supplied signal", async () => {
  const outbound = new Outbound(timeouts);
  const owner = new AbortController();
  let pulled!: () => void;
  const preparing = new Promise<void>((resolve) => {
    pulled = resolve;
  });
  let cancelled: unknown;
  const stream = new ReadableStream<Uint8Array>({
    pull() {
      pulled();
      return new Promise<void>(() => {});
    },
    cancel(reason) {
      cancelled = reason;
      return new Promise<void>(() => {});
    },
  });
  try {
    const active = outbound.fetcher(
      false,
      owner.signal,
    )(
      new Request("https://example.com/body", {
        method: "POST",
        body: stream,
        duplex: "half",
      } as RequestInit & { duplex: "half" }),
    );
    await preparing;
    const reason = new Error("attempt ended");
    owner.abort(reason);
    await assert.rejects(active, (error: unknown) => error === reason);
    assert.equal(cancelled, reason);
  } finally {
    await outbound.close();
  }
});

test("protocol fetch retains native framing for FormData and populated Request bodies", async () => {
  const seen: Array<{ length: number; content: string }> = [];
  const server = await standIn(async (request, response) => {
    if (!request.headers["content-length"]) {
      response.writeHead(411).end("length required");
      return;
    }
    const content = (await readBody(request)).toString();
    seen.push({ length: Number(request.headers["content-length"]), content });
    response.end("ok");
  });
  const outbound = new Outbound({ ...timeouts, resolver: loopback, extraCa: [testCa()] });
  const text = "a".repeat(200_000);
  const form = new FormData();
  form.set("value", text);
  try {
    const fetch = outbound.fetcher(true);
    assert.equal(
      (await fetch(`${server.origin}/form`, { method: "POST", body: form })).status,
      200,
    );
    assert.equal(seen[0]?.length, Buffer.byteLength(seen[0]?.content ?? ""));
    assert.ok(seen[0]?.content.includes(text));
    assert.equal(
      (await fetch(new Request(`${server.origin}/request`, { method: "POST", body: text }))).status,
      200,
    );
    assert.deepEqual(seen[1], { length: text.length, content: text });
  } finally {
    await outbound.close();
    await server.close();
  }
});

test("protocol fetch reads stateful body inputs only during native normalization", async () => {
  const seen: string[] = [];
  const server = await standIn(async (request, response) => {
    try {
      seen.push((await readBody(request)).toString());
      response.end("ok");
    } catch {}
  });
  const outbound = new Outbound({ ...timeouts, resolver: loopback, extraCa: [testCa()] });
  let bodyReads = 0;
  let serializations = 0;
  class StatefulParams extends URLSearchParams {
    override toString(): string {
      serializations++;
      return `value=${"a".repeat(serializations * 1000)}`;
    }
  }
  try {
    const fetch = outbound.fetcher(true);
    const response = await fetch(`${server.origin}/getter`, {
      method: "POST",
      get body() {
        bodyReads++;
        return "a".repeat(bodyReads * 1000);
      },
    });
    assert.equal(response.status, 200);
    assert.equal(bodyReads, 1);
    assert.equal(seen[0], "a".repeat(1000));
    assert.equal(
      (await fetch(`${server.origin}/parameters`, { method: "POST", body: new StatefulParams() }))
        .status,
      200,
    );
    assert.equal(serializations, 1);
    assert.equal(seen[1], `value=${"a".repeat(1000)}`);
  } finally {
    await outbound.close();
    await server.close();
  }
});

test("connector tries another approved address before sending once", async () => {
  let hits = 0;
  const server = await standIn((_req, res) => {
    hits++;
    res.end("ok");
  });
  const outbound = new Outbound({
    ...timeouts,
    extraCa: [testCa()],
    resolver: async () => [
      { address: "::1", family: 6 },
      { address: "127.0.0.1", family: 4 },
    ],
  });
  try {
    const response = await outbound.request(new URL(server.origin), {
      method: "POST",
      headers: [],
      privateHosts: true,
    });
    assert.equal(await drain(response.body), "ok");
    assert.equal(hits, 1);
  } finally {
    await outbound.close();
    await server.close();
  }
});

test("stalled uploads leave caller-owned input alive for its HTTP error response", async () => {
  const server = await standIn((_req, _res) => {});
  const outbound = new Outbound({
    ...timeouts,
    idleTimeoutMs: 50,
    extraCa: [testCa()],
    resolver: loopback,
  });
  const source = new PassThrough();
  try {
    const error = await refusal(
      outbound.request(new URL(server.origin), {
        method: "POST",
        headers: [],
        body: source,
        privateHosts: true,
      }),
    );
    assert.equal(error.code, "upstream-timeout");
    assert.equal(source.destroyed, false);
    assert.equal(source.listenerCount("data"), 0);
  } finally {
    source.destroy();
    await outbound.close();
    await server.close();
  }
});

test("a stalled IncomingMessage still receives the timeout response", async () => {
  const upstream = await standIn((_req, _res) => {});
  const outbound = new Outbound({
    ...timeouts,
    idleTimeoutMs: 50,
    extraCa: [testCa()],
    resolver: loopback,
  });
  const service = createHttpServer(async (req, res) => {
    const error = await refusal(
      outbound.request(new URL(upstream.origin), {
        method: "POST",
        headers: [],
        body: req,
        privateHosts: true,
      }),
    );
    res.setHeader("connection", "close");
    res.writeHead(error.status);
    res.end(JSON.stringify(error.toBody()));
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  const port = (service.address() as { port: number }).port;
  try {
    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = httpRequest(
        { hostname: "127.0.0.1", port, method: "POST", headers: { "content-length": "100" } },
        async (reply) => {
          resolve({ status: reply.statusCode!, body: await drain(reply) });
        },
      );
      request.on("error", reject);
      request.write("partial");
    });
    assert.equal(response.status, 504);
    assert.equal(JSON.parse(response.body).error.code, "upstream-timeout");
  } finally {
    service.closeAllConnections();
    await new Promise<void>((resolve) => service.close(() => resolve()));
    await outbound.close();
    await upstream.close();
  }
});
