import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/docker-hub.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { dockerHubProvider } from "../src/extensions/docker-hub/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { ServiceError } from "../src/platform/errors.ts";

const repository = {
  name: "alpine",
  namespace: "library",
  is_private: false,
  pull_count: 12586998450,
  star_count: 100,
  status: 1,
  last_updated: "2026-11-24T00:00:00Z",
  description: "Public image",
  full_description: "secret HTML",
  permissions: { admin: true },
  source: { url: "https://user:secret@example.invalid" },
};
const tag = {
  id: 170608,
  name: "latest",
  repository: 160398,
  full_size: 3853673,
  digest: `sha256:${"a".repeat(64)}`,
  images: [
    {
      architecture: "amd64",
      os: "linux",
      variant: null,
      digest: `sha256:${"b".repeat(64)}`,
      size: 3853673,
      status: "active",
      download_url: "https://secret.invalid",
    },
  ],
  creator: 7,
  last_updater_username: "secret-user",
};
const op = (name: string) =>
  dockerHubProvider.operations.find((entry) => entry.name === `docker-hub.${name}`)!;
async function run(
  name: string,
  input: unknown,
  body: unknown,
  captures: ProviderRequest[] = [],
  status = 200,
) {
  const operation = op(name);
  let calls = 0;
  try {
    return await operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse({ namespace: "library" }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          calls++;
          captures.push(request);
          return {
            status,
            headers: [["retry-after", "9"]],
            body: Readable.from([JSON.stringify(body)]),
          };
        },
      },
    });
  } finally {
    assert.equal(calls, 1);
  }
}
test("Docker Hub anonymous template and four typed contracts do not accept credential or URL inputs", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [dockerHubProvider] });
  assert.equal(dockerHubProvider.operations.length, 4);
  for (const operation of dockerHubProvider.operations) {
    operation.input.parse(operation.example);
    assert.equal(operation.requirements?.connection, false);
    assert.deepEqual(operation.requirements?.authentication, ["none"]);
    for (const value of ["../private", "user:secret", "a/b", "https://evil.invalid"])
      assert.equal(operation.options.safeParse({ namespace: value }).success, false);
    assert.equal(
      operation.input.safeParse({ ...(operation.example as object), token: "secret" }).success,
      false,
    );
  }
});
test("public repository calls use exact modern namespace paths and omit credentials", async () => {
  const captures: ProviderRequest[] = [];
  const result = (await run(
    "repositories.get",
    { repository: "alpine" },
    repository,
    captures,
  )) as typeof repository;
  assert.equal(result.pull_count, 12586998450);
  assert.equal(result.namespace, "library");
  assert.ok(!JSON.stringify(result).includes("secret"));
  assert.deepEqual(captures[0], {
    host: "https://hub.docker.com",
    path: "/v2/namespaces/library/repositories/alpine",
    method: "GET",
    credentials: "omit",
    headers: [["accept", "application/json"]],
  });
  await assert.rejects(
    run("repositories.get", { repository: "alpine" }, { ...repository, is_private: true }),
  );
  await assert.rejects(
    run("repositories.get", { repository: "alpine" }, { ...repository, namespace: "other" }),
  );
});
test("public tag metadata preserves multi-platform identity/digests/bytes without image downloads or user identities", async () => {
  const captures: ProviderRequest[] = [];
  const result = (await run(
    "tags.get",
    { repository: "alpine", tag: "latest" },
    tag,
    captures,
  )) as typeof tag;
  assert.equal(result.images[0]?.architecture, "amd64");
  assert.equal(result.images[0]?.size, 3853673);
  assert.equal(result.digest, tag.digest);
  assert.ok(!JSON.stringify(result).includes("secret"));
  assert.equal(captures[0]?.path, "/v2/namespaces/library/repositories/alpine/tags/latest");
  await assert.rejects(run("tags.get", { repository: "alpine", tag: "other" }, tag));
});
test("pagination converts same-resource next URLs to page numbers and never follows arbitrary links", async () => {
  for (const [name, input, path, entry] of [
    ["repositories.list", {}, "/v2/namespaces/library/repositories", repository],
    ["tags.list", { repository: "alpine" }, "/v2/namespaces/library/repositories/alpine/tags", tag],
  ] as const) {
    const body = {
      count: 232,
      next: `https://hub.docker.com${path}?page=2&page_size=25`,
      previous: "https://secret.invalid",
      results: [entry],
    };
    const result = (await run(name, input, body)) as { nextPage: number };
    assert.equal(result.nextPage, 2);
    assert.ok(!JSON.stringify(result).includes("https://"));
    for (const next of [
      `https://evil.invalid${path}?page=2&page_size=25`,
      `https://hub.docker.com${path}?page=1&page_size=25`,
      `https://hub.docker.com${path}?page=2&page_size=10`,
      `https://hub.docker.com${path}?page=2&page_size=25&token=secret`,
      `https://hub.docker.com${path}/other?page=2&page_size=25`,
    ])
      await assert.rejects(run(name, input, { ...body, next }));
    assert.equal(
      ((await run(name, input, { count: 0, next: null, results: [] })) as { nextPage: null })
        .nextPage,
      null,
    );
  }
});
test("Docker Hub authentication, missing resources and throttling fail without login, replay or raw error data", async () => {
  for (const status of [401, 403, 404, 429])
    await assert.rejects(
      run("tags.list", { repository: "alpine" }, { detail: "secret" }, [], status),
      (error) =>
        error instanceof ServiceError &&
        error.upstreamStatus === status &&
        !error.message.includes("secret") &&
        (status !== 429 || error.retryAfterSeconds === 9),
    );
});
