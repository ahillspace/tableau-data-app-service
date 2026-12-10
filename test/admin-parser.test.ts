import assert from "node:assert/strict";
import { test } from "node:test";
import { admin } from "../src/admin/bin.ts";

test("host operator grants require site presence before opening settings or database", async () => {
  const lines: string[] = [];
  const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
  const args = ["operators", "add", "--deployment", "server", "--user", "viewer"];
  assert.equal(await admin(args, {}, io), 2);
  assert.match(lines.join("\n"), /Missing required --site/);
  lines.length = 0;
  assert.equal(await admin([...args, "--site", ""], {}, io), 1);
  assert.doesNotMatch(lines.join("\n"), /Missing required --site/);
  assert.match(lines.join("\n"), /invalid-settings/);
});
