# Identity

The identity component verifies who a viewer or operator is through Tableau and issues the sessions every other component relies on.
It owns deployments, trusted sites, service admission, operators, sign-in sessions, app sessions, the app registry and the "verify app location" step.
Shared types are in [contracts](contracts.md).

## Identity

An identity is a deployment ID, a Tableau site ID and a Tableau user ID.
The site and user IDs are the stable identifiers Tableau returns for the current session, never a name or an email.
Two users with the same username on different sites are different identities.
TDAS stores the verified Tableau username, which may itself be an email address.
It does not use the profile display name or a separate email claim to match users.

## Deployments and trusted sites

A deployment is one Tableau Cloud pod, named in the bootstrap configuration with its pod origin.
A deployment adapter implements Tableau sign-in for its deployment kind.
The one adapter kind is `tableau-cloud`.

A trusted site belongs to one deployment.
Only users signed in to a trusted site get sessions.
A trusted site is first named by its content URL.
On the first verified sign-in to that site, the record binds to the site ID Tableau returns, and from then on only the site ID is matched, so renaming the site's content URL does not change trust.
Operators add, disable and remove trusted sites through the operator API.
Disabling a site ends every session on it at the next request.
Removing a site also removes it from every definition audience and deletes its sessions.
Content URLs are matched case-insensitively.
Trusting a site never adds it to any connection definition's audience.

## Service admission

By default, anyone signed in through a trusted Tableau site can use TDAS.
Leave both `TDAS_ADMISSION_POLICY` and `TDAS_ADMISSION_VDS` unset for this default on a new installation.
TDAS makes no group queries in this mode.

The deployment owner can restrict the entire installation to named users, members of named Tableau groups or both.
The same rule applies to builders, viewers and operators in the browser, Desktop with Cloud sign-in, CLI and console.
No app registration or separate builder permission is required.
Admission grants no operator rights and leaves definition audiences, personal connections, Job ownership and workspace permissions in force.
The app ID, declared workbook, origin and Tableau role have no effect on admission.

### Choose users and sites

