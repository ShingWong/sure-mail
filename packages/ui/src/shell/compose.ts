// Compose tab: a sure-ui mail compose panel mounted inside one Mail document
// tab. Pure view + local state; saving/sending is delegated to the app, which
// runs the core ops (draft_save / mime.build + smtp.send). Every instance owns
// scoped ids and an AbortController, so several compose tabs can coexist and a
// closed tab drops all of its listeners with its panel.
import { h } from "./h.ts";

export interface ComposeFields {
  to: string;
  cc: string;
  subject: string;
  body: string;
}

export interface ComposeHandlers {
  /** Save/update the draft and return the status line to show. */
  onSave(fields: ComposeFields): Promise<string>;
  /** Send the message and return the status line to show. */
  onSend(fields: ComposeFields): Promise<string>;
  /** Close the tab (the tab store owns the dirty-draft veto). */
  onClose(): void;
  /** The user edited a field; the tab becomes dirty. */
  onDirty?(): void;
}

export interface ComposeTabOptions {
  /** Unique DOM id prefix, so multiple compose tabs never collide. */
  idPrefix: string;
}

export interface ComposeTab {
  /** The card itself; the app wraps it in a `.sure-tabs__panel`. */
  el: HTMLElement;
  read(): ComposeFields;
  setFields(fields: Partial<ComposeFields>): void;
  setStatus(status: string): void;
  focus(): void;
  /** Abort listeners and detach the card. Safe to call twice. */
  dispose(): void;
}

export function createComposeTab(handlers: ComposeHandlers, options: ComposeTabOptions): ComposeTab {
  const prefix = options.idPrefix;
  const abort = new AbortController();
  const signal = abort.signal;

  const to = h("input", {
    class: "sure-mail-compose__input sure-mail-compose__to",
    type: "email",
    id: `${prefix}-to`,
    placeholder: "recipient@example.com",
    autocomplete: "off",
  });
  const cc = h("input", {
    class: "sure-mail-compose__input sure-mail-compose__cc",
    type: "email",
    id: `${prefix}-cc`,
    placeholder: "cc@example.com",
    autocomplete: "off",
  });
  const subject = h("input", {
    class: "sure-mail-compose__subject-input",
    type: "text",
    id: `${prefix}-subject`,
    placeholder: "Subject",
  });
  const body = h("textarea", {
    class: "sure-mail-compose__body",
    id: `${prefix}-body`,
    placeholder: "Write your message…",
  });
  const status = h("span", { class: "sure-mail-compose__status" });
  let busy = false;

  const form = h(
    "form",
    {
      class: "sure-mail-compose sure-mail-compose--tab",
      "aria-label": "Compose message",
      onsubmit: (event: Event) => event.preventDefault(),
    },
    addressRow("To", to),
    addressRow("Cc", cc),
    h("div", { class: "sure-mail-compose__subject" }, subject),
    body,
    h(
      "footer",
      { class: "sure-mail-compose__footer" },
      status,
      h(
        "div",
        { class: "sure-mail-compose__actions" },
        h("button", { type: "button", class: "btn-secondary", onclick: () => void save() }, "Save draft"),
        h("button", { type: "button", class: "btn-primary", onclick: () => void send() }, "Send"),
        h("button", { type: "button", class: "btn-secondary", title: "Close (Esc)", onclick: () => handlers.onClose() }, "Close"),
      ),
    ),
  );

  for (const field of [to, cc, subject, body]) {
    field.addEventListener("input", () => handlers.onDirty?.(), { signal });
  }

  function read(): ComposeFields {
    return { to: to.value.trim(), cc: cc.value.trim(), subject: subject.value.trim(), body: body.value };
  }

  function setFields(fields: Partial<ComposeFields>): void {
    if (fields.to !== undefined) to.value = fields.to;
    if (fields.cc !== undefined) cc.value = fields.cc;
    if (fields.subject !== undefined) subject.value = fields.subject;
    if (fields.body !== undefined) body.value = fields.body;
  }

  function setStatus(text: string): void {
    status.textContent = text;
  }

  async function save(): Promise<void> {
    if (busy) return;
    busy = true;
    status.textContent = "Saving…";
    try {
      status.textContent = await handlers.onSave(read());
    } catch (err) {
      status.textContent = err instanceof Error ? err.message : "Save failed";
    } finally {
      busy = false;
    }
  }

  async function send(): Promise<void> {
    if (busy) return;
    busy = true;
    status.textContent = "Sending…";
    try {
      status.textContent = await handlers.onSend(read());
    } catch (err) {
      status.textContent = err instanceof Error ? err.message : "Send failed";
    } finally {
      busy = false;
    }
  }

  return {
    el: form,
    read,
    setFields,
    setStatus,
    focus: () => to.focus(),
    dispose(): void {
      abort.abort();
      form.remove();
    },
  };
}

function addressRow(label: string, input: HTMLInputElement): HTMLElement {
  return h(
    "div",
    { class: "sure-mail-compose__address" },
    h("span", { class: "sure-mail-compose__label", text: label }),
    h("div", { class: "sure-mail-compose__chips" }, input),
  );
}
