import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { loadCatalog } from "../src/catalog/index.ts";
import template from "../src/catalog/templates/bamboohr.json" with { type: "json" };
import { Extensions } from "../src/connections/extensions.ts";
import { validateDefinition } from "../src/connections/validation.ts";
import { bamboohrProvider } from "../src/extensions/bamboohr/operations.ts";
import type { ProviderRequest } from "../src/extensions/provider.ts";
import { ServiceError } from "../src/platform/errors.ts";

const op = (name: string) =>
  bamboohrProvider.operations.find((operation) => operation.name === `bamboohr.${name}`)!;
async function run(
  name: string,
  body: unknown,
  options: unknown = { companyDomain: "example" },
  input: unknown = {},
  captures: ProviderRequest[] = [],
  status = 200,
) {
  const operation = op(name);
  let calls = 0;
  try {
    return await operation.run({
      input: operation.input.parse(input),
      options: operation.options.parse(options),
      signal: AbortSignal.timeout(1000),
      upstream: {
        async request(request) {
          calls++;
          captures.push(request);
          return {
            status,
            headers: [["retry-after", "8"]],
            body: Readable.from([JSON.stringify(body)]),
          };
        },
      },
    });
  } finally {
    assert.equal(calls, 1);
  }
}
const directory = {
  fields: [
    { id: "department", type: "list", name: "Department" },
    { id: "workEmail", name: "Work email" },
    { id: "jobTitle", name: "Job title" },
  ],
  employees: [
    {
      id: "1",
      department: "Engineering",
      jobTitle: "Engineer",
      workEmail: "private@example.invalid",
      firstName: "Private",
      salary: "private",
    },
    { id: "2", department: "Engineering", jobTitle: "Engineer", mobilePhone: "private" },
  ],
};
test("BambooHR discovers five typed operations and an API-key Basic preset", () => {
  loadCatalog([template]);
  new Extensions({ providerPackages: [bamboohrProvider] });
  assert.equal(bamboohrProvider.operations.length, 5);
  assert.equal(template.definition.credentialPlacement.kind, "basic");
  for (const operation of bamboohrProvider.operations) {
    operation.input.parse(operation.example);
    assert.deepEqual(operation.requirements?.credentialPlacements, ["basic"]);
    assert.equal(
      operation.options.safeParse({ companyDomain: "https://evil.invalid" }).success,
      false,
    );
  }
});
test("published directory defaults exclude names/contact/compensation and identify unavailable fields", async () => {
  const captures: ProviderRequest[] = [];
  const result = (await run("directory.get", directory, undefined, {}, captures)) as {
    employees: object[];
    unavailableFields: string[];
  };
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.deepEqual(result.employees, [
    { id: "1", jobTitle: "Engineer", department: "Engineering" },
    { id: "2", jobTitle: "Engineer", department: "Engineering" },
  ]);
  assert.deepEqual(result.unavailableFields, ["division", "location"]);
  assert.equal(captures[0]?.host, "https://example.bamboohr.com/api");
  assert.equal(captures[0]?.path, "/v1/employees/directory");
  await assert.rejects(run("directory.get", directory, { companyDomain: "example", maxRows: 1 }));
  const summary = (await run("directory.summary", directory)) as {
    publishedCount: number;
    groups: object[];
  };
  assert.equal(summary.publishedCount, 2);
  assert.ok(!JSON.stringify(summary).includes('"id"'));
  assert.ok(
    summary.groups.some(
      (group) =>
        JSON.stringify(group) ===
        JSON.stringify({ field: "department", value: "Engineering", count: 2 }),
    ),
  );
});
test("dataset catalog and fields metadata use current v1_2 without employee values", async () => {
  assert.deepEqual(
    await run("datasets.list", {
      datasets: [{ name: "employee", label: "Employee", secret: "private" }],
    }),
    { datasets: [{ name: "employee", label: "Employee" }] },
  );
  const captures: ProviderRequest[] = [];
  const result = await run(
    "dataset-fields.list",
    { fields: [{ name: "jobInformationDepartment", label: "Department", secret: "private" }] },
    { companyDomain: "example", datasetName: "employee" },
    { page: 2, pageSize: 100 },
    captures,
  );
  assert.equal(captures[0]?.path, "/v1_2/datasets/employee/fields?page=2&page_size=100");
  assert.ok(!JSON.stringify(result).includes("private"));
});
test("dataset rows require operator-selected fields and retain restrictions and honest page counts", async () => {
  const options = {
    companyDomain: "example",
    datasetName: "employee",
    fields: ["eeid", "jobInformationDepartment"],
    filter: "status eq 'Active'",
    orderBy: [{ field: "eeid", direction: "asc" }],
  };
  const captures: ProviderRequest[] = [];
  const result = (await run(
    "dataset-data.list",
    {
      data: [
        {
          fields: { eeid: "1", jobInformationDepartment: "", salary: "private" },
          _restrictedFields: ["employee_jobInformationDepartment"],
        },
      ],
      links: { next: "https://private.invalid/token" },
      meta: { page: 1, pageSize: 1, totalPages: 2, totalItems: 2 },
    },
    options,
    { page: 1, pageSize: 1 },
    captures,
  )) as { data: object[]; partial: boolean; nextPage: number };
  assert.deepEqual(JSON.parse(String(captures[0]?.body)), {
    fields: options.fields,
    page: 1,
    pageSize: 1,
    filter: options.filter,
    orderBy: "eeid asc",
  });
  assert.equal(captures[0]?.method, "POST");
  assert.equal(captures[0]?.path, "/v2/datasets/employee/data");
  assert.equal(result.partial, true);
  assert.equal(result.nextPage, 2);
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.deepEqual(result.data, [
    {
      fields: { eeid: "1", jobInformationDepartment: null },
      restrictedFields: ["employee_jobInformationDepartment"],
      missingFields: [],
    },
  ]);
  assert.equal(
    op("dataset-data.list").options.safeParse({ companyDomain: "example", datasetName: "employee" })
      .success,
    false,
  );
  assert.equal(op("dataset-data.list").input.safeParse({ fields: ["salary"] }).success, false);
});
test("permission and throttling errors expose no personnel diagnostic or automatic retry", async () => {
  for (const status of [401, 403, 404, 429, 503])
    await assert.rejects(
      run("directory.get", { detail: "private" }, undefined, {}, [], status),
      (error) =>
        error instanceof ServiceError &&
        error.upstreamStatus === status &&
        !error.message.includes("private") &&
        (status !== 429 || error.retryAfterSeconds === 8),
    );
});