Set the host environment variable `TDAS_ADMISSION_POLICY` to inline JSON.
This example admits two users on the deployment in the [installation guide](running.md#configure).

```json
{
  "sites": [{
    "deploymentId": "cloud-west",
    "siteId": "11111111-1111-4111-8111-111111111111",
    "usernames": ["operator@example.com", "alex@example.com"]
  }]
}
```

Use the deployment ID from `BOOTSTRAP` and the Tableau site LUID, the stable ID Tableau assigns to that site.
On an existing installation, `tdas whoami --viewer` shows `identity.deploymentId`, `identity.siteId`, `identity.userId`, `siteContentUrl` and `userName` for the signed-in viewer.
On a bound site, `tdas sites list` shows the Tableau LUID as `siteId` and the separate TDAS record ID used in definition audiences as `id`.
Make sure at least one operator qualifies under the new rules.

Give each deployment and site pair one rule with `usernames`, `groups` or both.
Omit unused lists and use unique, nonblank names.
Malformed JSON, unknown fields or deployments, duplicate sites and empty lists prevent startup.
A policy never establishes site trust, and it excludes all unlisted sites, including newly trusted ones.

The first interactive Tableau sign-in with an exact, case-sensitive username on that site binds the entry to the Tableau user LUID.
An existing session or queued Job cannot create this binding.
Newly listed users can sign in again at `/tableau/sign-in` on the TDAS origin.
After a rename, the original account keeps access and a new account with the old name gains none through that entry.
The binding survives policy changes while the entry remains listed.
To reassign the entry, activate one revision without the name, then a later revision with it and have the new account sign in.

### Configure Tableau Cloud groups

Add `"groups": ["TDAS"]` to the site rule to admit members of that group as well as the named users.
For group-only access, omit `usernames`.
A bound user needs no group lookup.
For everyone else, membership in any listed group on the same site suffices.
Enter names literally, including spaces and punctuation.
For a group named `USERS+`, enter `USERS+` in JSON and let TDAS encode it as `USERS%2B` in the calculation.
Entering `USERS%2B` in JSON selects a different name.
Rules follow the group name, so renaming or deleting a group ends its match and recreating it under the old name can grant access to different people.

Prepare each site that uses groups before activation.

1. Confirm the bootstrap `podOrigin` is the site's HTTPS Tableau Cloud pod and check the site's API version, licensing and [VizQL Data Service limits](https://help.tableau.com/current/api/vizql-data-service/en-us/docs/vds_limitations.html).
   TDAS uses REST API 3.30 for delegated sign-in and VizQL Data Service (VDS) v1 for queries.
   Support for the required calculations must be verified on the actual source.
2. Publish a dedicated data source with one synthetic row and no business data.
   Allow only trusted administrators to edit it.
   Set **API Access** to **Allowed** in the data source permissions for prospective viewers and test nonmembers independently of the groups being tested.
   Check each test account's [effective permissions](https://help.tableau.com/current/online/en-us/permissions_capabilities.htm) before activation.
   Copy the published source LUID from its Details pane as described in [VDS configuration](https://help.tableau.com/current/api/vizql-data-service/en-us/docs/vds_configuration.html).
3. As a site administrator, create and enable a [direct trust connected app](https://help.tableau.com/current/online/en-us/connected_apps_direct.htm) for REST API authorization under **Settings > Connected Apps**.
   Generate a secret and collect the client ID, secret ID and secret value.
   Protect this signing key as it lets the host act on behalf of site users.

Supply `TDAS_ADMISSION_VDS` through the host's secret manager as JSON with exactly one entry for each site using groups.
Replace the example values and keep the secret out of the policy, bootstrap, command arguments and source control.

```json
{
  "sites": [{
    "deploymentId": "cloud-west",
    "siteId": "11111111-1111-4111-8111-111111111111",
    "datasourceId": "22222222-2222-4222-8222-222222222222",
    "clientId": "replace-with-connected-app-id",
    "secretId": "replace-with-secret-id",
    "secret": "replace-with-secret-value"
  }]
}
```

Prepare a private verification file such as `group-checks.json` with two distinct known accounts per group site.
The member must belong to at least one listed group and the nonmember to none.
A group that includes everyone on the site cannot pass this check because there is no nonmember.
Use the site's content URL and the actual Tableau usernames and user LUIDs.

```json
{
  "sites": [{
    "deploymentId": "cloud-west",
    "siteId": "11111111-1111-4111-8111-111111111111",
    "siteContentUrl": "example-site",
    "member": {
      "userId": "33333333-3333-4333-8333-333333333333",
      "username": "member@example.com"
    },
    "nonmember": {
      "userId": "44444444-4444-4444-8444-444444444444",
      "username": "nonmember@example.com"
    }
  }]
}
```

### Activate or roll back a policy

1. Save the current configuration securely for rollback.
   Drain protected traffic, close event streams and stop all API and worker replicas.
   Already dispatched provider requests may finish.
2. Set the proposed environment consistently for the host command and every replica.
   Run `node dist/main.js migrate` on installation or upgrade.
   The admission migration initializes the trusted-site default.
3. Run the matching host command below against the shared core database.
   Group verification contacts the configured Tableau sites and **activates** the policy only if every pair gives the expected results.
   It bypasses the decision cache and checks the combined group rule for each site, so test individual groups separately if using several.
4. After successful activation, start matching API and worker replicas.
   Check sign-in, authenticated discovery and operator access before reopening traffic.
   Under a restrictive policy, confirm that an excluded viewer gets `403 admission-denied`.

| Desired access | Host command |
| --- | --- |
| Named users only, with `TDAS_ADMISSION_VDS` unset | `node dist/main.js admission-activate` |
| Any group rule, with a protected file or `-` for standard input | `node dist/main.js admission-activate --verify-groups group-checks.json` |
| Return to all trusted-site users, with **both** variables unset | `node dist/main.js admission-activate --default` |

Activation records `admission.activate` in the audit log, clears cached group decisions and drops bindings for removed names.
Replicas reject a different active revision at startup and refuse protected work on a mismatch.
Simply unsetting a variable on one replica cannot reopen access.
If verification fails, the previous revision remains active.
To roll back, repeat the procedure with the saved configuration, including verification for any group rules.
Reintroducing a deleted name requires a new binding, even on rollback.

Before activating a restricted policy, let authors finish pending automated Storage requests where possible.
Every restricted activation clears the evidence for group membership.
Only a retained named-user binding proves uninterrupted access for a pending request.
The worker cleans up other pending requests even after rollback.
An admitted author can explicitly restart after cleanup.
Existing workspaces keep their data and sharing settings.

### How group checks work

TDAS signs a short-lived JWT for the verified Tableau username with only `tableau:viz_data_service:read` and no group claims.
It verifies the delegated session's site and user IDs, checks the source's supported functions and requests a fresh query session.
The query must return one row with the expected `USERNAME()` and one Boolean [`ISMEMBEROF` result](https://help.tableau.com/current/pro/desktop/en-us/functions_functions_user.htm) per group.
TDAS signs out and discards both tokens.
Provider credentials and operator PATs play no part in this check.

Replicas share positive and negative decisions in Postgres by identity and active revision, with one concurrent refresh per identity.
Each decision expires within five minutes of the start of the check.
Allow for Tableau's own propagation time when changing membership.
An outage never extends a cached decision or the original sign-in lifetime.
Missing functions, inconsistent identities, invalid results and Tableau failures block access when the decision requires group evidence.
Check the host log for the failing stage and HTTP status when available.
Live Tableau Cloud compatibility remains unverified until the target site passes qualification.
Tableau Server reporting connections cannot supply viewer sign-in or admission.

## Tableau Cloud sign-in

Sign-in uses OAuth authorization code with PKCE against Tableau's central sign-in service, as a public client with scopes `openid email`.

1. The service creates a sign-in transaction with a random `state`, a PKCE verifier and an OpenID Connect `nonce`, stored in Postgres so any replica can complete it.
   A short-lived `__Host-tdas-tableau-tx` cookie binds the transaction to the browser that started it.
   When the installation has several deployments, the popup first asks the viewer to choose a Tableau Cloud pod.
2. The popup redirects to Tableau's authorization endpoint.
3. Tableau redirects to the service's Tableau callback with a code and `state`.
4. The service exchanges the code, validates the ID token's issuer, audience, signature, expiry and nonce, checks the access token hash when the ID token carries one, and checks the userinfo subject matches.
5. The service calls the pod's REST API `GET /api/3.24/sessions/current` with the access token and reads the site ID, site content URL, user ID and user name.
6. The site must be a trusted site on that deployment, matched by bound site ID or, before binding, by content URL.
7. TDAS checks [service admission](#service-admission) for the verified account before issuing a session.
   It records the verified sign-in time and discards the Tableau sign-in tokens.

The service keeps no Tableau token.
Any failure from step 3 on fails the sign-in with a reason code and no partial session.
A Tableau connection failure or timeout, including an interruption while receiving the response body, reports `503 tableau-unavailable`.
An authorization callback reporting [`server_error` or `temporarily_unavailable`](https://www.rfc-editor.org/rfc/rfc6749.html#section-4.1.2.1) also reports `503 tableau-unavailable`.
Start sign-in again to retry.
An `access_denied` callback reports `401 tableau-sign-in-denied`.
A complete response that cannot verify the identity still reports `401 identity-verification-failed`.

### Tableau client

The service is its own OAuth client, described by a client metadata document it publishes at `GET /tableau/client.json`.
The document's URL, `{public origin}/tableau/client.json`, is the client ID, and Tableau's sign-in service fetches it to learn the client.
The document names the client, the one redirect URL `{public origin}/tableau/callback`, the authorization code grant, no client authentication, and the scopes `openid email`.
Every deployment uses the same client, because the client depends only on the public origin.
This sign-in client requires no advance registration, and changing the public origin changes its client ID.
The connected app for group checks is separate.

## Sessions

Three records carry a sign-in through first-party cookies and explicit Data App tokens.

**Sign-in session.**
Held by the browser as the `__Host-tdas-sign-in` cookie on the service's own origin: `Secure`, `HttpOnly`, `SameSite=Lax`, host-only.
Top-level service windows use it for sign-in, connection setup, operator consent and [restricted download links](files.md#signed-download-links).
It records the identity and the last verified Tableau sign-in time.
It is valid while that time is less than the sign-in limit old, seven days by default and configurable, and before its expiry fixed at issuance.
Increasing the configured limit applies to new Tableau sign-ins and never extends an issued session.
Decreasing it immediately shortens authorization and the expiry reported to callers.
Each bearer and restore token also ends at its own issued expiry, even when its parent sign-in remains valid longer.
Authorization and reported bearer expiry use the earliest of that credential's expiry, its parent expiry and the current sign-in limit.
Restoring from a shorter-lived restore token never extends that token's original expiry.
Nothing but a new Tableau sign-in moves that time.

**Restore token.**
Returned as `restoreToken` only by successful proof-bound app sign-in redemption and held privately in that SDK Service instance.
It points to the sign-in session.
Postgres stores only its hash and its issued expiry.
The SDK never exposes a token accessor or sends the token in a URL or message.
Where browser storage works, the SDK saves only an encrypted token in sessionStorage with a non-exportable key in IndexedDB, allowing a normal same-tab reload or replacement Service to restore.
See [SDK behavior](events-sdk.md#behavior) for storage scope and limitations.
The service never reads or sets the former restore cookie and never falls back to another cookie for restore.

**App session.**
Held by one Data App page as a bearer in memory.
It records the identity, app ID and attribution, and expires when the sign-in session's limit is reached.
Its bearer is a random value; Postgres stores only its hash.
Closing the page discards the bearer and ends nothing on the server.

An operator can revoke every session for an identity, including its restore tokens.
SDK `signOut()` drops the active page credentials and cancels pending authentication and retries, while retaining the private restore token.
A later `restore()` or authenticated request on that same Service can reuse the token.
A saved encrypted token also remains available to a replacement Service in the same storage scope.
Local sign-out does not revoke server sessions or sign out of Tableau.

## App sign-in

On startup, a Data App tries `service.restore()` and shows the selected account on success.
When restore resolves `false`, it offers a viewer click to start sign-in.
Availability failures offer a retry.
Its top-level popup can reuse the viewer's first-party sign-in while the session, site trust and admission remain valid.
TDAS applies the active rules to protected requests even when the session predates activation.

### Restore

A fresh Service first tries to load its saved encrypted restore token, where browser storage is available.
Without a usable saved or in-memory token, `service.restore()` resolves `false` locally and sends no request.
After selecting a token, that Service never loads a different viewer from storage, including after HTTP 401.
With a token, it calls `POST /v1/session/restore` using `credentials: "omit"` and JSON `{restoreToken, appId, attribution}`.
Attribution contains the declared site content URL, workbook and view read from the page.
For a valid token and sign-in session on a trusted site, the service checks admission, runs [verify app location](#verify-app-location), records the app and returns `{bearer, session}` without a prompt.
With a valid app declaration, missing, malformed, unknown, expired or revoked tokens return `401 sign-in-required`.
An admission refusal returns `403 admission-denied`.
Unavailable admission returns `503 admission-unavailable`.
The SDK resolves `false` on 401 or 403 and clears active page credentials.
HTTP 401 also clears this Service's restore token, while 403 retains restore ability.
The SDK removes matching saved ciphertext only while sessionStorage is accessible and can be changed.
If storage cannot be cleared and access later returns, a later load can try the earlier token, which still requires service acceptance.
Show the restored account before enabling protected actions.
Other failures reject and leave the token available for a later attempt.
Concurrent restores on one Service share one request.
The [SDK](events-sdk.md#behavior) lets the app offer interactive sign-in when restore returns `false`.

### First sign-in

When interactive sign-in is needed, call `signIn()` directly from a viewer action such as a click.
The SDK opens a blank popup synchronously before asynchronous proof creation or network calls, then navigates it to the returned sign-in URL.

1. The SDK creates a random proof and asks the service to start an app sign-in, sending the proof's hash, the app ID and the declared attribution.
2. The service stores a short-lived app sign-in transaction and returns its ID.
3. The SDK navigates the already opened popup to the service's app sign-in page for that transaction.
4. If the browser has no admitted sign-in session, the popup runs [Tableau Cloud sign-in](#tableau-cloud-sign-in).
5. The service issues a one-time completion code bound to the transaction, and the popup posts it to its opener and closes.
6. The SDK redeems the completion code together with its proof, using `credentials: "omit"`.
   The JSON response carries `{bearer, restoreToken, session}` for that Service instance.
7. The SDK attempts a bounded encrypted save before `signIn()` resolves (SDK).
   Unavailable browser storage leaves interactive sign-in and in-memory renewal working.

The completion code is useless without the proof, which the SDK sends only to the service during redemption.
The popup posts the code only to the window that opened it, and refuses to run a transaction when it has no opener, so a link sent to a viewer cannot complete someone else's sign-in.
Neither the bearer nor the restore token appears in a URL or a cross-window message.
Each concurrent Tableau sign-in transaction uses its own browser-binding cookie, selected by a hash of its OAuth state.
Finishing one window clears only its own transaction cookie.
Console operator consent likewise binds its verifier cookie to the individual operator-sign-in transaction.
Transactions expire after ten minutes, and a completion code can be redeemed once.
If reading the app sign-in transaction, starting Tableau sign-in or completing the popup fails, the popup displays an error page and reports its stable code to its opener.
An unexpected service failure reports `internal-error` without internal details.
The SDK rejects `signIn()` with that code and closes the popup, so the app can offer another sign-in attempt.
Without an opener, the error page stays visible.

When the browser already has a valid, admitted sign-in session, the popup skips the Tableau sign-in prompt.

### Data App transport

All Data App API calls omit credentials, including redemption and restore.
CORS uses `Access-Control-Allow-Origin: *`, never reflects the request origin and never sends `Access-Control-Allow-Credentials`, including for an opaque `Origin: null`.
Top-level sign-in, connection and download windows retain their first-party cookies.
The separate operator console cookie is accepted only by same-origin admin routes.

### What restore trusts

Restore trusts the explicit token and the current admitted Tableau identity on its parent sign-in session.
The SDK keeps its selected token private and scopes saved ciphertext by normalized TDAS origin and app ID within the browser storage scope.
Same-origin code with equivalent storage access can use the browser key.
A non-exportable key does not isolate the token from that code.
The server does not bind that token to a declared app ID or prove the calling app's site.
App ID, site and workbook remain attribution under [verify app location](#verify-app-location).

### Verify app location

Restore and redeem both run one named step, "verify app location", before they issue a bearer.
It decides what the service knows about where the calling app runs.
It records the declared app ID, site content URL, workbook and view as attribution only and reports the location as unverified.
The bearer's authority comes from the admitted Tableau identity on a trusted site, never from the declared attribution.
A check that proves the app's location would replace this step's body without changing its callers or any other component.

## App registry

The app ID is a label the Data App declares: a printable string of 1 to 200 characters, with each attribution field up to 1,000.
The first app sign-in or restore with a new app ID records it, and every app session records the app ID and declared attribution.
The registry gives operators a list of apps with first seen, last seen, sites, workbooks and session counts.
It is attribution, not access control; no request is refused because of its app ID.

## Operators

An operator is a named identity with authority over the whole installation.
An operator record is first named by deployment, site content URL and Tableau username.
On that person's first verified sign-in to that site, the record binds to their site ID and user ID, and from then on the name is never matched.
No Tableau role makes anyone an operator.
Operators add and remove other operators through the operator API.
The last operator cannot be removed through the API.

Operators need current admission at sign-in, consent, code redemption and on every operator request.

- **Console** uses a fixed console destination and a protected operator cookie, as specified in [console](console.md).
- **Browser tools** open the service's operator sign-in page in a popup with `?mode=popup` and receive an operator bearer the same way the SDK redeems a completion code.
- **The command-line tool** uses a loopback sign-in, as many developer command-line tools do.
  It listens on a random port on `127.0.0.1`, creates a PKCE verifier, and opens the browser at the service's operator sign-in page with the loopback address and the PKCE challenge.
  The operator signs in with Tableau if needed and approves on a consent screen that states operator access.
  The service redirects to the loopback address with a one-time code, and the CLI redeems the code with its verifier for an operator bearer, which it stores in the host's credential store.
  The code reaches only the machine that started the sign-in, so a link sent to an operator cannot hand operator access to someone else.

Operator bearers come only from the operator sign-in page, which runs in a top-level service window and asks the operator to approve operator access.
App sessions, including restored ones, never carry operator authority, so a Data App that restores an operator's session cannot use the operator API.
The operator API checks the resolved bearer or cookie identity against the operators table on every call.
Operator bearers expire with the operator's sign-in limit.

### Recovery

The `tdas-admin operators add --deployment <id> --site <content-url> --user <username>` command, run on the service host with the service's own settings, adds a named operator record without any sign-in.
It is the only path that changes operators without an operator session, and it writes an audit record.
The recovered operator still needs admission.
If the policy blocks access, the deployment owner can [activate a corrected policy](#activate-or-roll-back-a-policy) from the host without using the console.

## Bootstrap

The API accepts bootstrap JSON inline in `BOOTSTRAP` or reads it from the file named by that setting.
The configuration contains the following fields.

- deployments: ID, kind and pod origin;
- the first trusted site: deployment ID and content URL;
- the first operator: deployment ID, site content URL and username;
- the service's public origin, optional when `PUBLIC_ORIGIN` is set;
- the sign-in limit, if not the default.

Deployments are applied on every start of the API role, because they describe the installation rather than runtime data.
The first site and first operator are applied only while their table is empty.
After that, trusted sites and operators are runtime data and bootstrap entries for them are ignored with a log line naming the ignored fields.

## Failure and recovery

| Failure | Behavior |
| --- | --- |
| Tableau sign-in unavailable | New sign-ins fail with `tableau-unavailable` and existing sessions still require current admission. |
| User signs in to an untrusted site | Sign-in fails with `site-not-trusted`, naming the site content URL. |
| Trusted site omitted or account fails its rule | For `403 admission-denied`, check the site LUID, exact username binding and group membership. |
| Evidence unavailable or active revision mismatch | For `503 admission-unavailable`, check host configuration and Tableau group diagnostics before retrying. |
| Popup blocked | The SDK reports `popup-blocked` so the app can ask for another click. |
| Popup closed before completion | The SDK reports `popup-closed`; the transaction expires. |
| Sign-in limit reached | Restore and the next request return `sign-in-required`; the app calls `signIn` again from a viewer action. |
| Page reload or replacement Service | Try restore from the saved encrypted token. Without usable storage or a valid token, offer sign-in from a click. Availability errors offer retry. |
| Every operator locked out | [Restore an operator and check admission](#recovery) on the host. |

## Extension

- A new deployment kind is a `DeploymentAdapter` with `authorizationUrl` and `complete` that returns the same identity.
- A proof of the app's location replaces the body of [verify app location](#verify-app-location).
