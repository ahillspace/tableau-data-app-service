import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { zoomProvider } from "../src/extensions/zoom/operations.ts";

async function run(name: string, input: unknown, data: unknown, status = 200) {
  const op = zoomProvider.operations.find((o) => o.name === `zoom.${name}`)!;
  let path = "";
  const result = await op.run({
    input: op.input.parse(input),
    options: op.options!.parse(name === "reports.meetings" ? { userId: "bound-user" } : {}),
    signal: AbortSignal.timeout(1000),
    upstream: {
      async request(r) {
        path = r.path;
        assert.equal(r.host, "https://api.zoom.us/v2");
        assert.equal(r.method, "GET");
        return { status, headers: [], body: Readable.from([JSON.stringify(data)]) };
      },
    },
  });
  return { result, path };
}
test("Zoom double encodes raw occurrence UUIDs and preserves opaque paging", async () => {
  const { path, result } = await run(
    "past.participants",
    { meetingUuid: "a/b==", page_size: 1, next_page_token: "opaque+/=" },
    {
      participants: [{ id: "P", duration: 60, email: "secret", name: "private" }],
      next_page_token: "next",
    },
  );
  assert.match(path, /a%252Fb%253D%253D/);
  assert.match(path, /next_page_token=opaque%2B%2F%3D/);
  assert.doesNotMatch(JSON.stringify(result), /secret|private/);
});
test("Zoom recordings discard passwords, tokens, playback and download destinations", async () => {
  const { result, path } = await run(
    "recordings.list",
    { from: "2026-01-01", to: "2026-01-15" },
    {
      meetings: [
        {
          id: 123,
          uuid: "U",
          password: "secret",
          recording_files: [
            {
              id: "F",
              download_url: "https://private.invalid",
              play_url: "secret",
              download_token: "secret",
              file_size: 50,
            },
          ],
        },
      ],
    },
  );
  assert.match(path, /^\/users\/me\/recordings/);
  assert.doesNotMatch(JSON.stringify(result), /secret|private|download|password/);
});
test("Zoom past instances and admin reports keep distinct contracts", async () => {
  assert.match(
    (
      await run(
        "past.instances",
        { meetingId: "12345678901" },
        { meetings: [{ uuid: "U", start_time: "2026-01-01T00:00:00Z" }] },
      )
    ).path,
    /instances$/,
  );
  assert.match(
    (await run("reports.meetings", { from: "2026-01-01", to: "2026-01-02" }, { meetings: [] }))
      .path,
    /report\/users\/bound-user\/meetings/,
  );
});
test("Zoom rejects malformed, oversized and HTTP failure responses without replay", async () => {
  await assert.rejects(
    run("past.participants", { meetingUuid: "U", page_size: 1 }, { participants: [{}, {}] }),
  );
  await assert.rejects(
    run("past.instances", { meetingId: "12345678901" }, { code: 3001, message: "private" }),
  );
  await assert.rejects(
    run("past.instances", { meetingId: "12345678901" }, { message: "private" }, 429),
  );
  const op = zoomProvider.operations[2]!;
  assert.equal(op.input.safeParse({ from: "2026-01-31", to: "2026-02-01" }).success, false);
});

for (const meetingId of ["123456789", "1234567890", "12345678901"])
  test(`Zoom attendance rejects reusable meeting number ${meetingId} before dispatch`, async () => {
    const operation = zoomProvider.operations.find((o) => o.name === "zoom.past.participants")!;
    let calls = 0;
    await assert.rejects(
      async () =>
        operation.run({
          input: operation.input.parse({ meetingUuid: meetingId }),
          options: operation.options.parse({}),
          signal: AbortSignal.timeout(1000),
          upstream: {
            async request() {
              calls++;
              return { status: 200, headers: [], body: Readable.from(['{"participants":[]}']) };
            },
          },
        }),
      { name: "ZodError" },
    );
    assert.equal(calls, 0);
  });

test("Zoom reusable numbers still select instances and returned UUIDs select attendance", async () => {
  for (const meetingId of ["123456789", "1234567890", "12345678901"]) {
    const instances = await run(
      "past.instances",
      { meetingId },
      {
        meetings: [{ uuid: "u/qT+PZWzOeQ==", start_time: "2026-01-01T00:00:00Z" }],
      },
    );
    assert.equal(instances.path, `/past_meetings/${meetingId}/instances`);
    const selected = (instances.result as { result: { meetings: { uuid: string }[] } }).result
      .meetings[0]!;
    const attendance = await run(
      "past.participants",
      {
        meetingUuid: selected.uuid,
        page_size: 1,
        next_page_token: "opaque+/=",
      },
      { participants: [{ id: "participant", duration: 60 }], next_page_token: "next+/=" },
    );
    const url = new URL(attendance.path, "https://api.zoom.us");
    assert.equal(url.pathname, "/past_meetings/u%252FqT%252BPZWzOeQ%253D%253D/participants");
    assert.equal(url.searchParams.get("next_page_token"), "opaque+/=");
    assert.equal(
      (attendance.result as { result: { next_page_token: string } }).result.next_page_token,
      "next+/=",
    );
  }
  for (const meetingUuid of ["U", "exampleUUID==", "opaque_UUID-1=="])
    assert.match(
      (await run("past.participants", { meetingUuid }, { participants: [] })).path,
      /\/participants\?/,
    );
});
