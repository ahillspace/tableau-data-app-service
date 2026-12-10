import assert from "node:assert/strict";
import test from "node:test";
import botDefinition from "../examples/slack/definitions/slack-bot.json" with { type: "json" };
import userDefinition from "../examples/slack/definitions/slack-user.json" with { type: "json" };
import { SlackUploadError, uploadSlackFile } from "../examples/slack/workflows.ts";
import { ServiceError } from "../src/sdk/index.ts";

const json = (value: unknown) => Response.json(value);
const prepared = (upload_url = "https://files.slack.com/upload/v1/opaque?signature=secret") =>
  json({ ok: true, file_id: "F123", upload_url });
const input = { file: new Blob(["é"]), filename: "report.txt", channelId: "C123" };

test("Slack upload preserves byte length, raw body, selected host and completion identity", async () => {
  const calls: { path: string; init: RequestInit }[] = [];
  const responses = [prepared(), new Response("OK"), json({ ok: true, files: [{ id: "F123" }] })];
  const result = await uploadSlackFile(
    {
      fetch: async (id, path, init = {}) => {
        assert.equal(id, "slack-bot");
        calls.push({ path, init });
        return responses.shift() as Response;
      },
    },
    "slack-bot",
    input,
  );
  assert.equal(result.fileId, "F123");
  assert.equal(calls.length, 3);
  assert.equal((calls[0]?.init.body as URLSearchParams).get("length"), "2");
  assert.equal(calls[1]?.path, "/upload/v1/opaque?signature=secret");
  assert.equal(
    new Headers(calls[1]?.init.headers).get("Tableau-Service-Host"),
    "https://files.slack.com",
  );
  assert.equal(calls[1]?.init.body, input.file);
  assert.deepEqual(JSON.parse(calls[2]?.init.body as string), {
    files: [{ id: "F123" }],
    channel_id: "C123",
  });
});

for (const url of [
  "https://evil.example/upload/v1/x",
  "https://files.slack.com.evil.example/upload/v1/x",
  "http://files.slack.com/upload/v1/x",
  "https://files.slack.com/api/test",
  "https://user@files.slack.com/upload/v1/x",
]) {
  test(`Slack upload rejects unsafe destination ${url}`, async () => {
    let count = 0;
    await assert.rejects(
      uploadSlackFile(
        {
          fetch: async () => {
            count++;
            return prepared(url);
          },
        },
        "slack-bot",
        input,
      ),
      (error: unknown) => {
        assert.ok(error instanceof SlackUploadError);
        assert.equal(error.fileId, "F123");
        assert.equal(error.phase, "prepare");
        assert.ok(!error.message.includes(url));
        return true;
      },
    );
    assert.equal(count, 1);
  });
}

for (const [phase, responses] of [
  ["prepare", [json({ ok: false, error: "missing_scope" })]],
  ["transfer", [prepared(), new Response("failed", { status: 500 })]],
  ["complete", [prepared(), new Response("OK"), json({ ok: false, error: "channel_not_found" })]],
] as const) {
  test(`Slack upload stops without retry after ${phase} failure`, async () => {
    let count = 0;
    await assert.rejects(
      uploadSlackFile({ fetch: async () => responses[count++] as Response }, "slack-bot", input),
      (error: unknown) => {
        assert.ok(error instanceof SlackUploadError);
        assert.equal(error.phase, phase);
        assert.equal(error.fileId, phase === "prepare" ? undefined : "F123");
        return true;
      },
    );
    assert.equal(count, responses.length);
  });
}

test("Slack upload passes cancellation to every phase and keeps private completion minimal", async () => {
  const signal = new AbortController().signal;
  const bodies: BodyInit[] = [];
  const responses = [prepared(), new Response("OK"), json({ ok: true, files: [{ id: "F123" }] })];
  await uploadSlackFile(
    {
      fetch: async (_id, _path, init = {}) => {
        assert.equal(init.signal, signal);
        if (init.body) bodies.push(init.body);
        return responses.shift() as Response;
      },
    },
    "slack-user",
    { file: input.file, filename: input.filename, signal },
  );
  assert.deepEqual(JSON.parse(bodies[2] as string), { files: [{ id: "F123" }] });
});

test("Slack upload retains identity after uncertain completion transport failure", async () => {
  let calls = 0;
  await assert.rejects(
    uploadSlackFile(
      {
        fetch: async () => {
          calls++;
          if (calls === 1) return prepared();
          if (calls === 2) return new Response("OK");
          throw new Error("sensitive remote details");
        },
      },
      "slack-bot",
      input,
    ),
    (error: unknown) => {
      assert.ok(error instanceof SlackUploadError);
      assert.equal(error.phase, "complete");
      assert.equal(error.fileId, "F123");
      assert.ok(!error.message.includes("sensitive"));
      return true;
    },
  );
  assert.equal(calls, 3);
});

test("Slack upload stops on redirect instead of completing", async () => {
  let count = 0;
  await assert.rejects(
    uploadSlackFile(
      {
        fetch: async () => {
          count++;
          return count === 1
            ? prepared()
            : new Response(null, { status: 302, headers: { location: "https://evil.example" } });
        },
      },
      "slack-bot",
      input,
    ),
    (error: unknown) => {
      assert.ok(error instanceof SlackUploadError);
      assert.equal(error.phase, "transfer");
      return true;
    },
  );
  assert.equal(count, 2);
});

test("Slack upload preserves typed sign-in recovery together with phase and confirmed file ID", async () => {
  for (const failureAt of [1, 2, 3]) {
    let calls = 0;
    const failure = new ServiceError("sign-in-required", "Sign in again", 401, {
      upstream: "not-sent",
    });
    await assert.rejects(
      uploadSlackFile(
        {
          fetch: async () => {
            if (++calls === failureAt) throw failure;
            return calls === 1 ? prepared() : new Response("ok");
          },
        },
        "slack-bot",
        input,
      ),
      (error) => {
        assert.ok(error instanceof SlackUploadError);
        assert.equal(error.serviceError, failure);
        assert.equal(error.phase, ["prepare", "transfer", "complete"][failureAt - 1]);
        assert.equal(error.fileId, failureAt === 1 ? undefined : "F123");
        return true;
      },
    );
  }
});

test("shipped Slack identities request the upload scope", () => {
  for (const definition of [botDefinition, userDefinition])
    assert.ok(definition.scopes.includes("files:write"));
});

for (const files of [[], [{ id: "OTHER" }]]) {
  test("Slack upload requires confirmation of the allocated file", async () => {
    const responses = [prepared(), new Response("OK"), json({ ok: true, files })];
    let calls = 0;
    await assert.rejects(
      uploadSlackFile({ fetch: async () => responses[calls++]! }, "slack-bot", input),
      (error: unknown) => {
        assert.ok(error instanceof SlackUploadError);
        assert.equal(error.phase, "complete");
        assert.equal(error.fileId, "F123");
        return true;
      },
    );
    assert.equal(calls, 3);
  });
}
