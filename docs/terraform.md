# HCP Terraform and Terraform Enterprise metadata

`terraformProvider` exposes five read-only metadata operations.
Use `hcp-terraform-token` at `https://app.terraform.io/api/v2`, or `terraform-enterprise-token` with its reserved tenant.invalid placeholder replaced by one exact trusted HTTPS Enterprise API base ending `/api/v2`.
Bind the same apiBase and one organization in operation settings.
Tokens stay in the connection engine and use bearer Authorization headers, with JSON:API response negotiation.
No OAuth issuance, password exchange, cross-host download or state-host authorization is configured.
See [official API overview and authentication](https://developer.hashicorp.com/terraform/cloud-docs/api-docs).

Use a token identity with only the required organization/workspace read permissions.
HCP Terraform and Enterprise share the documented API family, but Enterprise release support and licensed features may differ.
No alternate HCP regional destination is inferred from the default template; configure a separately verified exact API destination for other supported deployments.
Private-network Enterprise installations still require the service's destination policy.

Configure workspaces as exact `{id, name}` bindings before enabling workspace-specific operations.
The default list is empty and permits organization-scoped workspace discovery only.
Workspace reads check the configured ID/name, and run reads verify the returned workspace relationship belongs to that allowlist.
Inputs cannot choose a different organization, API host or state download endpoint.
State-version listing uses both the fixed organization name and the configured workspace name, because that endpoint filters by names rather than workspace ID.
Each returned state version must identify the requested workspace ID in its workspace relationship, or the entire page fails.
Keep these bindings current if an operator renames a workspace.

| Operation | Projected metadata |
| --- | --- |
| terraform.workspaces.list | Workspace ID/name, version, execution mode, dates and basic configuration flags |
| terraform.workspaces.get | One bound workspace |
| terraform.runs.list | Run ID/status/dates/change/destroy/plan flags for a bound workspace |
| terraform.runs.get | One run with an allowlisted workspace relationship |
| terraform.state-versions.list | Version ID/serial/status/dates/size/intermediate flag |

Lists accept page and pageSize, bounded locally to 100 rows per invocation.
Lists retain supplied JSON:API pagination metadata except on an empty state-version page, where no row identifies the workspace that owns the totals.
The provider discards response links.
Use next-page with the same context for a later explicit request; no automatic pagination or retry occurs.
Workspace searchName maps to the provider's fuzzy name search and is discovery, not exact selector resolution.
See [workspaces](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/workspaces).

Run listing uses the documented default operation filter, which excludes plan_only runs unless explicitly requested by a broader native query.
This package does not silently claim that its list contains every speculative plan.
Run statuses are provider strings rather than guessed execution outcomes.
The workspace-runs endpoint has a documented tighter rate limit than many other API endpoints.
See [run listing and semantics](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/run).

State-version metadata requires upstream permission to read state versions.
The definition audience can also use the native API at the configured Terraform base with the same token, including access to raw state when its workspace permissions allow it.
Limit the token’s workspace permissions and include only sites trusted with that access in the definition audience.
The provider response can contain signed hosted download URLs, resource details and other state metadata; the operation discards them before returning its result.
It never downloads raw, JSON or sanitized state, follows hosted upload/download URLs, retrieves outputs, or reads variable values.
No state file contents, resources, module/provider inventories, commit URLs or user-authored messages are returned.
See [state-version permissions, filters and response fields](https://developer.hashicorp.com/terraform/cloud-docs/api-docs/state-versions).

HTTP errors, permission denials, malformed envelopes and mismatched resources fail explicitly through the bounded shared error contract.
HTTP 429 retains safe Retry-After metadata when supplied and never causes replay.
Bodies are capped at 8 MiB.
An empty authorized list remains empty without implying that hidden or inaccessible workspaces do not exist.
No plan, apply, discard, lock, unlock, cancellation, state upload or configuration mutation is exposed by the named operations.

`test/terraform.test.ts` has synthetic real-template tests over both HCP/Enterprise definitions, all routes, tenant/name filters, safe projections, workspace relationships and failure boundaries.
No real token, organization, run, state version or Enterprise instance was accessed.
