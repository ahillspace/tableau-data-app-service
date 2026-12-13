/**
 * A Slack Data App on the service SDK. It shows one shared bot definition and one personal user
 * definition side by side: the same native calls, with the credential the definition names.
 */
import {
  createService,
  type Definition,
  ServiceError,
  type Subscription,
} from "../../src/sdk/index.ts";

import { SlackUploadError, uploadSlackFile } from "./workflows.ts";

declare const EXAMPLE_CONFIGURATION: {
  serviceOrigin: string;
  appId: string;
  botDefinition: string;
  userDefinition: string;
};

const config = EXAMPLE_CONFIGURATION;
const service = createService({ origin: config.serviceOrigin, appId: config.appId });

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const identity = element<HTMLParagraphElement>("identity");
const signIn = element<HTMLButtonElement>("sign-in");
const retrySession = element<HTMLButtonElement>("retry-session");
const list = element<HTMLUListElement>("definitions");
const definitionSelect = element<HTMLSelectElement>("definition");
const method = element<HTMLSelectElement>("method");
const path = element<HTMLInputElement>("path");
const body = element<HTMLTextAreaElement>("body");
const send = element<HTMLButtonElement>("send");
const status = element<HTMLParagraphElement>("status");
const output = element<HTMLPreElement>("response");
const eventsToggle = element<HTMLButtonElement>("events");
const eventLog = element<HTMLOListElement>("event-log");
const tokenForm = element<HTMLDivElement>("token-form");
const tokenInput = element<HTMLInputElement>("slack-token");

let viewer = new AbortController();
let definitions: Definition[] = [];
let subscription: Subscription | undefined;
let tokenDefinition: string | undefined;
let uploading = false;

function say(text: string): void {
  status.textContent = text;
}

function describe(error: unknown): string {
  if (error instanceof ServiceError) return `${error.message} (${error.code})`;
  return error instanceof Error ? error.message : String(error);
}

/** Runs an action, reporting failures; `sign-in-required` brings back the sign-in button. */
async function attempt(action: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const signal = viewer.signal;
  try {
    signal.throwIfAborted();
    await action(signal);
  } catch (error) {
    if (signal.aborted) return;
    const serviceError = error instanceof SlackUploadError ? error.serviceError : error;
    if (serviceError instanceof ServiceError && serviceError.code === "sign-in-required")
      showSignedOut();
    if (serviceError instanceof ServiceError && serviceError.code === "viewer-changed")
      viewerChanged();
    say(describe(error));
  }
}

function showSignedOut(): void {
  const previous = viewer;
  viewer = new AbortController();
  previous.abort();
  subscription?.close();
  subscription = undefined;
  eventsToggle.textContent = "Listen for events";
  eventLog.replaceChildren();
  definitions = [];
  uploading = false;
  definitionSelect.replaceChildren();
  closeTokenForm();
  output.textContent = "";
  element("upload-status").textContent = "";

  identity.textContent = "Sign in with Tableau to use Slack from this view.";
  signIn.hidden = false;
  retrySession.hidden = true;
  send.disabled = true;
  element<HTMLButtonElement>("upload").disabled = true;
  eventsToggle.disabled = true;
  list.replaceChildren();
}

function viewerChanged(): void {
  showSignedOut();
  say("The signed-in viewer changed. Reload the account before starting another action.");
  signIn.hidden = true;
  identity.textContent = `Signed in as ${service.session?.userName ?? "viewer"} on ${service.session?.siteContentUrl ?? "your site"}. Reload the account before starting another action.`;
  retrySession.textContent = "Reload account";
  retrySession.hidden = false;
}

async function showSignedIn(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const session = service.session;
  identity.textContent = session
    ? `Signed in as ${session.userName} on ${session.siteContentUrl}.`
    : "Signed in.";
  signIn.hidden = true;
  retrySession.hidden = true;
  say("");
  try {
    await refresh(signal);
  } catch (error) {
    signal.throwIfAborted();
    retrySession.textContent = "Reload account";
    retrySession.hidden = false;
    throw error;
  }
  if (!status.textContent) say("Ready.");
}

