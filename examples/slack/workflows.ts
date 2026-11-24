import type { Service } from "../../src/sdk/index.ts";

export type UploadPhase = "prepare" | "transfer" | "complete";

/** Retains a confirmed Slack identity without exposing the temporary upload URL. */
export class SlackUploadError extends Error {
  readonly phase: UploadPhase;
  readonly fileId: string | undefined;

  constructor(phase: UploadPhase, fileId?: string) {
    super(`Slack file upload failed during ${phase}${fileId ? ` (${fileId})` : ""}`);
    this.name = "SlackUploadError";
    this.phase = phase;
    this.fileId = fileId;
  }
}

export type SlackUploadInput = {
  file: Blob;
  filename: string;
  title?: string;
  channelId?: string;
  initialComment?: string;
  signal?: AbortSignal;
};

/** Three native requests; no retries or direct browser requests to temporary URLs. */
export async function uploadSlackFile(
  service: Pick<Service, "fetch">,
  definitionId: string,
  input: SlackUploadInput,
): Promise<{ fileId: string; files: unknown[] }> {
  if (!input.filename.trim()) throw new TypeError("A filename is required");
  if (input.initialComment !== undefined && !input.channelId)
    throw new TypeError("An initial comment requires a channel ID");
  let phase: UploadPhase = "prepare";
  let fileId: string | undefined;
  const signal = input.signal ? { signal: input.signal } : {};
  try {
    const prepared = await service.fetch(definitionId, "/files.getUploadURLExternal", {
      method: "POST",
      body: new URLSearchParams({ filename: input.filename, length: String(input.file.size) }),
      ...signal,
    });
    if (!prepared.ok) throw new Error();
    const result = (await prepared.json()) as Record<string, unknown>;
    if (result.ok !== true || typeof result.file_id !== "string" || !result.file_id)
      throw new Error();
    fileId = result.file_id;
    if (typeof result.upload_url !== "string") throw new Error();
    const url = new URL(result.upload_url);
    // Only Slack's documented upload host/path. Never forward a credential to a supplied host.
    if (
      url.origin !== "https://files.slack.com" ||
      url.username ||
      url.password ||
      url.hash ||
      !url.pathname.startsWith("/upload/v1/") ||
      /[\\\s]/u.test(result.upload_url)
    )
      throw new Error();
    phase = "transfer";
    const transferred = await service.fetch(definitionId, `${url.pathname}${url.search}`, {
      method: "POST",
      headers: {
        "Tableau-Service-Host": "https://files.slack.com",
        "content-type": "application/octet-stream",
      },
      body: input.file,
      ...signal,
    });
    if (transferred.status !== 200) throw new Error();
    phase = "complete";
    const completed = await service.fetch(definitionId, "/files.completeUploadExternal", {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        files: [{ id: fileId, ...(input.title === undefined ? {} : { title: input.title }) }],
        ...(input.channelId === undefined ? {} : { channel_id: input.channelId }),
        ...(input.initialComment === undefined ? {} : { initial_comment: input.initialComment }),
      }),
      ...signal,
    });
    if (!completed.ok) throw new Error();
    const final = (await completed.json()) as Record<string, unknown>;
    if (final.ok !== true || !Array.isArray(final.files)) throw new Error();
    return { fileId, files: final.files };
  } catch {
    // Provider errors, network errors and URLs may contain secrets; keep only recovery facts.
    throw new SlackUploadError(phase, fileId);
  }
}
