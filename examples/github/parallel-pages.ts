import { ServiceError } from "../../src/sdk/index.ts";

export async function loadPagesTogether(...pages: Promise<void>[]): Promise<void> {
  // Each pager updates its own rows and cursor. Keep the caller busy until no pager can write.
  const results = await Promise.allSettled(pages);
  const changed = results.find(
    (result) =>
      result.status === "rejected" &&
      result.reason instanceof ServiceError &&
      result.reason.code === "viewer-changed",
  );
  if (changed?.status === "rejected") throw changed.reason;
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}
