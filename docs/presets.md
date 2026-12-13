# Provider catalog and code extensions

The catalog owns JSON data templates in src/catalog/templates/ that prefill independent runtime connection definitions.
The owning module validates the JSON with the shared definition schemas at startup, and the service build copies the JSON beside the compiled loader.
Blank top-level setup stays absent from catalog defaults, while required nested identifiers and generic endpoint values use explicit placeholders.
Run npm run examples:slack to regenerate the Slack example definitions from the same JSON source.
A template does not execute authentication code, and catalog edits never mutate existing definitions.
Operators can start from a template or configure the same finite protocol schema from scratch.

## Template fields

| Field | Does |
| --- | --- |
| id, name, description | Identify the catalog entry without implying runtime provider identity. |
| definition | Prefill hosts, ownership, acquisition, client authentication and credential placement. |
| response mappings | Extract nested tokens, scopes, expiry and optional account metadata. |
| account lookup and revocation | Describe fixed requests using shared outbound transport. |
| credential import | Map JSON fields into the owner credential and compare an imported token endpoint. |
| webhook | Select finite verification, handshake and event extraction primitives. |

Templates contain no real tenant IDs, deployment URLs, audience sites, credentials or personal setup data.
The runtime connection definition is the source of authority after creation.

## Inspect the installed catalog

After sign-in, request `GET /v1/discovery` with the app or operator bearer and follow `links.providerCatalog` with that same bearer for the package versions, operation descriptions and connection requirements shipped with the release.
A signed-in Service can use `service.request("/v1/tools/providers/index.json")`.
The JSON reference requires a bearer in either HTML mode and does not require a provider connection.
After operator sign-in, use the CLI to inspect available setup templates and the deployed packages' operation schemas.

```sh
tdas catalog list
tdas catalog show jira-cloud-oauth
tdas packages list
tdas packages search invoice --limit 20
tdas packages show jira
tdas packages operations slack files
tdas packages operation slack.files.upload-report
```

The cross-package search returns matching names, descriptions and contract majors in stable name order.
Use its `nextAfter` value with `--after` and the same search terms for the next page.
The default page size is 25 and the maximum is 100.
The last command returns the selected operation’s input, output, example, binding options and connection requirements.
The same commands work before the operator creates a connection definition.

## Templates

Each guide describes provider-specific setup and available operations.
Use `tdas catalog list` to see the individual template IDs, including separate credential types for the same provider.

