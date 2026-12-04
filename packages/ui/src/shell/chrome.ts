// Shared chrome builders: the pieces every skin's structural CSS re-skins —
// the toolbar action strip, the Thunderbird-style tab bar and the settings
// dialog that carries the M5 runtime switch. One markup, four chromes.
import { SKINS } from "../skin/index.ts";
import { h, replaceChildren, type Child } from "./h.ts";
import { icon, type IconName } from "./icons.ts";

export interface ActionSpec {
  icon: IconName;
  title: string;
  onClick: () => void;
}

/** One icon button in a toolbar strip. */
export function actionButton({ icon: name, title, onClick }: ActionSpec): HTMLButtonElement {
  return h(
    "button",
    { type: "button", class: `sure-mail-action sure-mail-action--${name}`, title, "aria-label": title, onclick: onClick },
    icon(name),
  );
}

/** A `role="toolbar"` strip of icon buttons. */
export function actionBar(label: string, actions: ActionSpec[]): HTMLElement {
  return h(
    "div",
    { class: "sure-mail-action-bar", role: "toolbar", "aria-label": label },
    ...actions.map(actionButton),
  );
}

export interface TabSpec {
  id: string;
  label: string;
  icon: IconName;
  /** Thunderbird puts a close ✕ on every tab but the active one. */
  closable: boolean;
}

export interface TabBar {
  el: HTMLElement;
  setActive(id: string): void;
}

/** The spaces tab bar above the panes (Thunderbird's signature chrome). */
export function createTabBar(tabs: TabSpec[], onSelect: (id: string) => void): TabBar {
  const el = h("nav", { class: "sure-mail-app__tabbar", role: "tablist", "aria-label": "Spaces" });
  const buttons = new Map<string, HTMLButtonElement>();
  for (const tab of tabs) {
    const button = h(
      "button",
      {
        type: "button",
        class: "sure-mail-search__chip sure-mail-app__tab",
        role: "tab",
        "aria-selected": "false",
        onclick: () => onSelect(tab.id),
      },
      h("span", { class: "sure-mail-app__tab-line", "aria-hidden": "true" }),
      h("span", { class: "sure-mail-app__tab-icon", "aria-hidden": "true" }, icon(tab.icon)),
      h("span", { class: "sure-mail-app__tab-label", text: tab.label }),
      tab.closable ? h("span", { class: "sure-mail-app__tab-close", "aria-hidden": "true" }, "✕") : null,
    );
    buttons.set(tab.id, button);
    el.append(button);
  }
  const setActive = (id: string): void => {
    for (const [tabId, button] of buttons) {
      const active = tabId === id;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-selected", active ? "true" : "false");
      button.setAttribute("aria-pressed", active ? "true" : "false");
    }
  };
  return { el, setActive };
}

export interface UpdateAsset {
  version: string;
  build: string;
  tag: string;
  notes?: string;
  size?: number;
}

export interface UpdateInfo {
  ok: boolean;
  current?: string;
  currentBuild?: string;
  latest?: UpdateAsset;
  available?: boolean;
  /** False when the local host was started from source and cannot swap itself. */
  selfUpdate?: boolean;
  reason?: string;
  released?: string;
  error?: string;
}

/** The part of a check response the restart wait needs. */
export interface RestartProbe {
  ok?: boolean;
  currentBuild?: string;
}

export type RestartOutcome = "reloaded" | "timed-out";

/**
 * Wait until the restarted host answers with the new build. During the swap the
 * listener is down, so a failed check is part of the wait, not an error. `sleep`
 * and `now` are injectable so this is testable without real timers.
 */
export async function waitForRestart(
  check: () => Promise<RestartProbe | null>,
  isNewBuild: (info: RestartProbe) => boolean,
  options: {
    deadlineMs?: number;
    intervalMs?: number;
    firstDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  } = {},
): Promise<RestartOutcome> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = options.now ?? Date.now;
  const deadline = now() + (options.deadlineMs ?? 30000);
  // The outgoing process exits ~400ms after the apply response; give it a beat
  // before the first probe so the old build cannot answer for the new one.
  await sleep(options.firstDelayMs ?? 1500);
  while (now() < deadline) {
    let info: RestartProbe | null = null;
    try {
      info = await check();
    } catch {
      // New listener not bound yet.
    }
    if (info?.ok && isNewBuild(info)) return "reloaded";
    await sleep(options.intervalMs ?? 1000);
  }
  return "timed-out";
}

