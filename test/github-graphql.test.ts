import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { githubGraphqlOperations } from "../src/extensions/github/graphql.ts";

const options = {
  owner: "octocat",
  ownerType: "organization",
  projectNumber: 7,
  fieldNames: ["Status"],
};
async function run(name: string, body: unknown, input = {}, status = 200) {
  const op = githubGraphqlOperations.find((o) => o.name === `github.${name}`)!;
  return op.run({
    input: op.input.parse(input),
    options: op.options!.parse(options),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        assert.equal(r.host, "https://api.github.com");
        assert.equal(r.path, "/graphql");
        assert.equal(r.method, "POST");
        assert.equal(
          r.headers?.some(([k]) => k === "x-github-api-version"),
          false,
        );
        const wire = JSON.parse(r.body as string);
        assert.equal(wire.variables.owner, "octocat");
        assert.equal(wire.variables.number, 7);
        assert.match(wire.query, /^query /);
        return { status, headers: [], body: Readable.from([JSON.stringify(body)]) };
      },
    },
  });
}
test("GitHub GraphQL preserves bounded selected values and unavailable content", async () => {
  const result = await run("projects-v2.items", {
    data: {
      owner: {
        projectV2: {
          id: "P",
          number: 7,
          items: {
            nodes: [
              {
                id: "I",
                type: "ISSUE",
                isArchived: false,
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
                content: null,
                field0: {
                  __typename: "ProjectV2ItemFieldSingleSelectValue",
                  name: "Done",
                  optionId: "O",
                },
              },
            ],
            pageInfo: { hasNextPage: true, endCursor: "opaque" },
          },
        },
      },
    },
  });
  const r = result as any;
  assert.equal(r.outcome, "success");
  assert.equal(r.data.owner.projectV2.items.nodes[0].contentAvailability, "unavailable");
  assert.equal(r.data.owner.projectV2.items.nodes[0].selectedValues[0].value.name, "Done");
  assert.equal(r.data.owner.projectV2.items.pageInfo.endCursor, "opaque");
});
test("GitHub GraphQL distinguishes partial, errors, and unavailable", async () => {
  const error = { message: "sensitive provider message", type: "FORBIDDEN" };
  const partial = (await run("projects-v2.get", {
    data: { owner: { projectV2: { id: "P", number: 7 } } },
    errors: [error],
  })) as any;
  assert.equal(partial.outcome, "partial");
  assert.doesNotMatch(JSON.stringify(partial), /sensitive/);
  assert.equal(((await run("projects-v2.get", { errors: [error] })) as any).outcome, "error");
  assert.equal(
    ((await run("projects-v2.get", { data: { owner: null } })) as any).outcome,
    "unavailable",
  );
  assert.equal(
    (
      (await run(
        "projects-v2.get",
        { errors: [{ message: "limit", type: "RATE_LIMITED" }] },
        {},
        400,
      )) as any
    ).errors[0].type,
    "RATE_LIMITED",
  );
});
test("GitHub GraphQL rejects malformed roots, wrong project and oversized pages", async () => {
  await assert.rejects(run("projects-v2.get", { data: {} }));
  await assert.rejects(
    run("projects-v2.get", { data: { owner: { projectV2: { id: "P", number: 8 } } } }),
  );
  await assert.rejects(run("projects-v2.get", { data: { owner: null } }, {}, 400));
  await assert.rejects(
    run(
      "projects-v2.items",
      {
        data: {
          owner: {
            projectV2: {
              id: "P",
              number: 7,
              items: { nodes: [null, null], pageInfo: { hasNextPage: false, endCursor: null } },
            },
          },
        },
      },
      { first: 1 },
    ),
  );
});
test("GitHub GraphQL requires authenticated bearer and bounds operator scope", () => {
  for (const op of githubGraphqlOperations) {
    assert.deepEqual(op.requirements!.credentialPlacements, ["bearer"]);
    assert.equal(op.requirements!.authentication?.includes("none" as never), false);
  }
  const op = githubGraphqlOperations[2]!;
  assert.equal(op.input.safeParse({ first: 51 }).success, false);
  assert.equal(op.input.safeParse({ owner: "another" }).success, false);
  assert.equal(
    op.options!.safeParse({ ...options, fieldNames: ["Status", "Status"] }).success,
    false,
  );
});

test("GitHub Discussions uses fixed repository and independent connection paging", async () => {
  for (const name of ["discussions.categories", "discussions.list", "discussions.get"]) {
    const op = githubGraphqlOperations.find((o) => o.name === `github.${name}`)!;
    const key =
      name === "discussions.categories"
        ? "discussionCategories"
        : name === "discussions.list"
          ? "discussions"
          : "discussion";
    const value =
      key === "discussion"
        ? { id: "D", number: 2, title: "Roadmap", url: "https://github.com/org/repo/discussions/2" }
        : { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
    const result = (await op.run({
      input: op.input.parse(name.endsWith("get") ? { number: 2 } : { first: 3, after: "cursor" }),
      options: op.options!.parse({ owner: "org", repository: "repo" }),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(r) {
          const wire = JSON.parse(r.body as string);
          assert.equal(wire.variables.repository, "repo");
          if (!name.endsWith("get")) {
            assert.equal(wire.variables.first, 3);
            assert.equal(wire.variables.after, "cursor");
          }
          return {
            status: 200,
            headers: [],
            body: Readable.from([
              JSON.stringify({
                data: { repository: { id: "R", nameWithOwner: "org/repo", [key]: value } },
              }),
            ]),
          };
        },
      },
    })) as any;
    assert.equal(result.outcome, "success");
    assert.deepEqual(result.data.repository[key], value);
  }
});