const ours = (d: Definition) => d.id === config.botDefinition || d.id === config.userDefinition;

async function refresh(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const available = await service.definitions();
  signal.throwIfAborted();
  definitions = available.filter(ours);
  list.replaceChildren(...definitions.map(row));
  definitionSelect.replaceChildren(
    ...definitions.map(
      (d) =>
        new Option(
          `${d.displayName} (${d.ownership})`,
          d.id,
          false,
          d.id === definitionSelect.value,
        ),
    ),
  );
  send.disabled = definitions.length === 0;
  element<HTMLButtonElement>("upload").disabled = uploading || definitions.length === 0;
  eventsToggle.disabled = definitions.length === 0;
  if (!definitions.length) say("Neither Slack definition is available to your site.");
}

function row(definition: Definition): HTMLLIElement {
  const item = document.createElement("li");
  const title = document.createElement("strong");
  title.textContent = definition.displayName;
  const detail = document.createElement("span");
  const account = definition.account
    ? ` to ${definition.account.name ?? definition.account.id}`
    : "";
  const whose =
    definition.ownership === "shared" ? "Shared for your site" : "Your own Slack account";
  detail.textContent = `${whose}: ${definition.status.replace(/-/g, " ")}${account}`;
  item.append(title, detail);
  if (definition.ownership === "personal") {
    const actions = document.createElement("div");
    actions.className = "actions";
    if (definition.setup.oauth)
      actions.append(
        button(definition.status === "connected" ? "Reconnect" : "Connect", () =>
          connect(definition.id),
        ),
      );
    if (definition.setup.credential)
      actions.append(button("Use a token", () => useToken(definition.id), true));
    if (definition.status !== "not-connected")
      actions.append(button("Disconnect", () => disconnect(definition.id), true));
    item.append(actions);
  }
  return item;
}

function button(label: string, onClick: () => void, secondary = false): HTMLButtonElement {
  const control = document.createElement("button");
  control.type = "button";
  control.textContent = label;
  if (secondary) control.className = "secondary";
  control.addEventListener("click", onClick);
  return control;
}

function connect(definitionId: string): void {
  // The popup opens inside the click, before any await.
  void attempt(async (signal) => {
    const connecting = service.connect(definitionId);
    say("Finish connecting Slack in the window that opened.");
    await connecting;
    signal.throwIfAborted();
    say("Slack is connected.");
    await refresh(signal);
  });
}

function useToken(definitionId: string): void {
  tokenDefinition = definitionId;
  tokenForm.hidden = false;
  tokenInput.focus();
}

function closeTokenForm(): void {
  tokenDefinition = undefined;
  tokenInput.value = "";
  tokenForm.hidden = true;
}

// The Data App sandbox can block form submission, so use click and Enter handlers.
function storeToken(): void {
  if (!tokenInput.reportValidity()) return;
  const definitionId = tokenDefinition;
  const token = tokenInput.value.trim();
  // The token is cleared from the page at once; the service seals it and never returns it.
  closeTokenForm();
  if (!definitionId || !token) return;
  void attempt(async (signal) => {
    await service.setCredential(definitionId, { kind: "token", value: token });
    signal.throwIfAborted();
    say("Your Slack token is stored.");
    await refresh(signal);
  });
}
element<HTMLButtonElement>("token-store").addEventListener("click", storeToken);
tokenInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) {
    event.preventDefault();
    storeToken();
  }
});
element<HTMLButtonElement>("token-cancel").addEventListener("click", closeTokenForm);

function disconnect(definitionId: string): void {
  void attempt(async (signal) => {
    await service.disconnect(definitionId);
    signal.throwIfAborted();
    say("Disconnected.");
    await refresh(signal);
  });
}

signIn.addEventListener("click", () => {
  showSignedOut();
  void attempt(async (signal) => {
    const signingIn = service.signIn();
    say("Sign in with Tableau in the window that opened.");
    await signingIn;
    signal.throwIfAborted();
    await showSignedIn(signal);
  });
});