/** Shared with the app shell and the boot prefill; one account shape. */
export type Transport = "tls" | "starttls";

export interface AccountInput {
  address: string;
  host: string;
  port: number;
  /** IMAP transport: implicit TLS or STARTTLS. Plaintext is never offered. */
  socketType: Transport;
  user: string;
  password: string;
  smtpHost?: string;
  smtpPort?: number;
  smtpSocketType?: Transport;
}

/** Result of saving AND verifying an account against the real server. */
export interface AccountSaveResult {
  ok: boolean;
  folders?: number;
  error?: string;
}

/** One row of the account registry, as shown in Settings. */
export interface SettingsAccount {
  id: string;
  address: string;
  host: string;
  port: number;
  user: string;
  socketType: Transport;
  smtpHost?: string;
  smtpPort?: number;
  smtpSocketType?: Transport;
}

export interface SettingsHandlers {
  onSkin(id: string): void;
  onTheme(theme: ThemeChoice): void;
  /** Build stamp of this binary, shown in Settings. */
  build?: string;
  /** Ask the local host whether a newer build exists (null when there is no host). */
  onCheckUpdate?(): Promise<UpdateInfo | null>;
  /** Ask the local host to download it (null when there is no host). */
  onDownloadUpdate?(): Promise<{ ok: boolean; path?: string; error?: string } | null>;
  /** Ask the local host to install it and restart (null when there is no host). */
  onApplyUpdate?(): Promise<{ ok: boolean; restarting?: boolean; build?: string; error?: string } | null>;
  /** Account configuration — the GUI equivalent of `sure-mail account ...`. */
  onListAccounts?(): SettingsAccount[];
  onAddAccount?(input: AccountInput): Promise<AccountSaveResult>;
  onUpdateAccount?(id: string, input: AccountInput): Promise<AccountSaveResult>;
  onRemoveAccount?(id: string): Promise<void>;
  /** Retention configuration — the GUI equivalent of `sure-mail retention`. */
  onRetention?(args: { store: string; dryRun?: boolean; policy?: unknown }): Promise<Record<string, unknown> | null>;
}

export type ThemeChoice = "light" | "dark" | "auto";

export interface SettingsDialog {
  el: HTMLElement;
  open(): void;
  close(): void;
  isOpen(): boolean;
  setSkin(id: string): void;
  setTheme(theme: ThemeChoice): void;
}

