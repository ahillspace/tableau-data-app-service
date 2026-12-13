# Slack Data App example

This browser app uses the service SDK to call Slack from a Tableau view in two ways at once.
A shared definition in bot mode calls Slack as the workspace's bot, with a token the operator connected once for the site.
A personal definition in user mode calls Slack as the signed-in user, with the token that user connected for themselves.
The app code is the same for both; only the definition ID changes whose credential the service uses.

## Make your first request

Ask your operator for the TDAS origin and a Slack definition available to your Tableau site.
A connected shared bot definition is sufficient for this walkthrough.
If you are setting up Slack for the first time, follow [Set up the service](#set-up-the-service) first.

1. From a checkout with dependencies installed, start the example with the service origin and the operator’s shared definition ID.

   ```sh
   SERVICE_ORIGIN=https://service.example BOT_DEFINITION=slack-bot npm run example
   ```

2. Open the printed loopback URL, click **Sign in with Tableau**, and select the connected definition under **Native request**.
   If you are using a personal definition instead, set `USER_DEFINITION` when starting the example and select **Connect** to authorize your Slack account.
3. Select **POST**, enter `/auth.test` as the path and `{}` as the body, and choose **Send request**.
   Look for `"ok": true` and the expected Slack workspace and identity in the JSON response.
4. Change the method to **GET** and the path to `/conversations.list?types=public_channel&exclude_archived=true&limit=5`.
   With the `channels:read` scope, a successful response contains a `channels` array with up to five public channels.
   An empty array is valid.
   If Slack returns `"ok": false`, read its `error` field even when the HTTP status is 200.

The request form passes the selected definition and path to `service.fetch` in [app.ts](app.ts).
Use the same call in your app and select the fields your view needs, such as each channel’s `name`.
For the method contracts, see [auth.test](https://docs.slack.dev/reference/methods/auth.test/) and [conversations.list](https://docs.slack.dev/reference/methods/conversations.list/).

## What it shows

- Trying `service.restore()` on startup and showing the selected Tableau account on success.
  A normal same-tab reload or replacement Service can restore where browser storage works.
- Offering a direct sign-in click when restore resolves `false`, with a popup that can reuse a valid first-party Tableau sign-in.
  Availability errors show a retry control.
  If loading definitions fails after sign-in or restore, **Reload account** retries with the signed-in account.
- Renewing the bearer in memory on the same Service, including when browser storage is unavailable.
- Listing both definitions with their ownership and this user's connection status.
- Connecting, reconnecting and disconnecting the personal definition through the service's OAuth popup, with a static definition offering write-only token entry instead when configured that way.
- Sending any native Slack request, such as `POST /auth.test` or `POST /chat.postMessage`, and showing Slack's own response with its status and headers.
- Listening for live Slack events for both definitions, and noting when events may have been missed.

## Set up the service

One Slack app can back both definitions, because one Slack install returns a bot token and a user token.
In the Slack app, add `{service origin}/v1/oauth/callback` as a redirect URL, and request the bot and user scopes the two definition files list.
Regenerate the example definition files from the JSON catalog with `npm run examples:slack` before customizing your own copies.
As an operator, fill in the Slack client ID in [definitions/slack-bot.json](definitions/slack-bot.json) and [definitions/slack-user.json](definitions/slack-user.json), and replace the audience placeholder with trusted site record IDs from `tdas sites list`, then create them with the `tdas` CLI.
The `secret` command reads piped stdin, `--from-file PATH`, or a hidden terminal prompt.
File and stdin input preserve trailing newlines, so a single-line token must be supplied without an added newline.
The API seals every value and returns only set/setAt metadata.

```sh
tdas definitions create examples/slack/definitions/slack-bot.json
tdas definitions create examples/slack/definitions/slack-user.json
tdas definitions secret slack-bot clientSecret
tdas definitions secret slack-user clientSecret
tdas definitions connect slack-bot
```

Users connect `slack-user` themselves from the example page.
For live events, point the Slack app's event subscription Request URL at `{service origin}/v1/events/ingest/slack-bot`, and seal the Slack signing secret with `tdas definitions secret slack-bot signingSecret`.
A Slack app has one Request URL, so events arrive on `slack-bot` only; the page also subscribes to `slack-user`, and that stream stays quiet unless a second Slack app delivers to `/v1/events/ingest/slack-user` with its own signing secret.
Events delivered to one definition reach every open stream for it whose user's site is in its audience, for shared and personal definitions alike.
See the [connections](../../docs/connections.md) and [running](../../docs/running.md) docs for every option.

## Run it

Start the service, then run `npm run example` from the repository root.
The page is served on `http://127.0.0.1:3100`.

| Variable          | Default                 | Meaning                                |
| ----------------- | ----------------------- | -------------------------------------- |
| `SERVICE_ORIGIN`  | `http://127.0.0.1:3000` | The service's public origin.           |
| `APP_ID`          | `slack-example`         | The app ID recorded with each session. |
| `BOT_DEFINITION`  | `slack-bot`             | The shared bot definition's ID.        |
| `USER_DEFINITION` | `slack-user`            | The personal user definition's ID.     |
| `EXAMPLE_PORT`    | `3100`                  | The local port for the page.           |

To package it as a Data App, bundle `app.ts` with the same configuration and include `index.html` and `style.css`.

## Notes

- The SDK keeps the active bearer in memory and encrypts the restore token in sessionStorage with a non-exportable key in IndexedDB where storage works.
  Saved restore ability is scoped to the browser partition, app origin, normalized TDAS origin and app ID.
  Independent tabs start fresh, though a window opened from another tab may initially inherit a sessionStorage copy.
  Opaque frames and unavailable storage need a sign-in click on a fresh page.
  Same-origin code with equivalent storage access can use the browser key.
  See [SDK behavior](../../docs/events-sdk.md#behavior) for expiry, denial and recovery.
- The page uses buttons and Enter in the token and request path inputs without submitting a form, so these actions work in a Data App sandbox without `allow-forms`.
- A pasted token is cleared from the page as soon as it is submitted, and the service never returns it.
- Native errors are Slack's own responses and are shown as they arrived; only the service's own errors are reported as SDK errors.
- Closing the page leaves connections and Jobs in place.

## File uploads and other Slack workflows

The upload control uses the selected definition to prepare, transfer and complete an external file upload.
Both definitions need `files:write` for this control; add that scope and reconnect if your configured definition predates it.
The reusable typed helper in [workflows.ts](workflows.ts) supports cancellation and reports the failure phase and confirmed file ID without exposing temporary upload URLs.
See [Slack workflows](../../docs/slack-workflows.md) for usage, recovery, interactive surfaces, callback limitations and separate Slack APIs.