| Provider | Data App guide |
| --- | --- |
| Slack | [Web API methods and events](slack-capabilities.md), [organization reporting](slack-enterprise.md) and [files and signed commands](slack-workflows.md) |
| GitHub | [Repository, pull request, issue and CI reporting](github.md) |
| Jira Cloud | [JQL searches, issue creation and project metadata](jira.md) |
| Linear | [GraphQL projects, teams, cycles and issues](linear.md) |
| Claude API | [Messages, structured output and asynchronous batches](anthropic.md) |
| OpenAI API | [Responses, Codex models and embeddings](openai.md) |
| MuleSoft | [Exchange, US and EU runtime inventory and API gateway credentials](mulesoft.md) |
| Salesforce | [sObject metadata, SOQL and record changes](salesforce.md) |
| Airtable | [Base metadata and record operations](airtable.md) |
| Notion | [Data sources, pages and blocks](notion.md) |
| Google Workspace, Analytics and BigQuery | [Sheets, SQL, Drive, Calendar and GA4](google.md) |
| Microsoft Graph | [OneDrive, Excel and SharePoint](microsoft-graph.md) |
| Databricks | [SQL statements, warehouses and Unity Catalog](databricks.md) |
| Snowflake | [SQL execution and result partitions](snowflake.md) |
| HubSpot | [CRM reporting, associations and record changes](hubspot.md) |
| FRED and ALFRED | [Economic series and historical vintages](fred.md) |
| US Census | [Data dictionaries, geographic hierarchies and observations](census.md) |
| Sentry | [Issue activity, releases and event counts](sentry.md) |
| USGS Earthquake Hazards | [Seismic feeds, event counts and geographic queries](usgs.md) |
| Smartsheet | [Sheet rows, columns, workspaces and reports](smartsheet.md) |
| World Bank | [Country and indicator datasets](worldbank.md) |
| Stripe | [Billing, payment and payout reporting](stripe.md) |
| ServiceNow | [Business table records and changes](servicenow.md) |
| Zendesk | [Ticket operations and incremental exports](zendesk.md) |
| GitLab | [Project, merge request and pipeline data](gitlab.md) |
| Asana | [Portfolio, project and task data](asana.md) |
| Shopify | [Catalog, inventory and order reporting](shopify.md) |
| Gemini Developer API | [Content generation, tokens, models and embeddings](gemini.md) |
| Amplitude | [Event segmentation, retention and cohort inventory](amplitude.md) |
| Mixpanel | [Saved reports, retention, events and properties](mixpanel.md) |
| Dropbox | [File revisions, folder sync and search](dropbox.md) |
| Elasticsearch | [Index searches, fields and aggregations](elasticsearch.md) |
| OpenSearch | [Search results and aggregation accuracy](opensearch.md) |
| ClickHouse | [Bound queries and database metadata](clickhouse.md) |
| Grafana | [Dashboard, folder and data source inventories](grafana.md) |
| Airbyte Cloud | [Connections, streams and sync jobs](airbyte.md) |
| AssemblyAI | [Audio upload and asynchronous transcription](assemblyai.md) |
| DeepL | [Text translation, supported languages and usage](deepl.md) |
| Segment | [Source, destination, warehouse and tracking-plan metadata](segment.md) |
| PostgREST and Supabase | [Filtered rows and counts](postgrest.md) |
| Twilio Messaging | [Message delivery and media metadata](twilio.md) |
| Twilio SendGrid | [Category and delivery statistics](sendgrid.md) |
| Azure DevOps | [Projects, work items, builds, releases and Analytics OData](azure-devops.md) |
| Brevo | [Transactional and campaign email analytics](brevo.md) |
| Intercom | [Workspace contacts, companies and conversations](intercom.md) |
| Pinecone | [Vector indexes, namespaces, retrieval and upserts](pinecone.md) |
| Qdrant | [Collections, point counts, vector queries, retrieval and upserts](qdrant.md) |
| Trello | [Board, list, card and action reporting](trello.md) |
| Eurostat | [European dataset discovery and statistical observations](eurostat.md) |
| Harvest | [Time tracking and project reports](harvest.md) |
| Xero | [Tenant-bound invoices and financial reports](xero.md) |
| Cloudflare | [Zone discovery and HTTP traffic analytics](cloudflare.md) |
| Fastly | [Services, historical traffic and real-time statistics](fastly.md) |
| Metabase | [Collections, dashboards and saved-question results](metabase.md) |
| Redash | [Saved query metadata, cached results and dashboards](redash.md) |
| Mailchimp | [Audience, campaign and delivery reports](mailchimp.md) |
| QuickBooks Online | [Accounting reports and financial documents](quickbooks-online.md) |
| Klaviyo | [Campaign reporting and event-time metric aggregates](klaviyo.md) |
| Google Search Console | [Search performance, indexed URLs and sitemaps](search-console.md) |
| Google Ads | [Customer, campaign and ad-group performance](google-ads.md) |
| DocuSign | [Account and envelope reporting](docusign.md) |
| PandaDoc | [Documents, status and audit timelines](pandadoc.md) |
| Okta | [Directory, group membership and sign-in analytics](okta.md) |
| CKAN | [Open data discovery and DataStore queries](ckan.md) |
| Socrata | [Dataset metadata, filters and aggregates](socrata.md) |
| YouTube | [Channel discovery and daily analytics](youtube.md) |
| LinkedIn Marketing | [Account, campaign and creative reporting](linkedin-marketing.md) |
| National Weather Service | [Forecasts, observations and active alerts](nws.md) |
| Open-Meteo | [Forecasts, archived weather and geocoding](open-meteo.md) |
| New Relic | [Account metadata and bounded NRQL analytics](newrelic.md) |
| Pipedrive | [Deals, sales pipelines and stages](pipedrive.md) |
| Freshdesk | [Tickets, groups, customers and fields](freshdesk.md) |
| Honeycomb | [Aggregate queries and asynchronous results](honeycomb.md) |
| Bureau of Labor Statistics | [Labor series and observation footnotes](bls.md) |
| Energy Information Administration | [Energy series, facets and observations](eia.md) |
| CircleCI | [Pipelines, workflows, jobs and artifacts](circleci.md) |
| Prometheus | [Instant and range metric queries](prometheus.md) |
| Google Cloud Storage | [Object generations and structured report reads](google-cloud-storage.md) |
| Azure Blob Storage | [Blob versions and conditional report reads](azure-blob-storage.md) |
| Amazon DynamoDB | [Partition queries and projected items](aws-dynamodb.md) |
| Amazon CloudWatch Logs | [Filtered and projected log events](aws-cloudwatch-logs.md) |
| Azure OpenAI | [Deployment-bound Responses and embeddings](azure-openai.md) |
| Amazon Bedrock | [Regional model inference and token counts](bedrock.md) |
| Square | [Locations, catalog, orders, payments and refunds](square.md) |
| SAP S/4HANA Cloud | [Business partners and sales orders](sap-s4hana.md) |
| Oracle Fusion Cloud Financials | [Payables and receivables invoices](oracle-fusion.md) |
| Chargebee | [Customers, subscriptions, invoices and credit notes](chargebee.md) |
| Recurly | [Subscription and invoice updates](recurly.md) |
| Amazon Athena | [Existing query executions and results](aws-athena.md) |
| AWS Cost Explorer | [Account costs, dimensions and forecasts](aws-cost-explorer.md) |
| Crossref | [DOI records and research works](crossref.md) |
| OpenAlex | [Scholarly works, authors, topics and funders](openalex.md) |
| HCP Terraform and Terraform Enterprise | [Workspaces, runs and state versions](terraform.md) |
| Argo CD | [Application sync and health](argocd.md) |
| European Central Bank | [Daily reference exchange rates](ecb.md) |
| NOAA Climate Data Online | [Historical station and climate observations](noaa-cdo.md) |
| OpenFEMA | [Disaster declarations and public assistance](openfema.md) |
| Dremio Software | [SQL jobs and result pages](dremio.md) |
| Trino | [Reporting queries and coordinator pages](trino.md) |
| Contentful | [Content types and published entries](contentful.md) |
| Sanity | [Published dataset documents](sanity.md) |
| OECD | [SDMX datasets and observations](oecd.md) |
| U.S. Treasury Fiscal Data | [Federal debt and Treasury exchange rates](treasury.md) |
| Loki | [Log-derived metric queries](loki.md) |
| Buildkite | [Pipeline builds, jobs and artifact metadata](buildkite.md) |
| Fivetran | [Connection metadata, schemas and sync history](fivetran.md) |
| dbt Cloud | [Runs, artifacts, models and lineage](dbt-cloud.md) |
| Box | [Files, folders, comments and metadata templates](box.md) |
| Looker | [LookML fields, dashboards and inline queries](looker.md) |
| monday.com | [Boards, items, columns and workspaces](monday.md) |
| Power BI | [Workspace inventory, semantic model queries and refreshes](powerbi.md) |
| PagerDuty | [Incident reporting, analytics and service inventory](pagerduty.md) |
| Datadog | [Metrics, events and log reporting](datadog.md) |
| Tableau | [Site-scoped inventory and personal access tokens](tableau.md) |
| BambooHR | [Directory and datasets](bamboohr.md) |
| BigCommerce | [Orders, catalog and refund reporting](bigcommerce.md) |
| WooCommerce | [Orders, product inventory and variations](woocommerce.md) |
| Greenhouse Harvest | [Jobs, openings and recruiting reports](greenhouse.md) |
| Microsoft Fabric | [Workspace and lakehouse inventory](microsoft-fabric.md) |
| Qlik Cloud | [Apps, collections and spaces](qlik-cloud.md) |
| OpenAI organization usage | [Daily API usage and costs](openai-usage.md) |
| Anthropic organization usage | [Claude API costs and Claude Code activity](anthropic-usage.md) |
| GBFS | [Bikeshare stations and availability](gbfs.md) |
| OpenAQ | [Air quality sensors and measurements](openaq.md) |
| Microsoft Teams | [Team channels, messages and report delivery](microsoft-teams.md) |
| Microsoft Planner | [Plan and task progress](microsoft-planner.md) |
| Google Workspace Reports | [Organization usage and activity](google-workspace-reports.md) |
| AWS Glue | [Catalog and job metadata](aws-glue.md) |
| Amazon Redshift Data API | [Schemas and approved query results](aws-redshift-data.md) |
| Google Cloud Monitoring | [Metric metadata and time series](google-cloud-monitoring.md) |
| Workato | [Recipe and job reporting](workato.md) |
| Salesforce Data 360 | [Metadata and bounded query reports](salesforce-data360.md) |
| Marketing Cloud Engagement | [Data extensions and business unit grants](salesforce-marketing-cloud.md) |
| Boomi | [Integration and execution reporting](boomi.md) |
| Qualtrics | [Survey metadata and coded responses](qualtrics.md) |
| SurveyMonkey | [Survey and choice summaries](surveymonkey.md) |
| Microsoft Dataverse | [Custom table reporting](microsoft-dataverse.md) |
| Discord | [Channel reports and notifications](discord.md) |
| Mattermost | [Team channel reports](mattermost.md) |
| Plaid | [Account snapshots, transaction sync and holdings](plaid.md) |
| GroqCloud | [Text and structured inference](groq.md) |
| OpenRouter | [Provider-bound model inference](openrouter.md) |
| Dynamics 365 Business Central | [Company, finance and inventory reports](dynamics365-business-central.md) |
| App Store Connect | [App versions and queued report metadata](app-store-connect.md) |
| eBay Sell | [Seller inventory and marketplace traffic](ebay-sell.md) |
| Collibra | [Governance assets and relations](collibra.md) |
| Atlan | [Asset search and lineage](atlan.md) |
| DataHub | [Dataset catalog metadata](datahub.md) |
| OpenMetadata | [Table catalog metadata](openmetadata.md) |
| STAC | [Earth Search and Planetary Computer imagery metadata](stac.md) |
| Google Merchant API | [Product status and commerce performance](google-merchant.md) |
| Google Play Developer Reporting | [Daily Android app quality metrics](google-play-reporting.md) |
| Domo | [Dataset schemas and CSV reports](domo.md) |
| ArcGIS Feature Services | [Layers, attributes and statistics](arcgis-features.md) |
| OGC API Features | [Collection and feature reporting](ogc-features.md) |
| Azure Monitor Logs | [Workspace log aggregates](azure-monitor-logs.md) |
| Figma | [Folders, files, versions and components](figma.md) |
| Amazon S3 | [Signed bucket listings, metadata and conditional report reads](amazon-s3.md) |
| Bitbucket Cloud | [Pull requests, deployments and pipelines](bitbucket.md) |
| Docker Hub | [Public repository and image tags](docker-hub.md) |
| Kubernetes | [Namespace workload inventory and resource quantities](kubernetes.md) |
| SEC EDGAR | [Filings and XBRL facts](sec-edgar.md) |
| USAspending | [Federal awards, agencies and spending](usaspending.md) |
| Adobe Analytics | [Report suite components and metrics](adobe-analytics.md) |
| Adobe Marketo Engage | [LaunchPoint machine grants, lead activity feeds and programs](marketo.md) |
| Pinterest Ads | [Campaign and account analytics](pinterest-ads.md) |
| Slack interactive reports | [Menu suggestions and modal validation](slack-block-kit.md) |
| Meta Marketing | [Ad accounts, campaigns and insights](meta-marketing.md) |
| Slack public metadata | [Audit vocabulary and OpenID metadata](slack-public.md) |
| Cisco Webex | [Rooms, meetings and attendance](webex.md) |
| Zoom | [Meeting occurrences, attendance, recording metadata and account reports](zoom.md) |
| Cohere | [Embeddings and document reranking](cohere.md) |
| Mistral AI | [Chat, structured responses and embeddings](mistral.md) |
| Hugging Face Hub | [Public model and dataset metadata](huggingface-hub.md) |
| Confluence Cloud | [Spaces, pages and CQL search](confluence.md) |

