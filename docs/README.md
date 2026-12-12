# Documentation

Start with [Product](product.md) for the viewer and operator journeys, or [Architecture](architecture.md) for the service's running roles, dependencies and trust boundaries.
Use the [system map](specification.html#system) to follow calls between components and the [module guide](specification.html#modules) to inspect a component's responsibilities and failure handling.
Both views work offline when you download and open `docs/specification.html` in a browser.

On a running installation, open `/v1/discovery`.
Follow `links.documentation` for that release's interactive guide when `TOOLS_HTML_ENABLED=true`.
HTML tools are disabled by default.
After signing in, request discovery through the SDK or CLI and follow `links.providerCatalog` with the same bearer for the package index.
A browser tab without a bearer receives only bootstrap information, regardless of its sign-in cookies.
For a first Data App, follow the Slack example in the repository and adapt the [Slack request recipes](slack-recipes.md) to your view.
The [provider catalog](presets.md) describes editable connection templates and optional named operations.
See [public preview verification](verification.md#public-preview-verification) for live provider coverage.
For an installation, start with [Running](running.md) and [Verification](verification.md).
[specification.json](../specification.json) lists the documents embedded in the interactive guide.

## Service guides

| Document | Owns |
| --- | --- |
| [Product](product.md) | What the service does, who uses it, journeys, and what it does not include. |
| [Architecture](architecture.md) | Topology, trust boundaries, components and dependency direction. |
| [Shared contracts](contracts.md) | Types and rules shared across components. |
| [Identity](identity.md) | Tableau sign-in, sessions, app sign-in, app location limitations, operators and bootstrap. |
| [Connections](connections.md) | Definition, application-secret and owner-credential boundaries, setup and generations. |
| [Provider protocol data](provider-protocol.md) | Typed acquisition, client authentication, response mapping, import, hosts and inbound verification. |
| [Provider catalog](presets.md) | Independent templates, provider recipes and code extension boundaries. |
| [Operator console](console.md) | Optional two-tab UI, shared operator transport and failure states. |
| [Metrics](metrics.md) | Minute counts, merged histograms, freshness, boundedness and loss semantics. |
| [Routing](routing.md) | Native request forwarding, streaming and destination checks. |
| [Relational Storage](storage.md) | Opt-in PostgreSQL workspaces, SQL authoring, GraphQL data access and sharing. |
| [Files](files.md) | Optional workspace-scoped file objects backed by an S3-compatible bucket, GCS or one persistent local directory. |
| [Jobs](jobs.md) | Durable work. |
| [Events and SDK](events-sdk.md) | Live events and the browser SDK. |
| [Persistence and operations](operations.md) | Tables, TLS, sealing keys, configuration and health. |
| [API](api.md) | HTTP routes, authentication and purpose. |
| [Flows](flows.md) | End-to-end sequences. |
| [Verification](verification.md) | What the automated tests cover, what is not verified live, and known limitations. |
| [Running](running.md) | Install, configure, run and operate. |
| [Heroku](heroku.md) | Run TDAS on Heroku using the included Procfile. |

## Provider guides

| Provider | Guide covers |
| --- | --- |
| [Slack capability index](slack-capabilities.md) | Method and event discovery, named operations and attachment. |
| [Slack workflows](slack-workflows.md) | File uploads, interactive surfaces and signed callback delivery. |
| [Slack recipes](slack-recipes.md) | Native SDK examples for reporting and collaboration. |
| [Slack organization reporting](slack-enterprise.md) | Audit Logs, SCIM, Legal Holds and Status endpoints. |
| [GitHub](github.md) | Repository, issue, pull request, release and CI reporting operations. |
| [Jira Cloud](jira.md) | Project and field discovery, issue creation, JQL search and comments. |
| [Linear](linear.md) | GraphQL issue tracking, project and team workflows using personal credentials. |
| [Claude API](anthropic.md) | Discover models, generate a Claude message and count input tokens. |
| [OpenAI Responses API](openai.md) | Discover API models, run Codex-capable inference and inspect usage. |
| [MuleSoft Anypoint Platform](mulesoft.md) | Find Exchange assets and inspect organization, environment and CloudHub inventory. |
| [Salesforce Platform REST](salesforce.md) | Discover Salesforce objects, query records and apply individual record changes. |
| [Airtable records and metadata](airtable.md) | Find bases and tables, page through records and submit bounded record changes. |
| [Notion workspaces](notion.md) | Search shared content, query data sources and edit pages and blocks. |
| [Google Workspace, Analytics and BigQuery](google.md) | Work with spreadsheets, SQL, Drive inventory, Calendar availability and GA4 reports. |
| [Microsoft Graph](microsoft-graph.md) | Read OneDrive, Excel and SharePoint data or report on Entra users, groups, sign-ins and directory audits. |
| [Databricks SQL and Unity Catalog](databricks.md) | Browse warehouses and catalog tables, execute SQL statements and read inline results. |
| [Snowflake SQL API](snowflake.md) | Run and inspect SQL statements and read compressed result partitions. |
| [HubSpot CRM](hubspot.md) | Search CRM objects, inspect properties and associations and submit record changes. |
| [FRED and ALFRED](fred.md) | Find economic series and compare observations across real-time periods and vintages. |
| [World Bank Indicators](worldbank.md) | Compare country indicators and inspect statistical sources, regions and income groups. |
| [Stripe reporting](stripe.md) | Read customers, invoices, subscriptions, payments, payouts, catalog prices and balance activity. |
| [ServiceNow Table API](servicenow.md) | Read selected business tables and apply field-limited record updates. |
| [Zendesk Support](zendesk.md) | Explore tickets, queues, comments, incremental exports and conditional updates. |
| [GitLab engineering data](gitlab.md) | Read project, issue, merge request and pipeline data and manage issue notes. |
| [Asana projects and tasks](asana.md) | Browse workspaces, portfolios and projects and manage task records and stories. |
| [Shopify commerce reporting](shopify.md) | Read products, variants, inventory, locations and order summaries. |
| [Confluence Cloud](confluence.md) | Search spaces and pages, inspect labels and update a selected page version. |
| [Datadog](datadog.md) | Read metrics, logs, events and service inventory with scoped API and application keys. |
| [Power BI](powerbi.md) | Discover workspaces and semantic models, run DAX queries and inspect refreshes. |
| [Box](box.md) | Browse file metadata, folders, versions, collections, comments and search results. |
| [Mixpanel](mixpanel.md) | Query saved Insights reports, retention, events and property values with a service account. |
| [Gemini Developer API](gemini.md) | Discover models, count tokens, generate content and create embeddings. |
| [Amplitude](amplitude.md) | Query event segmentation, user counts, retention and cohort metadata. |
| [USGS earthquake data](usgs.md) | Map earthquake feeds and query historical catalogs, counts and revisions. |
| [Smartsheet](smartsheet.md) | Read sheet rows, columns, reports and version-aware workspace inventory. |
| [PagerDuty](pagerduty.md) | Read incident activity, analytics, services and teams in the selected region. |
| [Looker](looker.md) | Discover LookML fields, inspect dashboards and run bounded inline queries. |
| [monday.com](monday.md) | Read board structure, typed column values, workspaces and paged items. |
| [US Census](census.md) | Discover dataset metadata and read geographic tables with preserved codes and annotations. |
| [Sentry](sentry.md) | Read project, issue, release and event-outcome data from the selected Sentry region. |
| [dbt Cloud](dbt-cloud.md) | Inspect environments, jobs, runs, manifest nodes and model lineage. |
| [Dropbox](dropbox.md) | Read file metadata, revisions, search results and folder change cursors. |
| [Elasticsearch](elasticsearch.md) | Read indexed fields, paginate search results and aggregate metrics. |
| [OpenSearch](opensearch.md) | Report on an authorized index using fields, search-after cursors and aggregations. |
| [ClickHouse](clickhouse.md) | Inspect schemas and execute operator-bound, parameterized analytical reads. |
| [Grafana](grafana.md) | Read dashboards, folders and projected data source metadata. |
| [Fivetran](fivetran.md) | Inspect connections, destinations, schema selections and sync history. |
| [Airbyte Cloud](airbyte.md) | Inspect connections, jobs, sources, destinations and stream properties. |
| [AssemblyAI](assemblyai.md) | Upload audio and inspect asynchronous regional transcription results. |
| [DeepL](deepl.md) | Discover translation languages, inspect usage and translate ordered text batches. |
| [Segment](segment.md) | Inspect workspace sources, destinations, warehouses and tracking-plan schemas. |
| [PostgREST and Supabase](postgrest.md) | Read scoped table projections and count matched rows in PostgreSQL HTTP APIs. |
| [Twilio Messaging](twilio.md) | Read regional message and media delivery metadata. |
| [Twilio SendGrid](sendgrid.md) | Read aggregate email statistics, category performance and subuser inventory. |
| [Azure DevOps](azure-devops.md) | Projects, work items, pipelines, releases and Analytics OData. |
| [Brevo](brevo.md) | Transactional and campaign email delivery statistics. |
| [Intercom](intercom.md) | Contacts, companies, conversations and conversation-part reporting. |
| [Pinecone](pinecone.md) | Index discovery, namespace statistics, vector queries, fetches and opt-in upserts. |
| [Qdrant](qdrant.md) | Collection metadata, filtered vector retrieval, counts and opt-in writes. |
| [Trello](trello.md) | Board, list, card and change reporting with board-bound reads. |
| [Eurostat](eurostat.md) | European dataset discovery, dimension dictionaries and observations with publication flags. |
| [Harvest](harvest.md) | Time tracking, projects, clients and project time reports. |
| [Xero](xero.md) | Tenant-bound invoices, accounting metadata and financial reports. |
| [Cloudflare](cloudflare.md) | Zone discovery and fixed-zone hourly HTTP analytics. |
| [Fastly](fastly.md) | Service inventory, historical traffic and real-time statistics. |
| [Metabase](metabase.md) | Collections, dashboards, saved questions and authorized query results. |
| [Redash](redash.md) | Saved query metadata, cached results and dashboards. |
| [Mailchimp](mailchimp.md) | Audience, campaign and aggregate delivery reporting. |
| [QuickBooks Online](quickbooks-online.md) | Realm-bound accounting reports and financial document metadata. |
| [Klaviyo](klaviyo.md) | Campaigns, messages, metrics and bounded event-time aggregates. |
| [Google Search Console](search-console.md) | Site and sitemap discovery, search analytics and indexed URL inspection. |
| [Google Ads](google-ads.md) | Customer discovery, campaign, ad-group and account performance reports. |
| [DocuSign](docusign.md) | Account and envelope discovery, status and audit reporting. |
| [PandaDoc](pandadoc.md) | Document status, metadata and audit timelines. |
| [Okta](okta.md) | Identity directory, group membership, system logs and sign-in reporting. |
| [CKAN](ckan.md) | Open data discovery, resource metadata and read-only DataStore queries. |
| [Socrata](socrata.md) | Fixed-dataset metadata, typed filters and aggregate queries. |
| [YouTube](youtube.md) | Channel discovery and daily channel or content-owner analytics. |
| [LinkedIn Marketing](linkedin-marketing.md) | Bounded account, campaign and creative performance reports. |
| [National Weather Service](nws.md) | Point locations, grid forecasts, reporting stations and active alerts. |
| [Open-Meteo](open-meteo.md) | Hourly forecasts, historical weather and geocoding for public and customer access. |
| [New Relic](newrelic.md) | Fixed-account NerdGraph discovery and bounded NRQL aggregates. |
| [Pipedrive](pipedrive.md) | Deals, pipelines and stage reporting on an authorized company domain. |
| [Freshdesk](freshdesk.md) | Ticket, company, group and field reporting for a support tenant. |
| [Honeycomb](honeycomb.md) | Bounded aggregate query creation, execution and result status. |
| [Bureau of Labor Statistics](bls.md) | U.S. labor time-series observations, provisional notes and source footnotes. |
| [Energy Information Administration](eia.md) | Energy series metadata, facet selections and paged observations. |
| [CircleCI](circleci.md) | Pipeline runs, workflows, jobs and artifact metadata. |
| [Prometheus](prometheus.md) | Fixed instant and range PromQL reports with typed samples. |
| [Loki](loki.md) | Fixed instant and range LogQL metric reports. |
| [Buildkite](buildkite.md) | Pipeline builds, job metadata and artifact inventories. |
| [Dremio Software](dremio.md) | Read bounded SQL job status and results. |
| [Trino](trino.md) | Submit a reporting query and follow coordinator result pages. |
| [Contentful](contentful.md) | Read content types and published entries. |
| [Sanity](sanity.md) | Query published documents in a selected dataset. |
| [OECD](oecd.md) | Inspect an OECD dataflow and read selected SDMX observations. |
| [U.S. Treasury Fiscal Data](treasury.md) | Read federal debt and Treasury exchange rates. |
| [Crossref](crossref.md) | Look up DOIs and page through published research metadata. |
| [OpenAlex](openalex.md) | Read and search research works, authors, topics and funders. |
| [Amazon Athena](aws-athena.md) | Read approved query executions and result pages. |
| [AWS Cost Explorer](aws-cost-explorer.md) | Query costs, dimensions and forecasts for a selected linked account. |
| [Argo CD](argocd.md) | Read application health and sync status in a selected project and namespace. |
| [HCP Terraform and Terraform Enterprise](terraform.md) | Read workspace, run and state-version metadata. |
| [European Central Bank](ecb.md) | Read daily reference exchange rates and their observation attributes. |
| [NOAA Climate Data Online](noaa-cdo.md) | Find climate datasets and stations and query historical observations. |
| [OpenFEMA](openfema.md) | Read disaster declarations and public assistance project records. |
| [Amazon DynamoDB](aws-dynamodb.md) | Read selected attributes and query an approved table partition. |
| [Amazon CloudWatch Logs](aws-cloudwatch-logs.md) | Read selected event fields in approved log groups and streams. |
| [Azure OpenAI](azure-openai.md) | Run Responses and embeddings against approved Azure deployments. |
| [Amazon Bedrock](bedrock.md) | Converse with a selected model and count prompt tokens. |
| [Square](square.md) | Read catalog, order, payment and refund reporting. |
| [Chargebee](chargebee.md) | Read subscription billing, invoices and credit notes. |
| [Recurly](recurly.md) | Page through subscription and invoice updates. |
| [SAP S/4HANA Cloud](sap-s4hana.md) | Read business partners and sales orders from a configured SAP tenant. |
| [Oracle Fusion Cloud Financials](oracle-fusion.md) | Read accounts payable and accounts receivable invoices. |
| [Google Cloud Storage](google-cloud-storage.md) | List object generations and read checksum-verified CSV or JSON reports. |
| [Azure Blob Storage](azure-blob-storage.md) | Inspect blob versions and read projected reports with conditional requests. |
| [Cohere](cohere.md) | Embed text and rerank documents with model and billing metadata. |
| [Mistral AI](mistral.md) | Complete text or structured chat and embed documents. |
| [Hugging Face Hub](huggingface-hub.md) | Search public model and dataset metadata and inspect individual records. |
| [Tableau](tableau.md) | Report on projects, workbooks, views and datasources at a verified Tableau site. |
| [Zoom](zoom.md) | Read past meeting instances, participants, recording metadata and account reports. |
| [Cisco Webex](webex.md) | Read rooms, meetings and host-authorized attendance. |
| [Meta Marketing](meta-marketing.md) | Read ad accounts, campaigns and attributed advertising insights. |
| [Slack public metadata](slack-public.md) | Read audit actions, event schemas and OpenID signing metadata. |
| [Pinterest Ads](pinterest-ads.md) | Report account and campaign performance with explicit attribution windows and currency. |
| [Slack interactive reports](slack-block-kit.md) | Respond to external-menu suggestions and validate signed report modals. |
| [Adobe Analytics](adobe-analytics.md) | Discover report components and run company- and report-suite-scoped analytics reports. |
| [Adobe Marketo Engage](marketo.md) | Page through activity feeds and read program metadata at a configured instance. |
| [Docker Hub](docker-hub.md) | Read public repository and image tag metadata, including platform digests. |
| [Kubernetes](kubernetes.md) | Read namespace-scoped workload inventory, replica status and resource quantities. |
| [SEC EDGAR](sec-edgar.md) | Read public filings and XBRL facts with unit, fiscal-period and accession context. |
| [USAspending](usaspending.md) | Find federal awards, spending over time and agency financial data. |
| [Amazon S3](amazon-s3.md) | List and verify fixed-bucket CSV, JSON and NDJSON reports with signed reads and explicit projections. |
| [Bitbucket Cloud](bitbucket.md) | Read workspace repositories, pull requests, commits and pipelines with scoped connections. |
| [BambooHR](bamboohr.md) | Read employee directory aggregates and operator-selected dataset reports. |
| [BigCommerce](bigcommerce.md) | Read store operations, order refund indicators and product inventory. |
| [WooCommerce](woocommerce.md) | Read order, product and variation reporting for an authorized store. |
| [Figma](figma.md) | Read design-system and file metadata, version histories and bounded node projections. |
| [Greenhouse Harvest](greenhouse.md) | Read job, opening, pipeline and organizational reporting with a Harvest v3 grant. |
| [Microsoft Fabric](microsoft-fabric.md) | Inspect workspace, item and lakehouse metadata with workspace-bound permissions. |
| [Domo](domo.md) | Browse datasets and project bounded CSV exports with expiring Domo credentials. |
| [ArcGIS Feature Services](arcgis-features.md) | Read layer schemas, bounded feature attributes and server-calculated statistics. |
| [OGC API Features](ogc-features.md) | Read collection metadata and bounded feature pages with native continuation. |
| [Azure Monitor Logs](azure-monitor-logs.md) | Read fixed activity, heartbeat and usage aggregates in a selected workspace. |
| [Qlik Cloud](qlik-cloud.md) | Read tenant-bound app, collection and space metadata through the Qlik Cloud REST API. |
| [OpenAI organization usage](openai-usage.md) | Read API completion usage and costs with a separately scoped organization reporting definition. |
| [Anthropic organization usage](anthropic-usage.md) | Read organization-level usage, costs and Claude Code activity with explicit units and freshness. |
| [Bikeshare availability](gbfs.md) | Read GBFS station inventory, bike availability and feed freshness. |
| [OpenAQ](openaq.md) | Read air quality sensor metadata and timestamped measurements with source units. |
| [Microsoft Teams](microsoft-teams.md) | Read bound team channels and deliver plain-text reports through a delegated connection. |
| [Microsoft Planner](microsoft-planner.md) | Read plan, task and bucket metadata and report progress with page coverage. |
| [Google Workspace reports](google-workspace-reports.md) | Read fixed customer usage metrics and projected application audit activity. |
| [AWS Glue Data Catalog](aws-glue.md) | Read catalog, column, job-run and data-quality metadata for bound AWS resources. |
| [Amazon Redshift Data API](aws-redshift-data.md) | Read schemas and approved statement results with explicit warehouse and statement identities. |
| [Google Cloud Monitoring](google-cloud-monitoring.md) | Read metric descriptions and bounded time series with native value types and explicit aggregation. |
| [Workato](workato.md) | Inspect recipes and projected job status and counts in a fixed region. |
| [Salesforce Data 360](salesforce-data360.md) | Read Data 360 entities and bounded reports using a verified tenant token exchange. |
| [Marketing Cloud Engagement](salesforce-marketing-cloud.md) | Read selected data extension metadata and rows in a configured business unit. |
| [Boomi](boomi.md) | Inspect integration process and execution metadata under an approved Boomi account. |
| [Qualtrics](qualtrics.md) | Read metadata and allowlisted coded responses for a fixed survey. |
| [SurveyMonkey](surveymonkey.md) | Read survey question metadata and aggregate closed-choice responses within a page. |
| [Microsoft Dataverse](microsoft-dataverse.md) | Read custom reporting table schemas, typed data and bounded server aggregates. |
| [Discord](discord.md) | Read selected channel metadata and optionally deliver plain-text reports. |
| [Mattermost](mattermost.md) | Read channel activity and send opt-in reports with a tenant-scoped bot. |
| [Plaid](plaid.md) | Read cached account snapshots, transaction changes and investment holdings with a sealed Plaid item. |
| [GroqCloud](groq.md) | List allowed models and run bounded text or structured inference on supported Groq models. |
| [OpenRouter](openrouter.md) | Run inference against an approved model and provider with explicit pricing and privacy controls. |
| [Dynamics 365 Business Central](dynamics365-business-central.md) | Read account, ledger and inventory metrics scoped to a tenant, environment and company. |
| [App Store Connect](app-store-connect.md) | Read existing app versions, analytics report requests and report instance metadata. |
| [eBay Sell](ebay-sell.md) | Read seller-bound inventory and daily marketplace traffic using a verified user token. |
| [DataHub](datahub.md) | Find datasets and read their schema and immediate lineage. |
| [OpenMetadata](openmetadata.md) | List tables and read column definitions for an approved schema. |
| [Collibra](collibra.md) | Inspect scoped governance assets, domains, types and one-hop relations. |
| [Atlan](atlan.md) | Read governed asset and glossary metadata and bounded one-hop lineage. |
| [STAC imagery catalogs](stac.md) | Browse satellite scene metadata and safely page through location and date searches. |
| [Google Merchant API](google-merchant.md) | Read product status, diagnostics and daily commerce performance with a fixed merchant account. |
| [Google Play Developer Reporting](google-play-reporting.md) | Read freshness and daily Android vitals crash and ANR metrics for a selected application. |

## Rebuild the offline view

The generator lives in `scripts/specification/`.
Install its pinned Markdown renderer outside the checkout and run from the repository root:

```sh
npm install --prefix /tmp/tdas-doc-tools --save-exact marked@16.4.2
REVIEW_MARKED=/tmp/tdas-doc-tools/node_modules/marked python3 scripts/specification/build.py
```

Do not hand-edit `specification.html`.