/** The settings dialog: the M5 runtime skin + theme switcher. */
export function createSettingsDialog(handlers: SettingsHandlers): SettingsDialog {
  const skinSelect = h("select", { "aria-label": "Skin" });
  for (const skin of SKINS) skinSelect.append(h("option", { value: skin.id }, skin.name));
  skinSelect.onchange = () => handlers.onSkin(skinSelect.value);

  const themeSelect = h("select", { "aria-label": "Theme" });
  for (const theme of ["auto", "light", "dark"] as const) themeSelect.append(h("option", { value: theme }, theme));
  themeSelect.onchange = () => handlers.onTheme(themeSelect.value as ThemeChoice);

  const buildText = h("p", { class: "sure-settings__status", text: handlers.build ? `This build: ${handlers.build}` : "This build: unknown" });
  // Remember the running build so a restart can be recognised even if the
  // manifest's build stamp and the binary's own stamp ever disagree.
  let seenBuild: string | undefined;
  const updateStatus = h("p", { class: "sure-settings__status", id: "sure-mail-update-status" });
  const setUpdateStatus = (text: string): void => {
    updateStatus.textContent = text;
  };
  const downloadButton = h(
    "button",
    {
      type: "button",
      class: "btn-secondary",
      id: "sure-mail-update-download",
      hidden: true,
      onclick: async () => {
        downloadButton.disabled = true;
        setUpdateStatus("Downloading — this can take a minute…");
        try {
          const result = await handlers.onDownloadUpdate?.();
          if (!result) {
            setUpdateStatus("Downloads are performed by the local host — not available here.");
            return;
          }
          setUpdateStatus(
            result.ok
              ? `Downloaded to ${result.path ?? "your Downloads folder"}. Close the old window and start the new file.`
              : `Download failed: ${result.error ?? "unknown error"}`,
          );
          if (result.ok) {
            downloadButton.hidden = true;
            installButton.hidden = false;
          }
        } finally {
          downloadButton.disabled = false;
        }
      },
    },
    "Download update",
  );
  const installButton = h(
    "button",
    {
      type: "button",
      class: "btn-primary",
      id: "sure-mail-update-install",
      hidden: true,
      onclick: async () => {
        installButton.disabled = true;
        setUpdateStatus("Installing — the app will restart.");
        const result = await handlers.onApplyUpdate?.();
        if (!result) {
          setUpdateStatus("Installing is performed by the local host — not available here.");
          return;
        }
        if (!result.ok) {
          setUpdateStatus(`Install failed: ${result.error ?? "unknown error"}`);
          installButton.disabled = false;
          return;
        }
        setUpdateStatus(
          "The local host is exiting and will relaunch itself — keep its terminal open. " +
            "This page reloads when the new build answers.",
        );
        const previousBuild = seenBuild;
        const expected = result.build;
        const check = async (): Promise<RestartProbe | null> => (await handlers.onCheckUpdate?.()) ?? null;
        const outcome = await waitForRestart(
          check,
          (info) => {
            const build = info.currentBuild;
            if (!build) return false;
            if (expected && build === expected) return true;
            return !!previousBuild && build !== previousBuild;
          },
        );
        if (outcome === "reloaded") {
          location.reload();
          return;
        }
        setUpdateStatus("Restart did not finish. Refresh this page, or start sure-mail again.");
      },
    },
    "Install and restart",
  );
  const checkButton = h(
    "button",
    {
      type: "button",
      class: "btn-secondary",
      id: "sure-mail-update-check",
      onclick: async () => {
        checkButton.disabled = true;
        setUpdateStatus("Checking…");
        try {
          const info = await handlers.onCheckUpdate?.();
          if (!info) {
            setUpdateStatus("Updates are checked by the local host — not available here.");
            return;
          }
          if (!info.ok) {
            setUpdateStatus(`Could not check: ${info.error ?? "unknown error"}`);
            return;
          }
          if (info.currentBuild) seenBuild = info.currentBuild;
          if (info.current) {
            buildText.textContent = `This build: ${info.current}${info.currentBuild ? "" : " (source checkout)"}`;
          }
          if (info.selfUpdate === false) {
            setUpdateStatus(
              "This host was started from source, so it cannot install an update. " +
                "Stop it and start a packaged sure-mail build instead.",
            );
            downloadButton.hidden = true;
            installButton.hidden = true;
            return;
          }
          if (!info.available) {
            setUpdateStatus(
              info.reason
                ? `Up to date — ${info.reason}.`
                : `Up to date (${(info.latest?.build ?? "").slice(0, 12)}).`,
            );
            return;
          }
          setUpdateStatus(
            `Update available: ${info.latest?.tag ?? info.latest?.build} · ${Math.round((info.latest?.size ?? 0) / 1048576)} MB.`,
          );
          downloadButton.hidden = false;
        } finally {
          checkButton.disabled = false;
        }
      },
    },
    "Check for updates",
  );

  // -- configuration panels: the GUI counterparts of CLI verbs --------------
  const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
  // An outside click must not silently discard a form the person is filling in.
  let dirty = false;
  let editing = false;

  // Retention — `sure-mail retention [--store] [--dry-run] [--policy <json>]`.
  const retentionStore = h("select", { "aria-label": "Retention store", id: "sure-mail-retention-store" });
  const retentionPolicy = h("textarea", {
    "aria-label": "Retention policy JSON",
    id: "sure-mail-retention-policy",
    rows: 5,
    value: "{}",
    oninput: () => { dirty = true; },
  });
  const retentionResult = h("pre", { class: "sure-settings__result", id: "sure-mail-retention-result", text: "No retention run yet." });
  const refreshRetentionStores = (): void => {
    const accounts = handlers.onListAccounts?.() ?? [];
    const selected = retentionStore.value;
    replaceChildren(
      retentionStore,
      h("option", { value: "registry" }, "registry"),
      ...accounts.map((a) => h("option", { value: `account:${a.id}` }, `${a.address} (${a.id})`)),
    );
    if (selected) retentionStore.value = selected;
  };
  const runRetention = async (args: { store: string; dryRun?: boolean; policy?: unknown }): Promise<void> => {
    const result = await handlers.onRetention?.(args);
    retentionResult.textContent = result
      ? JSON.stringify(result, null, 2)
      : "Retention is configured by the local host — not available here.";
    if (args.policy === undefined && result && typeof result.policy !== "undefined") {
      retentionPolicy.value = JSON.stringify(result.policy, null, 2);
    }
  };
  const retentionActions = h(
    "div",
    { class: "sure-settings__actions" },
    h(
      "button",
      {
        type: "button",
        class: "btn-secondary",
        onclick: () => void runRetention({ store: retentionStore.value }),
      },
      "View policy",
    ),
    h(
      "button",
      {
        type: "button",
        class: "btn-secondary",
        onclick: () => {
          try {
            const policy: unknown = JSON.parse(retentionPolicy.value || "{}");
            void runRetention({ store: retentionStore.value, policy });
          } catch (err) {
            retentionResult.textContent = `Invalid policy JSON: ${errText(err)}`;
          }
        },
      },
      "Set policy",
    ),
    h(
      "button",
      {
        type: "button",
        class: "btn-secondary",
        onclick: () => void runRetention({ store: retentionStore.value, dryRun: true }),
      },
      "Dry run",
    ),
    h(
      "button",
      {
        type: "button",
        class: "btn-primary",
        onclick: () => void runRetention({ store: retentionStore.value, dryRun: false }),
      },
      "Apply",
    ),
  );

  // Accounts — the CLI's add/list/update/remove surface, same registry.
  const accountList = h("div", { class: "sure-settings__list", id: "sure-mail-accounts-list" });
  const accountStatus = h("p", { class: "sure-settings__status", id: "sure-mail-account-status" });
  let formSeq = 0;

  /** One sure-form for add and edit; a blank password keeps the current one.
   *  Save both persists and verifies against the real IMAP server. */
  function accountForm(
    values: Partial<AccountInput>,
    saveLabel: string,
    onSave: (input: AccountInput) => Promise<AccountSaveResult>,
    onCancel?: () => void,
    saveId?: string,
  ): HTMLElement {
    const n = ++formSeq;
    const field = (label: string, key: string, type = "text", value = ""): HTMLElement =>
      h(
        "label",
        { class: "sure-form__field" },
        h("span", { class: "sure-form__label", text: label }),
        h("input", {
          type,
          id: `account-${n}-${key}`,
          value,
          oninput: () => {
            dirty = true;
          },
          ...(key === "address" ? { placeholder: "you@example.com" } : {}),
          ...(key === "password" ? { autocomplete: "current-password" } : {}),
        }),
      );
    const transport = (label: string, key: "socketType" | "smtpSocketType", value: Transport): HTMLElement => {
      const select = h(
        "select",
        { id: `account-${n}-${key}`, onchange: () => { dirty = true; } },
        h("option", { value: "tls" }, "SSL/TLS (implicit)"),
        h("option", { value: "starttls" }, "STARTTLS"),
      );
      select.value = value;
      return h("label", { class: "sure-form__field" }, h("span", { class: "sure-form__label", text: label }), select);
    };
    const imapSecurity = transport("IMAP security", "socketType", values.socketType ?? "tls");
    const smtpSecurity = transport("SMTP security", "smtpSocketType", values.smtpSocketType ?? "tls");
    // Keep the conventional ports in step with the chosen transport unless the
    // person has already typed a non-default port.
    const portInput = (): HTMLInputElement | null => {
      const el = document.getElementById(`account-${n}-port`);
      return el instanceof HTMLInputElement ? el : null;
    };
    const smtpPortInput = (): HTMLInputElement | null => {
      const el = document.getElementById(`account-${n}-smtpPort`);
      return el instanceof HTMLInputElement ? el : null;
    };
    const transportSelect = (key: string): HTMLSelectElement | null => {
      const el = document.getElementById(`account-${n}-${key}`);
      return el instanceof HTMLSelectElement ? el : null;
    };
    transportSelect("socketType")?.addEventListener("change", () => {
      const p = portInput();
      const v = transportSelect("socketType")?.value;
      if (p && (p.value === "993" || p.value === "143" || p.value === "")) p.value = v === "starttls" ? "143" : "993";
    });
    transportSelect("smtpSocketType")?.addEventListener("change", () => {
      const p = smtpPortInput();
      const v = transportSelect("smtpSocketType")?.value;
      if (p && (p.value === "465" || p.value === "587" || p.value === "")) p.value = v === "starttls" ? "587" : "465";
    });
    const read = (key: string): string => {
      const el = document.getElementById(`account-${n}-${key}`);
      return el instanceof HTMLInputElement ? el.value.trim() : "";
    };
    const readSelect = (key: string): Transport => {
      const el = document.getElementById(`account-${n}-${key}`);
      return el instanceof HTMLSelectElement && el.value === "starttls" ? "starttls" : "tls";
    };
    const save = async (): Promise<void> => {
      accountStatus.textContent = "Saving and verifying…";
      try {
        const result = await onSave({
          address: read("address"),
          host: read("host"),
          port: Number(read("port")) || 993,
          socketType: readSelect("socketType"),
          user: read("user") || read("address"),
          password: read("password"),
          smtpHost: read("smtpHost") || undefined,
          smtpPort: Number(read("smtpPort")) || undefined,
          smtpSocketType: readSelect("smtpSocketType"),
        });
        dirty = false;
        editing = false;
        accountStatus.textContent = result.ok
          ? `Saved and verified — ${result.folders ?? 0} folder${result.folders === 1 ? "" : "s"} found.`
          : `Saved, but the connection failed: ${result.error ?? "unknown error"}`;
        renderAccounts();
        refreshRetentionStores();
      } catch (err) {
        accountStatus.textContent = errText(err);
      }
    };
    const actions: Child[] = [
      h(
        "button",
        {
          type: "button",
          class: "btn-primary",
          ...(saveId ? { id: saveId } : {}),
          onclick: () => void save(),
        },
        saveLabel,
      ),
    ];
    if (onCancel) {
      actions.push(
        h(
          "button",
          {
            type: "button",
            class: "btn-secondary",
            onclick: () => {
              dirty = false;
              editing = false;
              onCancel();
            },
          },
          "Cancel",
        ),
      );
    }
    return h(
      "div",
      { class: "sure-form" },
      field("Email address", "address", "email", values.address ?? ""),
      field("IMAP host", "host", "text", values.host ?? ""),
      field("Port", "port", "number", String(values.port ?? 993)),
      imapSecurity,
      field("User", "user", "text", values.user ?? ""),
      field("Password", "password", "password", ""),
      h("p", { class: "sure-settings__status", text: "Leave blank to keep the current password." }),
      field("SMTP host", "smtpHost", "text", values.smtpHost ?? ""),
      field("SMTP port", "smtpPort", "number", String(values.smtpPort ?? 465)),
      smtpSecurity,
      h("div", { class: "sure-settings__actions" }, ...actions),
    );
  }

  const renderAccounts = (): void => {
    const accounts = handlers.onListAccounts?.() ?? [];
    const rows: Child[] = accounts.map((a) => {
      const row = h(
        "div",
        { class: "sure-crud__field" },
        h("span", { text: `${a.address} · ${a.host}:${a.port}` }),
        h(
          "div",
          { class: "sure-settings__actions" },
          h(
            "button",
            {
              type: "button",
              class: "btn-secondary",
              onclick: () => {
                editing = true;
                dirty = true;
                replaceChildren(
                  row,
                  accountForm(
                    a,
                    "Save account",
                      async (input) =>
                        (await handlers.onUpdateAccount?.(a.id, input)) ?? {
                          ok: false,
                          error: "this build cannot update accounts",
                        },
                    () => renderAccounts(),
                  ),
                );
              },
            },
            "Edit",
          ),
          h(
            "button",
            {
              type: "button",
              class: "btn-secondary",
              onclick: async () => {
                try {
                  await handlers.onRemoveAccount?.(a.id);
                  accountStatus.textContent = `Removed ${a.address}.`;
                  renderAccounts();
                  refreshRetentionStores();
                } catch (err) {
                  accountStatus.textContent = errText(err);
                }
              },
            },
            "Remove",
          ),
        ),
      );
      return row;
    });
    replaceChildren(
      accountList,
      ...(rows.length > 0 ? rows : [h("p", { class: "sure-settings__status", text: "No accounts configured." })]),
    );
  };

  const addForm = accountForm(
    {},
    "Add account",
    async (input) => (await handlers.onAddAccount?.(input)) ?? { ok: false, error: "this build cannot add accounts" },
    undefined,
    "sure-mail-account-add",
  );

  // Sections share one markup shape; each skin re-lays the nav + panels.
  const panels: Array<{ id: string; el: HTMLElement }> = [];
  const nav = h("div", { class: "sure-menu sure-settings__nav", role: "tablist", "aria-label": "Settings sections" });
  const panelHost = h("div", { class: "sure-settings__body" });
  panelHost.append(nav);
  function showPanel(id: string): void {
    for (const panel of panels) {
      panel.el.hidden = panel.id !== id;
      const tab = document.getElementById(`settings-tab-${panel.id}`);
      if (tab) {
        tab.setAttribute("aria-selected", String(panel.id === id));
        tab.classList.toggle("active", panel.id === id);
      }
    }
  }
  function addPanel(id: string, label: string, ...children: Child[]): void {
    const panel = h(
      "section",
      { class: "sure-crud sure-settings__panel", id: `settings-${id}`, role: "tabpanel", "aria-label": label, hidden: panels.length > 0 },
      ...children,
    );
    const tab = h(
      "button",
      {
        type: "button",
        class: "sure-menu__item sure-settings__tab",
        id: `settings-tab-${id}`,
        role: "tab",
        "aria-selected": panels.length === 0 ? "true" : "false",
        onclick: () => showPanel(id),
      },
      label,
    );
    panels.push({ id, el: panel });
    if (panels.length === 1) tab.classList.add("active");
    nav.append(tab);
    panelHost.append(panel);
  }
  addPanel("appearance", "Appearance",
    h("label", { class: "sure-crud__field" }, h("span", { text: "Skin" }), skinSelect),
    h("label", { class: "sure-crud__field" }, h("span", { text: "Theme" }), themeSelect),
  );
  addPanel("accounts", "Accounts", accountList, addForm, accountStatus);
  addPanel("retention", "Retention",
    h("label", { class: "sure-crud__field" }, h("span", { text: "Store" }), retentionStore),
    h("label", { class: "sure-crud__field" }, h("span", { text: "Policy (JSON)" }), retentionPolicy),
    retentionActions,
    retentionResult,
  );
  addPanel("updates", "Updates", buildText, updateStatus,
    h("div", { class: "sure-settings__actions" }, checkButton, downloadButton, installButton),
  );

  const overlay = h(
    "div",
    {
      class: "sure-dialog-overlay sure-mail-app__settings",
      role: "dialog",
      "aria-modal": "true",
      "aria-label": "Settings",
      hidden: true,
      onclick: (event: Event) => {
        if (event.target === overlay && !dirty) close();
      },
    },
    h(
      "div",
      { class: "sure-dialog sure-mail-app__settings-card" },
      h(
        "header",
        { class: "sure-dialog__header" },
        h("span", { class: "sure-dialog__title", text: "Settings" }),
        h(
          "button",
          {
            type: "button",
            class: "sure-dialog__close",
            "aria-label": "Close settings",
            onclick: () => close(),
          },
          "Close",
        ),
      ),
      h("div", { class: "sure-dialog__body" }, panelHost),
    ),
  );

  function open(): void {
    overlay.hidden = false;
    // Re-reading the registry would throw away an edit form left open before
    // the dialog was dismissed; keep it until the person saves or cancels.
    if (!editing) renderAccounts();
    refreshRetentionStores();
    skinSelect.focus();
  }
  function close(): void {
    overlay.hidden = true;
  }
  return {
    el: overlay,
    open,
    close,
    isOpen: () => !overlay.hidden,
    setSkin: (id) => {
      skinSelect.value = id;
    },
    setTheme: (theme) => {
      themeSelect.value = theme;
    },
  };
}

/** The avatar bubble used by Gmail and Outlook chrome. */
export function avatar(address: string): HTMLElement {
  const initials = address
    .split(/[@.\s]+/)
    .filter((part) => part.length > 0)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("") || "?";
  return h("span", { class: "sure-mail-app__avatar", title: address, text: initials });
}
