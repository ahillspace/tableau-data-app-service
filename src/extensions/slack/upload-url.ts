/** Accept only Slack's upload endpoint, before URL normalization can collapse unsafe path segments. */
export function slackUploadTarget(raw: unknown): string | undefined {
  if (
    typeof raw !== "string" ||
    !raw.startsWith("https://files.slack.com/upload/v1/") ||
    /[\\\s#]/u.test(raw)
  )
    return undefined;
  const path = raw.slice("https://files.slack.com".length).split("?", 1)[0]!;
  if (path === "/upload/v1/" || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|%(?:2f|5c|00|25)/i.test(path))
    return undefined;
  const url = new URL(raw);
  return url.pathname + url.search;
}
