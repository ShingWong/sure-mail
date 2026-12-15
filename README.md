# sure-mail

A local-first mail client whose entire logic lives in a **headless core
compiled to WASM** (`core.wasm`), cleanly separated from every host. The
core performs **zero I/O**: it queues effects, the host executes them and
feeds results back. Same binary, many hosts: Node CLI now, browser and
Thunderbird plugin later.

- The host↔core contract: [packages/core/API.md](packages/core/API.md)

## Install

Windows (primary): download **`sure-mail-setup.exe`** from the
[latest GitHub release](https://github.com/ShingWong/sure-mail/releases/latest)
and run it. It installs to `%LOCALAPPDATA%\Programs\sure-mail`, keeps the
previous build as `sure-mail.exe.old`, and adds a Start Menu shortcut.

Linux:

```sh
curl -fsSL https://github.com/ShingWong/sure-mail/releases/latest/download/install.sh | sh
```

Windows PowerShell (script alternative, same install path):

```powershell
irm https://github.com/ShingWong/sure-mail/releases/latest/download/install.ps1 | iex
```

Inspect before running:

```sh
curl -fsSLO https://github.com/ShingWong/sure-mail/releases/latest/download/install.sh
less install.sh
sh install.sh
```

`install.sh` accepts `--version vX.Y.Z` and `--uninstall`; `install.ps1`
accepts `-Version`, `-Uninstall` and `-NoPath` when run from a saved file.
Supported assets are `linux-x64` and `win32-x64`; macOS is not built in this
milestone.

## Packages (npm workspaces)

| package | role |
|---------|------|
| `packages/core` | AssemblyScript sources → `dist/core.wasm` (+ asc raw bindings `dist/core.js` / `.d.ts`). JSON, base64, op registry, effects/feeds — all hand-rolled (AS ships no JSON, no exceptions). |
| `packages/host-node` | Reference reactor (`MailCore.drive` / `runOp`) + ports: `node:net`/`node:tls`, `node:sqlite`, dns, http, TextDecoder, clock/random. |
| `packages/flows` | Shared host-side op compositions: the send flow and the `MailPort` adapter (`createSureMailPort`). |
| `packages/cli` | The `sure-mail` executable (Node ≥22 type stripping, no build step). |

The generic host plumbing — the WASM loader/ABI handshake, the dual-port
loopback UI + relay host, the SEA packager (`sure-pack`), the self-updater and
the cold-start bench — comes from the published
[`@shing.wong/sure-wasm-helper`](https://www.npmjs.com/package/@shing.wong/sure-wasm-helper)
`0.2.0`. The mail core, the relay wire protocol, the `~/.sure-mail` store and
the product manifest stay in this repository; the helper has no mail-domain
logic.

## Programmatic mail port

Hosts can consume `@shing.wong/sure-mail-model`'s `MailPort` contract
(`MAIL_PORT_CONTRACT = "mail-port.v1"`) through the reference adapter exported
by `@shing.wong/sure-mail-flows`:

```ts
import { MailCore } from "@shing.wong/sure-mail-host";
import { createSureMailPort } from "@shing.wong/sure-mail-flows";

const core = await MailCore.load({ dataDir });
core.init({});
const port = createSureMailPort((kind, args, timeoutMs) => core.runOp(kind, args, timeoutMs));
```

`sendOutbound` runs the shared compose → SMTP → Sent append → audit flow;
`listInbound` / `getInbound` / `readInboundAttachment` / `readInboundAttachments`
are read-only views over the local store with decoded attachment bytes and RFC
5322 provenance headers. Details and wiring: [docs/MAIL-PORT.md](docs/MAIL-PORT.md).

## Quickstart

```bash
npm install
npm run build      # packages in dependency order (core.wasm first)
npm test           # build + node --test in every package (offline: mock/loopback only)
npm run lint       # tsc --noEmit + asc --noEmit

# the CLI (Node ≥22 type stripping, no build step)
alias sure-mail='node packages/cli/src/sure-mail.ts'
sure-mail doctor
sure-mail account add alice@example.com --auto   # autodiscover, confirm, add
sure-mail account add me@example.com --host imap.example.com --smtp-host smtp.example.com --tls --user me@example.com --password-stdin
sure-mail folders
sure-mail sync                 # pull new mail into the local store
sure-mail list INBOX --unread
sure-mail read INBOX 42
sure-mail print INBOX 42 --out message.html   # point-accurate print HTML (sure-document)
sure-mail search invoice       # local FTS5

# compose and send (SMTP over implicit TLS; copy appended to Sent)
sure-mail send --to alice@example.com --subject "Hi" --body "first mail"
sure-mail reply INBOX 42 --body "thanks!"
sure-mail forward INBOX 42 --to bob@example.com
sure-mail draft save --to alice@example.com --subject "later"
sure-mail draft list
sure-mail draft send 1
```

### One file, no install (D18)

```bash
npm run build:web     # the UI the binary embeds
npm run package       # → dist/sure-mail   (~122 MB: node + the app, via sure-pack)
npm run test:cold     # packaged cold-start gate (<350 ms median)
./dist/sure-mail      # starts the host, opens the browser
```

`dist/sure-mail` is a Node single-executable application (SEA): it carries the
CLI, the built UI and `core.wasm`. Verify it before trusting it:

```bash
./dist/sure-mail --version        # e.g. 0.2.0 (build f1e5f9016565a1b2)
./dist/sure-mail doctor           # ABI, ports and store health
./dist/sure-mail                  # no args: start host, open http://127.0.0.1:8788/
./dist/sure-mail --port 8790      # same, but on another loopback port
./dist/sure-mail --no-open        # start the host without launching a browser
./dist/sure-mail sync             # every CLI verb works from the same file
```

What the first run does, so nothing is mysterious:

1. Extracts the UI to `~/.cache/sure-mail/ui-<ui-hash>` (`%LOCALAPPDATA%` on
   Windows) and writes `core.wasm` beside it. Later runs reuse that directory.
2. Stores account and mail data in `~/.sure-mail`, unless `SURE_MAIL_HOME`
   points elsewhere. No data is uploaded.
3. With no arguments, runs `serve --ui` bound to **127.0.0.1 only** and opens
   the browser after the listener is up. Keep that terminal open — closing it
   stops the host. `--port` and `--no-open` are the two useful overrides.

**One store, not two:** the GUI and the CLI read and write the same `~/.sure-mail`
files. An account added with `sure-mail account add …` appears in Settings
immediately, and an account added in the app appears in `sure-mail account list`.
The page sends core-owned store operations to the local host over a loopback-only
endpoint; when the page is served without a local host (a static build), it falls
back to its own OPFS store and is then independent by design.

Settings now covers the CLI's configuration surface: **Accounts** (list, add,
remove), **Retention** (view/set policy, dry run, apply), Appearance and Updates.
The dialog is composed from sure-ui's `settings`, `dialog`, `menu`, `form` and
`crud` families (and sure-factor's `settings` catalog entry) rather than
hand-rolled controls. Every skin uses the same class contract and only re-lays
the section nav: Gmail's left rail, Outlook's tab strip, Thunderbird's options
tree, or Mac Mail's segmented sheet.

**Multi-tab mail (v0.2.0):** the outer Spaces bar switches whole workspaces,
while the Mail space keeps a pinned **Mailbox** document plus one tab per
thread and per compose window. Double-click (or middle-click) a message to
open its conversation in a deduplicated full-width tab; reply, reply-all and
forward open compose documents; the Drafts folder opens a saved draft back
into its compose tab. Closing a dirty compose tab asks **Save draft /
Discard / Cancel** (Escape cancels), a successful send closes the tab only
after the draft is marked sent, and a closed tab always disposes its panel and
listeners. Tab state survives a reload in `sessionStorage` only: unsaved
drafts are never written, saved titles are stored as neutral `Thread`/`Draft`
placeholders and rehydrated from the local store, and stale threads/drafts
are dropped. `beforeunload` warns only while a compose tab has unsaved edits.
The inner tabs come from `@shing.wong/sure-ui@0.4.0`; the outer Spaces chrome
and all four skins are unchanged.

**Two ports, two jobs:** the UI is HTTP on **8788**; the relay is WebSocket on
**8787**. Opening `http://127.0.0.1:8787/` in a browser returns
`426 Upgrade Required` — that is the relay, not a web page, and the message now
points you back to the UI. In `serve --ui`, `--port` changes the **UI** port and
`--relay-port` changes the relay; in `serve --relay` alone, `--port` is the relay
port for historical reasons. The page itself always connects to the relay at
`ws://127.0.0.1:8787` unless you override it.

**In-app updates need the packaged binary.** `Install and restart` exits the
local host so a helper can swap the executable; the Settings status says so,
and the page reloads once the new build answers. A host started from a source
checkout refuses the swap (its `process.execPath` is `node`, not sure-mail) and
the status tells you to stop it and start the new build yourself.

Nothing native is compiled per platform: the same binary shape is packaged for
Linux and Windows. Windows builds are unsigned, so SmartScreen shows
*More info → Run anyway*; the installer on the releases page downloads the
same binary and verifies its SHA-256.

The public repository (code, releases) is
[github.com/ShingWong/sure-mail](https://github.com/ShingWong/sure-mail); this
checkout keeps the full history and the internal `plan/` material.

### Socket server (WASI 0.2 component)

`experiments/wasi-socket-server` is a tiny Rust `std` component — no sockets
crate, no TLS stack, no `wit-bindgen`. The runtime supplies TCP, DNS and
(client-side) TLS, so the **same artifact** was proven on Linux, Windows and an
embedded Android runtime. It is the evidence that a host can be portable
without per-platform native networking code.

```bash
# published artifact and checksum are on the public product page
curl -LO https://positronic-ai.us/downloads/wasi-socket-server-0.1.0.wasm
curl -LO https://positronic-ai.us/downloads/wasi-socket-server-0.1.0.wasm.sha256
sha256sum -c wasi-socket-server-0.1.0.wasm.sha256

curl https://wasmtime.dev/install.sh -sSf | bash   # one-time runtime install
FLAGS='-S cli=y -S tcp=y -S allow-ip-name-lookup=y -S inherit-network=y'

# terminal 1 — accept and echo on loopback
wasmtime run $FLAGS wasi-socket-server-0.1.0.wasm listen 127.0.0.1:9100

# terminal 2 — dial it and read the reply
wasmtime run $FLAGS wasi-socket-server-0.1.0.wasm connect 127.0.0.1:9100 hello
```

Terminal 1 prints `listening on 127.0.0.1:9100`; terminal 2 prints
`connected to 127.0.0.1:9100` and `reply: hello`. That round trip is the whole
test: the guest held no socket implementation of its own. Build the same
artifact from source with `cargo build --release --target wasm32-wasip2` in
`experiments/wasi-socket-server` (~146 KB). Full flags, results and the
Android embedding are documented on the
[product page](https://positronic-ai.us/sure-mail/).

This component is **not** the browser client's transport. The browser talks to
a local host on loopback; from a source build that host is
`sure-mail serve --relay`. The WASI component proves such a host can exist
without native code — it does not speak IMAP and it holds no mail.

Testing is offline-first: the IMAP/SMTP layers are proven against
in-process mocks and loopback sockets; live-account smoke tests are
opt-in via `SURE_MAIL_TEST_ACCOUNT`, live autodiscover via
`SURE_MAIL_TEST_AUTODISCOVER`, and a live self-addressed send via
`SURE_MAIL_TEST_SEND_ACCOUNT` (see `packages/cli/test/live/`) and never
part of the default gate. The agentic host↔core contract is
[packages/core/API.md](packages/core/API.md).

### Printing

`sure-mail print <folder> <uid> [--out <path>]` reads the **local** stored
message (no network) and renders a point-accurate printable document through
`@shing.wong/sure-document`. The layout lives in
`packages/cli/src/print.ts`; sure-document owns expression evaluation, the
`@page` rule, sheet geometry and headers/footers. Output goes to stdout unless
`--out` is given, so it pipes cleanly into a browser print dialog or a file.
This was missing from the original build plan: M0–M7 covered reading and
sending but never the paper path.

## State tracking

Project status lives in [`plan/state.json`](plan/state.json) (updated via
`node scripts/state.mjs` every session — see AGENTS.md).

## License

**MIT** — this version, and every package in this repository
(`@shing.wong/sure-mail-*`). The full text is in [LICENSE](LICENSE).

MIT is deliberate: it is the one licence every host in this project's scope can
consume, including the ones that cannot take copyleft.

An **enterprise edition** will be released later under **AGPL**. It is a separate
line, not a change to this one — this version stays MIT, and nothing here is
relicensed by it.
