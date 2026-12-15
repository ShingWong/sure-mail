// App-shell layout CSS, shared scaffolding + one block per skin. This is
// UNLAYERED consumer CSS: it positions the shell's grid/regions and never
// styles a sure-ui component selector (the `.sure-mail-list`/`.sure-mail-thread`
// rules only set margin / border on the component's own box, which is exactly
// what a consumer page does). All colour comes from tokens; the four layouts
// differ in geometry, region count (Thunderbird adds the tab-bar row) and
// surface treatment.

export interface LayoutSpec {
  /** `grid-template-rows` for the shell (Thunderbird inserts the tab row). */
  rows?: string;
  /** `grid-template-columns` for the three-pane shell. */
  columns: string;
  /** `grid-template-areas` naming top/rail/list/reading/status (+ tabbar). */
  areas: string;
  /** Skin-specific region treatment (unlayered). */
  extra?: string;
}

export function layout({ rows = "auto minmax(0, 1fr) auto", columns, areas, extra = "" }: LayoutSpec): string {
  return `
/* ── Document reset (the shell owns the viewport) ──────────────────── */
html, body { margin: 0; height: 100%; }
#app { height: 100%; }

/* ── App shell: grid + regions (skin-owned, unlayered) ─────────────── */
.sure-mail-app {
  position: relative; /* the pane grips are absolutely positioned inside it */
  --sure-mail-columns: ${columns};
  display: grid;
  grid-template-columns: var(--sure-mail-columns);
  grid-template-rows: ${rows};
  grid-template-areas: ${areas};
  height: 100vh;
  height: 100dvh;
  overflow: hidden;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-body);
  font-size: var(--font-size, 100%);
  line-height: var(--line-height, 1.6);
}

/* The tab bar only exists where a skin grid names its row. */
.sure-mail-app__tabbar { display: none; }

/* Window controls: macOS chrome only; hidden everywhere else. */
.sure-mail-app__lights { display: none; }

.sure-mail-app__top {
  grid-area: top;
  display: flex; align-items: center; gap: 0.5rem;
  padding: 0.5rem 0.75rem;
  background: var(--mail-pane-header-bg, var(--surface));
}

/* ── Mail space + inner document tabs ────────────────────────────────
   The outer Spaces bar switches whole spaces; the Mail space is never
   disposed, so its inner tabs survive an Address Book/Calendar visit. The
   pinned Mailbox panel owns the classic three-pane grid, whose columns come
   from the same custom property as the root grid (so pane dragging still
   moves rail/list together). */
.sure-mail-app__space {
  grid-area: space; min-height: 0; display: flex; flex-direction: column;
}
.sure-mail-app__space[hidden] { display: none; }
.sure-mail-app__space--other { padding: 1.5rem; overflow: auto; }
.sure-mail-app__mail-tabs { flex: 1 1 auto; min-height: 0; }
.sure-mail-app__mailbox {
  flex: 1 1 auto; min-height: 0;
  display: grid;
  grid-template-columns: var(--sure-mail-columns);
  grid-template-rows: minmax(0, 1fr);
  grid-template-areas: "rail list reading";
}
.sure-mail-app__tabs-overflow { display: none; }
.sure-mail-app__tabs-add { display: inline-flex; align-items: center; justify-content: center; }
.sure-mail-app__tabs-add svg { width: 1rem; height: 1rem; display: block; }
@media (max-width: 780px), (max-height: 500px) { .sure-mail-app__tabs-overflow { display: inline-flex; } }

/* Thread document: full-width conversation + the same action strip. */
.sure-mail-app__threadpanel { min-height: 0; }
.sure-mail-app__thread-toolbar {
  display: flex; align-items: center; gap: 0.25rem;
  padding: 0.35rem 0.75rem;
  border-bottom: 1px solid var(--border);
}
.sure-mail-app__thread-scroll { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 1rem; }
.sure-mail-app__thread-list { display: flex; flex-direction: column; gap: 1rem; max-width: 68rem; margin: 0 auto; }
.sure-mail-app__thread-message { border: 1px solid var(--border); border-radius: 0.5rem; padding: 0.9rem 1rem; background: var(--surface); }
.sure-mail-app__thread-message .sure-mail-thread { min-height: 0; }
.sure-mail-app__thread-message-head { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: baseline; margin-bottom: 0.35rem; }
.sure-mail-app__thread-from { font-weight: 600; }
.sure-mail-app__thread-date { color: var(--muted); font-size: 0.8rem; }

/* Compose document: the card fills the tab panel, not a fixed overlay. */
.sure-mail-app__composepanel { overflow: auto; padding: 1rem; align-items: center; }
.sure-mail-app__composepanel .sure-mail-compose {
  width: min(46rem, 100%); margin: 0 auto;
  box-shadow: 0 12px 40px color-mix(in srgb, var(--text) 18%, transparent);
}

/* Drafts folder rows: the same row slots as mail, with a compact meta line. */
.sure-mail-app__draft-list { display: flex; flex-direction: column; gap: 0.15rem; }
.sure-mail-app__draft-row {
  display: flex; align-items: center; gap: 0.75rem;
  width: 100%; padding: 0.55rem 0.75rem;
  font: inherit; color: var(--text); text-align: start;
  background: transparent; border: 0; border-radius: 0.35rem; cursor: pointer;
}
.sure-mail-app__draft-row:hover { background: var(--highlight); }
.sure-mail-app__draft-subject { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sure-mail-app__draft-meta { color: var(--muted); font-size: 0.78rem; white-space: nowrap; }

/* sure-ui's .sure-dialog rule sets display:flex, which outranks the UA rule
   that hides a closed <dialog>. A dialog is only visible while it is open. */
dialog.sure-dialog:not([open]) { display: none; }

/* Mobile tab overflow sheet: inside the visual viewport, never wider. */
.sure-mail-app__tabsheet {
  position: fixed; inset: 0; margin: auto;
  width: min(28rem, calc(100vw - 1rem));
  max-width: calc(100vw - 1rem);
  max-height: calc(100dvh - 2rem);
  overflow: auto; padding: 0.75rem;
}
.sure-mail-app__tabsheet-head {
  display: flex; align-items: center; justify-content: space-between; gap: 0.75rem;
  padding: 0 0.25rem 0.6rem;
}
.sure-mail-app__tabsheet-list { display: flex; flex-direction: column; gap: 0.25rem; }
.sure-mail-app__tabsheet-item {
  display: flex; align-items: center; gap: 0.25rem; width: 100%; min-width: 0;
  border-radius: 0.35rem;
}
.sure-mail-app__tabsheet-item:hover,
.sure-mail-app__tabsheet-item[aria-current="true"] { background: var(--mail-selected-bg, var(--highlight)); }
.sure-mail-app__tabsheet-open {
  display: flex; align-items: center; gap: 0.5rem; flex: 1 1 auto; min-width: 0;
  padding: 0.6rem 0.75rem; font: inherit; text-align: start;
  color: var(--text); background: transparent; border: 0; cursor: pointer;
}
.sure-mail-app__tabsheet-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sure-mail-app__tabsheet-dirty { width: 0.45rem; height: 0.45rem; border-radius: 999px; background: var(--accent); flex-shrink: 0; }

/* Dirty-close prompt: a small sure-ui dialog, never a browser confirm(). */
.sure-mail-app__dirty { width: min(26rem, calc(100vw - 1rem)); margin: auto; padding: 1rem 1.15rem; }
.sure-mail-app__dirty-title { margin: 0 0 0.4rem; font-size: 1.05rem; }
.sure-mail-app__dirty-note { margin: 0 0 1rem; color: var(--muted); font-size: 0.9rem; }
.sure-mail-app__dirty-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; justify-content: flex-end; }

.sure-mail-app__rail {
  grid-area: rail; min-height: 0; overflow: auto;
  padding: 0.5rem;
  background: var(--mail-sidebar-fallback, var(--mail-sidebar-bg, var(--bg)));
}
.sure-mail-app__rail .sure-mail-tree { width: 100%; }
.sure-mail-app__account {
  padding: 0.35rem 0.5rem 0.6rem;
  font-size: 0.8rem; color: var(--muted);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.sure-mail-app__account-name { font-weight: 600; color: var(--text); }

.sure-mail-app__list {
  grid-area: list; min-height: 0;
  display: flex; flex-direction: column;
  padding: 0.5rem;
  background: var(--bg);
}
.sure-mail-app__list-body { flex: 1 1 auto; min-height: 0; overflow: auto; }
.sure-mail-app__list .sure-mail-list { min-height: 0; }
.sure-mail-app__reading {
  grid-area: reading; min-height: 0;
  display: flex; flex-direction: column;
  background: var(--mail-pane-bg, var(--bg));
}
.sure-mail-app__read-toolbar { display: flex; align-items: center; }
.sure-mail-app__read-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; }
.sure-mail-app__reading .sure-mail-thread { min-height: 100%; }

.sure-mail-app__empty { padding: 1.25rem; color: var(--muted); font-size: 0.9rem; }
.sure-mail-app__result-folder { color: var(--muted); font-size: 0.75rem; }

/* Reading pane body: preserve plain-text shape (the shell never innerHTMLs). */
.sure-mail-app__body-text { white-space: pre-wrap; }

/* First-run account setup reuses the compose card, centred. */
.sure-mail-app__firstrun { padding: 2rem 1rem; max-width: 34rem; margin: 0 auto; }

.sure-mail-app__status {
  grid-area: status;
  display: flex; align-items: center; gap: 0.75rem;
  padding: 0.3rem 0.75rem;
  background: var(--mail-pane-header-bg, var(--surface));
  font-size: 0.75rem; color: var(--muted);
}

/* Compose: a floating panel bottom-right; skins restyle it through chrome. */
.sure-mail-app__compose {
  position: fixed; inset: 0; z-index: 20;
  display: flex; align-items: flex-end; justify-content: flex-end;
  padding: 1rem;
  background: color-mix(in srgb, var(--text) 18%, transparent);
}
.sure-mail-app__compose[hidden] { display: none; }
.sure-mail-app__compose .sure-mail-compose {
  width: min(42rem, 100%); max-height: 92%;
  box-shadow: 0 12px 40px color-mix(in srgb, var(--text) 30%, transparent);
}

/* First-run form: state why a static deploy cannot fetch, without hiding the
   form behind the explanation. Muted so it reads as a note, not an error. */
.sure-mail-compose__hint {
  margin: 0 0 0.9rem;
  font-size: 0.9rem;
  line-height: 1.45;
  color: var(--muted, color-mix(in srgb, var(--text) 65%, transparent));
}

/* Pane dividers: 7px hit areas sitting on the skin's own column boundaries.
   Invisible until hovered, so the skins' geometry reads unchanged. */
.sure-mail-pane-grip {
  position: absolute; top: 0; left: 0;
  width: 7px;
  transform: translate(-9999px, 0);
  z-index: 6;
  cursor: col-resize;
  background: transparent;
  touch-action: none;
}
.sure-mail-pane-grip:hover, .sure-mail-pane-grip:focus-visible {
  background: color-mix(in srgb, var(--accent) 45%, transparent);
  outline: none;
}
.sure-mail-pane-grip[hidden] { display: none; }
/* The grips belong to the Mail space; hide them while another Space shows. */
.sure-mail-app:not(.sure-mail-app--space-mail) .sure-mail-pane-grip { display: none; }

/* Adjustable list columns: opt-in header + drag grips. Off by default, so the
   skins' row layout (and the visual baselines) are unchanged until asked for. */
.sure-mail-app__columns {
  padding: 0.1rem 0.5rem;
  font: inherit;
  font-size: 0.75rem;
  color: var(--muted);
  background: transparent;
  border: 1px solid var(--border);
  border-radius: 999px;
  cursor: pointer;
}
.sure-mail-app__columns[aria-pressed="true"] { color: var(--accent); border-color: var(--accent); }
.sure-mail-list__header {
  display: flex; align-items: center; gap: 0;
  padding: 0.2rem 0.75rem 0.2rem 3.1rem;
  font-size: 0.7rem; letter-spacing: 0.04em; text-transform: uppercase;
  color: var(--muted);
  border-bottom: 1px solid var(--border);
  background: var(--mail-pane-header-bg, var(--surface));
}
.sure-mail-list__head {
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  padding-right: 0.4rem;
}
.sure-mail-list__head--subject { flex: 1 1 auto; }
.sure-mail-list__grip {
  flex: 0 0 7px; align-self: stretch;
  cursor: col-resize;
  border-left: 1px solid transparent;
}
.sure-mail-list__grip:hover, .sure-mail-list__grip:focus-visible { border-left-color: var(--accent); outline: none; }
.sure-mail-list--adjustable .sure-mail-row__time { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* Status bar action (Cancel sync): a quiet text button, not a primary action. */
.sure-mail-app__status-action {
  margin-left: auto;
  padding: 0.15rem 0.5rem;
  font: inherit;
  font-size: 0.8rem;
  color: var(--text);
  background: transparent;
  border: 1px solid var(--border);
  border-radius: 999px;
  cursor: pointer;
}
.sure-mail-app__status-action:hover { border-color: var(--accent); color: var(--accent); }
/* Account switcher above the folder tree: every account stays visible. */
.sure-mail-app__accounts { margin: 0 0 0.5rem; }
.sure-mail-app__accounts .sure-mail-tree__item { width: 100%; }

/* Settings composes sure-ui's dialog/menu/settings/form/crud families. Only
   the consumer geometry lives here; every control, state and focus ring comes
   from the layered component CSS. Skins re-lay sure-settings__nav/body. */
.sure-mail-app__settings { padding: 1rem; }
.sure-mail-app__settings[hidden] { display: none; }
.sure-mail-app__settings-card { width: min(46rem, 100%); max-height: 90vh; }
.sure-settings__body { overflow-y: auto; min-height: 12rem; }
.sure-settings__panel [hidden] { display: none; } /* sure-ui buttons set display; hidden must still win */
.sure-settings__body .sure-form { --sure-form-max-width: none; max-width: none; }
${extra}`;
}

