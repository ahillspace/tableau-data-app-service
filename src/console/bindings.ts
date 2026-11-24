import type { DefinitionView, OperationBindings } from "../contracts/operator.ts";
import { type AdminApi, ApiError, type Dialogs, element, errorText, showFormError } from "./dom.ts";

type Summary = { name: string; description: string; contractMajor: number };
function packageId(name: string) {
  return name.split(".", 1)[0]!;
}
/** Edit one binding at a time against the snapshot the operator saw. */
export async function editBindings(
  api: AdminApi,
  dialogs: Dialogs,
  initial: DefinitionView,
  saved: () => void,
) {
  const form = dialogs.open(
    "Provider operations",
    `
    <p class="hint" id="bindingDefinition"></p>
    <div class="fields">
      <label class="field">Provider package<select id="bindingPackage"></select></label>
      <label class="field">Find an operation<input type="search" id="bindingSearch" placeholder="Name or description" disabled></label>
      <label class="field wide">Operations<select size="6" id="bindingChoices" disabled></select></label>
      <p class="hint wide" role="status" id="bindingStatus"></p>
      <div class="field wide" id="bindingDetail" hidden>
        <p id="bindingDescription"></p>
        <label class="field">Binding options (JSON)<textarea id="bindingOptions" rows="4" spellcheck="false"></textarea></label>
        <details id="bindingContract"><summary>Operation contract</summary><pre id="bindingSchema"></pre></details>
      </div>
    </div>`,
    "Enable operation",
  );
  const packages = element<HTMLSelectElement>("bindingPackage"),
    choices = element<HTMLSelectElement>("bindingChoices"),
    search = element<HTMLInputElement>("bindingSearch");
  const detail = element("bindingDetail"),
    status = element("bindingStatus"),
    opts = element<HTMLTextAreaElement>("bindingOptions"),
    description = element("bindingDescription");
  const contract = element<HTMLDetailsElement>("bindingContract"),
    schema = element("bindingSchema");
  const submit = form.querySelector<HTMLButtonElement>('[type="submit"]')!,
    remove = document.createElement("button");
  remove.type = "button";
  remove.className = "flat danger";
  remove.textContent = "Remove binding";
  remove.hidden = true;
  element("modalFoot").prepend(remove);
  element("bindingDefinition").textContent = initial.displayName + " · " + initial.id;
  let current = initial;
  let summaries: Summary[] = [],
    installed = new Map<string, Summary>(),
    saving = false,
    locked = false,
    requestId = 0;
  submit.disabled = true;
  const bindings = () => current.operations ?? {};
  const active = () => packages.isConnected && dialogs.modal.open;
  function selection() {
    const name = choices.value,
      summary = installed.get(name),
      binding = bindings()[name];
    detail.hidden = !name;
    submit.disabled = saving || locked || !summary;
    submit.textContent = binding?.enabled ? "Save options" : "Enable operation";
    remove.hidden = !binding;
    remove.disabled = saving || locked;
    description.textContent =
      summary?.description ??
      (name ? "This binding's operation is unavailable in the current deployment." : "");
    opts.value = JSON.stringify(binding?.options ?? {}, null, 2);
    opts.disabled = !summary;
    contract.hidden = !summary;
    contract.open = false;
    schema.textContent = "";
  }
  function render(preserve = "") {
    const previous = choices.value;
    const terms = search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const names = [
      ...new Set([
        ...summaries.map((s) => s.name),
        ...Object.keys(bindings()).filter((name) => packageId(name) === packages.value),
      ]),
    ];
    const matches = names
      .filter((name) =>
        terms.every((term) =>
          (name + " " + (installed.get(name)?.description ?? "")).toLowerCase().includes(term),
        ),
      )
      .sort();
    choices.replaceChildren(
      ...matches.map((name) => {
        const bound = bindings()[name];
        return new Option(
          name + (bound ? (bound.enabled ? " (enabled)" : " (disabled)") : ""),
          name,
        );
      }),
    );
    choices.size = Math.max(2, Math.min(6, matches.length));
    choices.selectedIndex = -1;
    if (preserve && matches.includes(preserve)) choices.value = preserve;
    choices.disabled = matches.length === 0;
    status.textContent = packages.value
      ? matches.length === 0
        ? "No matching operations"
        : `${matches.length} matching operation${matches.length === 1 ? "" : "s"}`
      : "Choose a package to see its operations.";
    if (!preserve || !choices.value || previous !== choices.value) selection();
  }
  async function loadPackage(available: Set<string>) {
    const epoch = ++requestId,
      id = packages.value;
    summaries = [];
    installed.clear();
    search.value = "";
    search.disabled = !id;
    render();
    if (!id || !available.has(id)) return;
    status.textContent = "Loading operations…";
    try {
      const pack = await api.request<{ operations: Summary[] }>(
        "GET",
        `/v1/admin/packages/${encodeURIComponent(id)}/operations`,
      );
      if (!active() || epoch !== requestId) return;
      summaries = pack.operations;
      installed = new Map(summaries.map((s) => [s.name, s]));
      render();
    } catch (error) {
      if (active() && epoch === requestId) showFormError(form, error);
    }
  }
  search.oninput = () => render(choices.value);
  search.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (choices.length === 1) {
        choices.selectedIndex = 0;
        selection();
        choices.focus();
      }
    }
  };
  choices.onchange = selection;
  contract.ontoggle = async () => {
    const name = choices.value;
    if (!contract.open || !name || schema.textContent) return;
    schema.textContent = "Loading…";
    try {
      const result = await api.request<unknown>(
        "GET",
        `/v1/admin/packages/${encodeURIComponent(packageId(name))}/operations/${encodeURIComponent(name)}`,
      );
      if (active() && choices.value === name) schema.textContent = JSON.stringify(result, null, 2);
    } catch (error) {
      if (active() && choices.value === name) schema.textContent = errorText(error);
    }
  };
  const definitionPath = "/v1/admin/definitions/" + encodeURIComponent(current.id);
  async function change(detach: boolean) {
    const name = choices.value,
      summary = installed.get(name);
    if (!name || saving || locked || (!detach && !summary)) return;
    try {
      const next: OperationBindings = { ...bindings() };
      if (detach) delete next[name];
      else {
        let value;
        try {
          value = JSON.parse(opts.value);
        } catch {
          throw new Error("Enter valid JSON for the binding options.");
        }
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw new Error("Binding options must be a JSON object.");
        next[name] = { enabled: true, contractMajor: summary!.contractMajor, options: value };
      }
      saving = true;
      submit.disabled = true;
      remove.disabled = true;
      packages.disabled = true;
      choices.disabled = true;
      search.disabled = true;
      await api.request("PATCH", definitionPath, {
        expectedVersion: current.version,
        operations: next,
      });
      if (!active()) return;
      dialogs.modal.close();
      saved();
    } catch (error) {
      if (!active()) return;
      showFormError(form, error);
      if (error instanceof ApiError && error.code === "definition-conflict") {
        locked = true;
        const reload = document.createElement("button");
        reload.type = "button";
        reload.textContent = "Reload current bindings";
        form.querySelector("[data-form-error]")!.append(reload);
        reload.onclick = async () => {
          reload.disabled = true;
          try {
            const fresh = await api.request<{ definition: DefinitionView }>("GET", definitionPath);
            if (!active()) return;
            current = fresh.definition;
            element("bindingDefinition").textContent = current.displayName + " · " + current.id;
            for (const id of new Set(Object.keys(bindings()).map(packageId)))
              if (![...packages.options].some((option) => option.value === id))
                packages.add(new Option(id + " (unavailable)", id));
            locked = false;
            form.querySelector<HTMLElement>("[data-form-error]")!.hidden = true;
            render(name);
            selection();
            packages.disabled = false;
            search.disabled = !packages.value;
            choices.focus();
          } catch (error) {
            if (active()) {
              showFormError(form, error);
              reload.disabled = false;
              form.querySelector("[data-form-error]")!.append(reload);
            }
          }
        };
      }
    } finally {
      saving = false;
      if (active()) {
        submit.disabled = locked || !installed.has(choices.value);
        remove.disabled = locked;
        packages.disabled = locked;
        choices.disabled = locked || choices.length === 0;
        search.disabled = locked || !packages.value;
        opts.disabled = locked || !installed.has(choices.value);
      }
    }
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    void change(false);
  };
  remove.onclick = () => void change(true);
  try {
    const { packages: all } = await api.request<{ packages: { id: string }[] }>(
      "GET",
      "/v1/admin/packages",
    );
    if (!active()) return;
    const available = new Set(all.map((x) => x.id)),
      boundPackages = new Set(Object.keys(bindings()).map(packageId));
    packages.replaceChildren(
      new Option("Select a package", ""),
      ...[...new Set([...available, ...boundPackages])]
        .sort()
        .map((id) => new Option(id + (available.has(id) ? "" : " (unavailable)"), id)),
    );
    packages.onchange = () => void loadPackage(available);
    if (boundPackages.size === 1) packages.value = [...boundPackages][0]!;
    await loadPackage(available);
  } catch (error) {
    if (active()) showFormError(form, error);
  }
}
