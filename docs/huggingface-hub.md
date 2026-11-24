# Hugging Face Hub public metadata discovery

The `huggingfacehubProvider` package uses the anonymous shared `huggingface-hub` template with exact base `https://huggingface.co/api`.
It reads public repository metadata only and is separate from Hugging Face Inference Providers, dedicated endpoints, model execution and billed inference.
No token, login, paid account, private-repository access or gated-file acceptance is requested or implied.
The [official Hub API overview](https://huggingface.co/docs/hub/api) and [HfApi client reference](https://huggingface.co/docs/huggingface_hub/package_reference/hf_api) document model/dataset search and repository details.

| Operation | GET path | Purpose |
| --- | --- | --- |
| `huggingface-hub.models.search` | `/models` | One public model metadata search page |
| `huggingface-hub.models.get` | `/models/{namespace}/{repo}` | Public model identity/SHA/tags and available statistics |
| `huggingface-hub.datasets.search` | `/datasets` | One public dataset metadata search page |
| `huggingface-hub.datasets.get` | `/datasets/{namespace}/{repo}` | Public dataset identity/SHA/tags and available statistics |

Metadata retains public ID, commit SHA, timestamps, tags, task/library, gating/disabled flags and available downloads/likes.
It excludes model-card bodies, arbitrary config objects, code mappings, repository file contents and inference/provider URLs.
No weights, dataset rows, README, remote code, Xet/LFS files or download URLs are fetched or executed.
A public metadata record does not grant permission to download a gated repository or imply that its model/dataset licence suits the intended use.
Tags and publisher-provided metadata are untrusted declarations, not a security audit, provenance certification or quality endorsement.
Downloads/likes are provider metrics with collection windows/definitions, not scientific evaluation or guaranteed deployment popularity.
The current default-branch SHA helps record provenance but does not pin future detail requests automatically.

```ts
const page = await service.capability<{
  results:{id:string;sha?:string;downloads?:number;tags?:string[]}[];
  nextCursor:string|null;
}>("huggingface-hub", "huggingface-hub.models.search", {search:"gpt2",limit:2});
const model = await service.capability("huggingface-hub", "huggingface-hub.models.get", {
  repositoryId:"openai-community/gpt2",
});
const dataset = await service.capability("huggingface-hub", "huggingface-hub.datasets.get", {
  repositoryId:"rajpurkar/squad",
});
render(page.results, model, dataset);
```

Detail inputs require an explicit namespace/repository and returned IDs must match exactly.
Alias/moved-repository redirects are surfaced rather than followed; choose the current canonical repository ID deliberately.
Search is required, limited to 200 characters, and sorted by downloads descending with limit 1-50.
Each invocation reads one bounded page, not a complete global repository inventory.
Hub pagination is conveyed by the HTTP Link rel=next header.
The package validates that link against the same HTTPS origin, exact model/dataset path and unchanged search/sort/direction/limit, permitting only one opaque cursor addition.
Only the validated cursor is returned, never a followable destination URL.
Pass nextCursor with the same entity/search/limit and stop when null; a short result page alone is not proof of completion.
Do not decode, increment or move cursors across queries, connections or entity types.
Popularity ordering and repository visibility can change during a scan, so pagination is not an immutable snapshot.

Every invocation makes one GET with no retries or automatic pagination and decodes at most 8 MiB JSON.
Private flags, mismatched identity, malformed continuation and HTTP errors remain failures, not a fallback into authenticated access.
Observe the [Hub API rate-limit policy](https://huggingface.co/docs/hub/rate-limits), which distinguishes metadata APIs from file resolvers and web pages and can apply anonymous shared-egress quotas.
This package does not promise unlimited free service, bypass access challenges or acquire inference credits.
Use an independently authorized, source-checked integration if the application actually needs private data, model files or remote inference.

On 2026-11-24 all four actual operation handlers passed bounded anonymous public GET checks with a 20-second per-request timeout and manual redirects.
Model/dataset searches requested two records and validated their Link cursors; detail lookups used openai-community/gpt2 and rajpurkar/squad.
No cursor traversal beyond the first page, account, token, file download or inference call was used.
Fixtures additionally cover canonical identity, fixed projection, cursor-origin/query boundaries, private/malformed responses and HTTP 429.