test("directory bindings reject repeated fields before reports can duplicate counts or unavailable markers", () => {
  const registry = new Extensions({ providerPackages: [bamboohrProvider] });
  const definition = validateDefinition(
    { ...template.definition, id: "directory" },
    { siteIds: new Set() },
  );
  assert.deepEqual(definition.errors, []);
  assert.ok(definition.definition);
  for (const name of ["directory.get", "directory.summary"]) {
    for (const fields of [
      ["department", "department"],
      ["division", "division"],
      ["department", "location", "department"],
    ]) {
      const parsed = op(name).options.safeParse({ companyDomain: "example", fields });
      assert.equal(parsed.success, false, `${name}: ${fields.join(",")}`);
      const binding = {
        contractMajor: 1,
        enabled: true,
        options: { companyDomain: "example", fields },
      };
      const resolved = registry.resolve(`bamboohr.${name}`, binding, definition.definition);
      assert.equal(resolved.ready, false);
      if (!resolved.ready) assert.equal(resolved.reason, "operation-options-invalid");
      assert.ok(
        registry.validateBindings({
          ...definition.definition,
          operations: { [`bamboohr.${name}`]: binding },
        }).errors.length > 0,
      );
    }
  }
});

test("directory summaries count each distinct selected group including nulls and preserve defaults", async () => {
  const body = {
    fields: [{ id: "department" }, { id: "location" }],
    employees: [
      { id: "1", department: "Sales", location: "West" },
      { id: "2", department: "Sales", location: null },
      { id: "3", department: null },
    ],
  };
  const result = await run("directory.summary", body, {
    companyDomain: "example",
    fields: ["department", "location", "division"],
  });
  assert.deepEqual(result, {
    publishedCount: 3,
    coverage: "published-directory",
    groups: [
      { field: "department", value: "Sales", count: 2 },
      { field: "department", value: null, count: 1 },
      { field: "location", value: "West", count: 1 },
      { field: "location", value: null, count: 2 },
    ],
    unavailableFields: ["division"],
  });
  assert.deepEqual(await run("directory.summary", body), {
    ...result,
    unavailableFields: ["jobTitle", "division"],
  });
});