export const GMAIL_LAYOUT = layout({
  columns: "15rem 30rem minmax(0, 1fr)",
  areas: '"top top top" "space space space" "status status status"',
  extra: `
.sure-mail-app__top { border-bottom: 0; padding: 0.5rem 1rem; gap: 1.25rem; }
.sure-mail-app__list { padding: 0.75rem; gap: 0.75rem; }
.sure-mail-app__rail { padding: 0.75rem 0.5rem; }
`,
});

export const OUTLOOK_LAYOUT = layout({
  columns: "16rem 26rem minmax(0, 1fr)",
  areas: '"top top top" "space space space" "status status status"',
  extra: `
.sure-mail-app__top { padding: 0.4rem 1rem; gap: 1rem; border-bottom: 1px solid var(--mail-list-border); }
.sure-mail-app__rail { background: var(--mail-sidebar-bg, var(--surface)); padding: 0.5rem; }
.sure-mail-app__list { padding: 0.5rem; gap: 0.5rem; }
.sure-mail-app__reading { padding: 0.5rem; gap: 0.5rem; }
`,
});

export const MACMAIL_LAYOUT = layout({
  columns: "14.5rem 22rem minmax(0, 1fr)",
  areas: '"top top top" "space space space" "status status status"',
  extra: `
.sure-mail-app__top { min-height: 44px; padding: 0 14px; gap: 1rem; border-bottom: 1px solid var(--border); }
.sure-mail-app__rail { padding: 0.6rem 0.6rem 1rem; }
.sure-mail-app__list { padding: 0; gap: 0; }
.sure-mail-app__reading { padding: 0; }
`,
});

export const THUNDERBIRD_LAYOUT = layout({
  rows: "auto auto minmax(0, 1fr) auto",
  columns: "15rem minmax(21rem, 38rem) minmax(0, 1fr)",
  areas: '"tabbar tabbar tabbar" "top top top" "space space space" "status status status"',
  extra: `
.sure-mail-app__tabbar { display: flex; }
.sure-mail-app__top { min-height: 40px; padding: 4px 8px; gap: 0.35rem; }
.sure-mail-app__rail { padding: 0.5rem 0.6rem 1rem; }
.sure-mail-app__list { padding: 0; gap: 0; }
.sure-mail-app__reading { padding: 0; }
.sure-mail-app__status { min-height: 22px; padding: 0 8px; }
`,
});