Using the app's existing signed-in Service, read the package operations.

```js
const catalog = await (await service.request("/v1/tools/providers/index.json")).json();
const jiraOperations = catalog.packages.find((pkg) => pkg.id === "jira")?.operations;
console.log(jiraOperations?.map((operation) => operation.name));
```

The [Slack capability index](slack-capabilities.md) lists native API facts and the operation bindings available to a Data App.

### Slack bot

- Uses authorization_code with a shared connection by default.
- API hosts are https://slack.com/api and https://files.slack.com.
- Requests bot scopes in scope and reads the top-level bot token.
- Maps token expiry and refresh credentials, and treats an HTTP 200 response with ok:false as a failure.
- Describes account lookup, revocation and timestamped raw-body HMAC verification as data.

### Slack user

- Uses authorization_code with personal ownership by default.
- Requests user_scope and reads the initial token from authed_user, with a distinct refresh-response mapping.
- Keeps the same Slack API/file hosts and verification primitives.
- A Data App can use shared bot and personal user definitions side by side, without an SDK provider branch.

The nested user token and scope distinction follows [Slack OAuth installation](https://docs.slack.dev/authentication/installing-with-oauth/), and refresh responses follow [Slack token rotation](https://docs.slack.dev/authentication/using-token-rotation/).
Use a static definition with these hosts when a token is entered directly; a missing client ID never changes the configured grant method.
A failed account lookup is informational, and failed remote revocation does not keep the local credential.

### Google service account

- Uses jwt_bearer with RS256 and an explicit token audience and endpoint.
- Maps client_email, private_key and private_key_id from service-account JSON into the owner-bound credential.
- Compares imported token_uri with the configured endpoint rather than adopting it as a destination.
- Includes the exact global https://aiplatform.googleapis.com host and the constrained https://*-aiplatform.googleapis.com regional pattern.

The service-account assertion exchange follows [Google's OAuth service-account protocol](https://developers.google.com/identity/protocols/oauth2/service-account).
The service does not provision projects, IAM grants, keys, models or provider resources.
Live calls require an authorized project, service-account identity, model and location supplied for that test.

### Generic API key

- Uses static acquisition with explicit bearer, named header, query parameter or HTTP Basic placement.
- A definition using `webhook-url` accepts one sealed endpoint under its configured HTTPS base and permits root POST requests.
- Accepts a shared operator credential or a personal owner credential through the same connections owner.

### Generic OAuth 2.0

- Uses authorization_code with configurable endpoints, PKCE, client authentication, scopes and response mappings.
- Describes provider differences as finite data rather than scripts or an arbitrary expression language.

## Native request recipes

A definition can include several exact hosts and constrained wildcard hosts.
Select a concrete host in the native request; never send the wildcard literal as the selection.

```ts
const file = await service.fetch("workspace-chat", "/files/example", {
  headers: { "Tableau-Service-Host": "https://files.slack.com" }
});
const response = await service.fetch("models", "/v1/projects/PROJECT/locations/LOCATION/publishers/google/models/MODEL:streamGenerateContent?alt=sse", {
  method: "POST",
  headers: {
    "Tableau-Service-Host": "https://us-central1-aiplatform.googleapis.com",
    "Content-Type": "application/json"
  },
  body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Example prompt" }] }] })
});
const reader = response.body?.getReader();
```

PROJECT, LOCATION and MODEL are placeholders for an explicitly authorized provider test.
The Data App owns response parsing and UI; a response stream remains a native stream.
For a global call select the exact global host and the matching provider path.
For a personal definition call service.connect for authorization_code, or service.setCredential with a typed owner credential, before the same native request.
A shared definition is connected by an operator and requires no provider sign-in by each viewer.
The [Slack example](../examples/slack/README.md) demonstrates shared and personal use.

## Failure and extension

Invalid template data fails catalog validation rather than partially populating a definition.
A provider using supported methods requires only another data template.
A genuinely new acquisition or verification protocol adds one shared engine primitive with bounded contracts and behavioral tests.
Provider operations and Job handlers are explicit code extensions.
An independently built provider package can import `defineOperation` and `ProviderPackage` from `tableau-data-app-service/provider`.
The package declares an ID, package version, supported TDAS API major and qualified operation names under its ID.
Each operation declares a contract major, description and JSON-compatible validation schemas for input, output and nonsecret options.
An operation can set `exactInputIntegers: true` to reject HTTP input integer literals whose value would change when serialized upstream, while retaining exact numeric values and ordinary fractional number semantics.
It can require particular authentication methods, ownership, configured API destinations, credential placement kinds or a connected provider.
For destinations selected from nonsecret options, an operation can declare `requiredApiHosts(options)` to return the concrete API bases every invocation needs.
The selector receives parsed options and should reuse the handler's destination helper.
Binding validation and operation readiness compare these bases with the definition using the router's host and base-path matching rules.
AWS JSON selections must also match the definition's signing service and region.
The deployment imports trusted provider packages explicitly in `src/extensions/index.ts`; duplicate or invalid descriptors prevent startup.
Templates prefill native setup independently of the packages present in an installation.

An operator can follow a package's `href` in authenticated discovery to list its operation contracts, examples, options and connection requirements.
The package index contains deployment descriptors and can be read before creating a definition.

An operator attaches an installed operation under a definition's `operations` map.
AWS JSON operations declare their required AWS service in the package contract.
A binding must use a matching regional signing definition.

A binding records the operation's contract major, `enabled` flag and typed nonsecret options.
Options are normalized before saving and must remain valid and unchanged when parsed again after a JSON round trip.
Defaults, trimming and removal of extra properties are supported when their normalized result is stable.
On reload, schema defaults may fill missing fields, but validation cannot change or remove saved values before selecting hosts or invoking the handler.
An unstable transformation is rejected with `stable-json-options` before saving; a previously saved unstable binding is unavailable until its options or package schema are corrected.
Use `tdas definitions bind <id> <operation> [<options.json>]` to enable one operation at its installed contract major or change its nonsecret options.
Omitting the options file preserves existing options and uses an empty object for a first binding.
Supplying the file replaces that operation's options.
Use `tdas definitions unbind <id> <operation>` to remove a binding.
Both commands preserve the rest of the map, check the version before writing and leave the version alone when the requested state already holds.
Use `tdas definitions update <id> <changes.json>` or the versioned definition PATCH to replace the operation map in one request.
To detach a binding and retain the options, submit the same entry with `enabled: false`.
Reattaching retained options preserves their saved values; supply replacement options to correct an unavailable binding.
Redefinition carries existing bindings forward disabled until the operator explicitly reattaches them.
Write provider credentials through the definition's existing secret and credential fields.

An attached handler receives typed input, its definition's options, a cancellation signal and `upstream.request({method, path, host?, headers?, body?})`.
Upstream sends use the caller's connection, the captured definition generation and the native router's destination and redirect rules.
Discovery shows attached operations, their schemas and their caller-specific availability.
Native requests continue to use the definition and connection directly.
