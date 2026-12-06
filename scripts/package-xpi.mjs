#!/usr/bin/env node
/** Build the Thunderbird .xpi for M6 from a pinned plugin checkout.
 *
 * The plugin tree is proprietary; this script never copies plugin code into
 * sure-mail. It overlays only the two bridge files that sure-mail owns, then
 * assembles a single archive with a VENDOR.md provenance manifest.
 *
 * Usage:
 *   SURE_MAIL_PLUGIN_DIR=/path/to/email-plugin \
 *     node scripts/package-xpi.mjs [--out dist/sure-mail-m6.xpi] [--pin <sha>]
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const pluginDir = resolve(process.env.SURE_MAIL_PLUGIN_DIR || arg('--plugin', ''))
const out = resolve(arg('--out', join(ROOT, 'dist', 'sure-mail-m6.xpi')))
const pin = arg('--pin', '')
if (!pluginDir || pluginDir === resolve('')) {
  console.error('Set SURE_MAIL_PLUGIN_DIR or pass --plugin <dir>.')
  process.exit(2)
}
const manifestPath = join(pluginDir, 'manifest.json')
let manifest
try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) } catch (e) {
  console.error(`cannot read plugin manifest: ${e.message}`)
  process.exit(2)
}
const EXT_ID = 'email-plugin@example.com'

/** Add WebAssembly compilation to an extension-page CSP without eval. */
function withWasmCsp(csp) {
  const directive = "'wasm-unsafe-eval'"
  if (!csp) return `script-src 'self' ${directive}; object-src 'self'`
  if (csp.includes(directive)) return csp
  if (/\bscript-src\b/i.test(csp)) {
    return csp.replace(/\bscript-src\b([^;]*)/i, (_match, rest) => `script-src${rest} ${directive}`)
  }
  return `${csp}; script-src 'self' ${directive}`
}
if (!manifest.browser_specific_settings?.gecko?.id?.includes(EXT_ID.split('@')[0])) {
  console.error('plugin manifest id does not look like the pinned Positronic email plugin')
  process.exit(2)
}

