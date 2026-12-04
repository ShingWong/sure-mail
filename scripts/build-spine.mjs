#!/usr/bin/env node
/** Build the embedded-core spine for the M6 Thunderbird plugin.
 *
 * Output: dist-spine/ with
 *   spine.js                       IIFE bundle, globalThis.SureMailSpine
 *   store-worker.js                ESM store worker (sqlite3.wasm/OPFS)
 *   core.wasm                      the shipped core artifact
 *   sqlite3.wasm + opfs proxy      sqlite-wasm assets
 *   index.html                     dependency-free harness page
 *
 * The bundle is a classic script on purpose: Thunderbird MV2 loads background
 * scripts as classic scripts, and Firefox MV3 background.scripts behave the
 * same way. The store worker stays an ES module (`new Worker(..., {type})`).
 *
 * Usage: node scripts/build-spine.mjs [--out dist-spine]
 */
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const outDir = resolve(arg('--out', join(ROOT, 'dist-spine')))
const hostWeb = join(ROOT, 'packages', 'host-web')
const require = createRequire(join(hostWeb, 'package.json'))
const { build } = await import(pathToFileURL(require.resolve('esbuild')).href)

const common = {
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  sourcemap: true,
  logLevel: 'info',
}

await rm(outDir, { recursive: true, force: true })
await mkdir(outDir, { recursive: true })

// Classic background-script bundle: one global, no module loading required.
await build({
  ...common,
  format: 'iife',
  globalName: 'SureMailSpine',
  // A classic background script has no import.meta; every asset URL is
  // passed in explicitly by the adapter/harness.
  supported: { 'import-meta': false },
  entryPoints: [join(hostWeb, 'src', 'spine.ts')],
  outfile: join(outDir, 'spine.js'),
})

// Store worker: a real module Worker (esbuild keeps it as ESM).
await build({
  ...common,
  format: 'esm',
  // The worker keeps a real import.meta.url: sqlite-wasm resolves
  // sqlite3.wasm relative to it.
  supported: { 'import-meta': true },
  entryPoints: [join(hostWeb, 'src', 'store', 'worker.ts')],
  outfile: join(outDir, 'store-worker.js'),
})

const corePkg = JSON.parse(await readFile(join(ROOT, 'packages', 'core', 'package.json'), 'utf8'))
const coreSource = await readFile(join(ROOT, 'packages', 'core', 'src', 'index.ts'), 'utf8')
const apiVersion = /CORE_VERSION\s*=\s*"([^"]+)"/.exec(coreSource)?.[1] ?? 'unknown'
const coreWasm = require.resolve('@shing.wong/sure-mail-core/wasm', { paths: [join(hostWeb)] })
const sqliteWasm = require.resolve('@sqlite.org/sqlite-wasm/sqlite3.wasm', { paths: [join(hostWeb)] })
await cp(coreWasm, join(outDir, 'core.wasm'))
await cp(sqliteWasm, join(outDir, 'sqlite3.wasm'))
await cp(join(dirname(sqliteWasm), 'sqlite3-opfs-async-proxy.js'), join(outDir, 'sqlite3-opfs-async-proxy.js'))
await cp(join(hostWeb, 'web', 'spine.html'), join(outDir, 'index.html'))
await cp(join(hostWeb, 'web', 'spine-boot.js'), join(outDir, 'spine-boot.js'))

await cp(join(ROOT, 'LICENSE'), join(outDir, 'LICENSE'))
await writeFile(
  join(outDir, 'spine-meta.json'),
  JSON.stringify({ coreApiVersion: apiVersion, corePackageVersion: corePkg.version, builtAt: new Date().toISOString() }, null, 2) + '\n',
)

console.log(`built ${outDir} (core ABI ${apiVersion}, package ${corePkg.version})`)