send.addEventListener("click", () => {
  const init: RequestInit = { method: method.value };
  if (init.method === "POST") {
    init.body = body.value;
    init.headers = { "content-type": "application/json; charset=utf-8" };
  }
  void attempt(async (signal) => {
    say("Sending…");
    const response = await service.fetch(definitionSelect.value, path.value, { ...init, signal });
    const text = init.method === "HEAD" ? "" : await response.text();
    signal.throwIfAborted();
    const headers = [...response.headers].map(([name, value]) => `${name}: ${value}`).join("\n");
    output.textContent = `${response.status} ${response.statusText}\n${headers}\n\n${text}`;
    say(`Slack answered ${response.status}.`);
  });
});

path.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing && !event.repeat) {
    event.preventDefault();
    send.click();
  }
});

eventsToggle.addEventListener("click", () => {
  if (subscription) {
    subscription.close();
    subscription = undefined;
    eventsToggle.textContent = "Listen for events";
    return;
  }
  const signal = viewer.signal;
  eventsToggle.textContent = "Stop listening";
  subscription = service.events.subscribe(
    definitions.map((d) => d.id),
    (event) => {
      if (!signal.aborted) note(`${event.definitionId}: ${event.type} in ${event.account}`);
    },
    {
      onLoss: (reason) => {
        if (!signal.aborted) note(`Events may have been missed (${reason}).`);
      },
      onEnd: (reason) => {
        if (signal.aborted) return;
        if (reason === "sign-in-required") {
          showSignedOut();
          say("Sign in with Tableau to continue.");
        }
        if (reason === "viewer-changed") viewerChanged();
        note(`The event stream ended (${reason}).`);
        subscription = undefined;
        eventsToggle.textContent = "Listen for events";
      },
    },
  );
});

function note(text: string): void {
  const item = document.createElement("li");
  item.textContent = `${new Date().toLocaleTimeString()} ${text}`;
  eventLog.prepend(item);
  while (eventLog.children.length > 50) eventLog.lastElementChild?.remove();
}

async function restoreSession(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  retrySession.hidden = true;
  say("");
  let restored: boolean;
  try {
    restored = await service.restore();
    signal.throwIfAborted();
  } catch (error) {
    if (signal.aborted) throw error;
    retrySession.hidden = false;
    identity.textContent =
      "Your sign-in could not be checked. Retry when the service is available.";
    throw error;
  }
  if (restored) {
    await showSignedIn(signal);
  } else {
    showSignedOut();
    say("Sign in with Tableau to continue.");
  }
}
retrySession.onclick = () => void attempt(service.session ? showSignedIn : restoreSession);
void attempt(restoreSession);

element<HTMLButtonElement>("upload").addEventListener("click", () => {
  if (uploading) return;
  const file = element<HTMLInputElement>("upload-file").files?.[0];
  const uploadStatus = element<HTMLParagraphElement>("upload-status");
  if (!file) {
    uploadStatus.textContent = "Select a file first.";
    say("Select a file first.");
    return;
  }
  const control = element<HTMLButtonElement>("upload");
  const definitionId = definitionSelect.value;
  const channelId = element<HTMLInputElement>("upload-channel").value.trim();
  uploading = true;
  control.disabled = true;
  void attempt(async (signal) => {
    try {
      say("Uploading file...");
      uploadStatus.textContent = "Uploading file...";
      output.textContent = "Upload in progress.";
      const result = await uploadSlackFile(service, definitionId, {
        file,
        filename: file.name,
        signal,
        ...(channelId ? { channelId } : {}),
      });
      signal.throwIfAborted();
      output.textContent = JSON.stringify(result, null, 2);
      say(`Uploaded ${result.fileId}.`);
      uploadStatus.textContent = `Uploaded ${result.fileId}.`;
    } catch (error) {
      if (signal.aborted) return;
      uploadStatus.textContent = describe(error);
      output.textContent = describe(error);
      throw error;
    } finally {
      if (!signal.aborted) {
        uploading = false;
        control.disabled = !service.session || definitions.length === 0;
      }
    }
  });
});