const tmp = mkdtempSync(join(tmpdir(), 'sure-mail-xpi-'))
try {
  const tree = join(tmp, 'tree')
  mkdirSync(tree)
  const EXCLUDED_DIRS = new Set(['.git', '__pycache__', '.pytest_cache', 'node_modules'])
  cpSync(pluginDir, tree, {
    recursive: true,
    filter: (source) => {
      const rel = relative(pluginDir, source)
      if (rel === '') return true
      if (rel.split(sep).some((part) => EXCLUDED_DIRS.has(part))) return false
      const name = basename(source)
      return !name.startsWith('test_') && name !== '.DS_Store'
    },
  })

  // Overlay: nativeMessaging permission + background bridge + spine + rows.
  if (!manifest.permissions.includes('nativeMessaging')) manifest.permissions.push('nativeMessaging')
  if (!manifest.permissions.includes('unlimitedStorage')) manifest.permissions.push('unlimitedStorage')
  // The spine's adapter may call browser.messages.getRaw itself.
  if (!manifest.permissions.includes('messagesRead')) manifest.permissions.push('messagesRead')
  // core.wasm needs WebAssembly compilation; do not grant eval.
  if (manifest.manifest_version >= 3) {
    const csp = manifest.content_security_policy ?? {}
    csp.extension_pages = withWasmCsp(csp.extension_pages)
    manifest.content_security_policy = csp
  } else {
    manifest.content_security_policy = withWasmCsp(manifest.content_security_policy)
  }
  if (!Array.isArray(manifest.background?.scripts)) {
    // Firefox MV3 event pages still load classic `background.scripts`; a
    // service_worker entry cannot import independent classic overlays.
    const worker = manifest.background?.service_worker
    if (!worker) throw new Error('plugin has neither background.scripts nor background.service_worker')
    manifest.background = { scripts: [worker] }
  }
  const scripts = manifest.background.scripts
  // spine/spine.js defines globalThis.SureMailSpine; js/spine.js uses it.
  // Order matters, and both are classic background scripts.
  for (const name of ['js/bridge.js', 'spine/spine.js', 'js/spine.js']) {
    if (!scripts.includes(name)) scripts.push(name)
  }
  writeFileSync(join(tree, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  mkdirSync(join(tree, 'js'), { recursive: true })
  for (const name of ['bridge.js', 'bridge-status.js', 'spine.js', 'spine-status.js']) {
    cpSync(join(ROOT, 'scripts', 'm6', name), join(tree, 'js', name))
  }

  // Embedded-core spine assets: core.wasm + sqlite-wasm/OPFS bundle. Built
  // from this repo (`npm run build:spine`), never from the plugin checkout.
  const spineDir = join(ROOT, 'dist-spine')
  if (!existsSync(join(spineDir, 'spine.js')) || !existsSync(join(spineDir, 'core.wasm'))) {
    throw new Error('dist-spine is missing; run `npm run build:spine` first')
  }
  mkdirSync(join(tree, 'spine'), { recursive: true })
  for (const name of [
    'spine.js',
    'store-worker.js',
    'core.wasm',
    'sqlite3.wasm',
    'sqlite3-opfs-async-proxy.js',
    'spine-meta.json',
    'LICENSE',
  ]) {
    cpSync(join(spineDir, name), join(tree, 'spine', name))
  }
  const tabPath = join(tree, 'tab.html')
  let tab = readFileSync(tabPath, 'utf8')
  const row = '<div id="tab-tiers"></div>'
  const script = '<script src="js/tab.js"></script>'
  if (!tab.includes(row) || !tab.includes(script)) throw new Error('tab.html markers changed; refusing a blind edit')
  tab = tab.replace(row, `<div id="tab-suremail-bridge">Sure-mail bridge: —</div>\n          <div id="tab-suremail-spine">Sure-mail spine: —</div>\n          ${row}`)
  tab = tab.replace(script, `${script}\n    <script src="js/bridge-status.js"></script>\n    <script src="js/spine-status.js"></script>`)
  writeFileSync(tabPath, tab)

  // The settings page is the one extension page reachable from Add-ons
  // Manager; give the e2e a deterministic link into the dashboard/tab page.
  const settingsPath = join(tree, 'settings.html')
  let settings = readFileSync(settingsPath, 'utf8')
  const bodyMarker = '<body>'
  if (!settings.includes(bodyMarker)) throw new Error('settings.html <body> marker changed')
  settings = settings.replace(bodyMarker,
    `${bodyMarker}\n    <p><a href="tab.html">Open Full view (M6 dashboard)</a></p>`)
  writeFileSync(settingsPath, settings)

  const coreVersion = JSON.parse(readFileSync(join(ROOT, 'packages', 'core', 'package.json'), 'utf8')).version
  const spineMeta = JSON.parse(readFileSync(join(tree, 'spine', 'spine-meta.json'), 'utf8'))
  const pluginHead = spawnSync('git', ['-C', pluginDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
  const date = new Date().toISOString().slice(0, 10)
  writeFileSync(join(tree, 'VENDOR.md'), `# Vendored components (M6)\n\n` +
    `- core.wasm / sure-mail core ABI: ${spineMeta.coreApiVersion} (core package ${coreVersion}; MIT, copyright notice retained)\n` +
    `- embedded spine: spine/core.wasm + spine/spine.js + spine/store-worker.js + sqlite3.wasm (sqlite-wasm, OPFS sahpool)\n` +
    `- plugin checkout: ${EXT_ID} v${manifest.version}, HEAD ${pin || pluginHead || 'unknown'}\n` +
    `- bridge files: scripts/m6/bridge.js + bridge-status.js from sure-mail (MIT)\n` +
    `- spine files: scripts/m6/spine.js + spine-status.js from sure-mail (MIT)\n` +
    `- spine built: ${spineMeta.builtAt}\n` +
    `- packaged: ${date}\n\n` +
    `The plugin tree remains proprietary. sure-mail contributes only the bridge/spine overlay;\n` +
    `no plugin source is copied into sure-mail.\n`)

  if (spawnSync('python3', ['--version']).status !== 0) throw new Error('python3 is required to write the .xpi')
  mkdirSync(dirname(out), { recursive: true })
  const py = [
    'import os,sys,zipfile',
    'z=zipfile.ZipFile(sys.argv[2],"w",zipfile.ZIP_DEFLATED)',
    'for root,_,files in os.walk(sys.argv[1]):',
    '  for f in files:',
    '    p=os.path.join(root,f); z.write(p,os.path.relpath(p,sys.argv[1]))',
    'z.close()',
  ].join('\n')
  const zip = spawnSync('python3', ['-c', py, tree, out], { encoding: 'utf8' })
  if (zip.status !== 0) throw new Error(`zip failed: ${zip.stderr}`)
  const sha = createHash('sha256').update(readFileSync(out)).digest('hex')
  console.log(`built ${out} (${manifest.version}, bridge + spine overlay, ${sha.slice(0, 16)}…)`)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
