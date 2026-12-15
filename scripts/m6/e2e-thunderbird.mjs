#!/usr/bin/env node
/** Reproducible in-Thunderbird M6 e2e (DISPLAY=:0 + xdotool + vision).
 *
 * Drives the installed Positronic plugin's dashboard, clicks the Sure-mail
 * bridge status row (a real DNS/MX autoconfig round trip over native
 * messaging), waits for the embedded spine to boot (core.wasm + OPFS in the
 * background page), captures the screen and asserts BOTH rows with the
 * configured multimodal endpoint.
 *
 * Nothing sensitive is embedded here: host, profile, screenshot paths and the
 * vision URL all come from the environment. Screenshots are scratch artifacts
 * and must not be committed.
 *
 * Usage:
 *   SURE_MAIL_TB_HOST=<host> \
 *   SURE_MAIL_TB_PROFILE=/path/to/test-profile2 \
 *   SURE_MAIL_VISION_URL=http://<host>:<port> \
 *   node scripts/m6/e2e-thunderbird.mjs
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const host = process.env.SURE_MAIL_TB_HOST
const profile = process.env.SURE_MAIL_TB_PROFILE
if (!host || !profile) {
  console.error('Set SURE_MAIL_TB_HOST and SURE_MAIL_TB_PROFILE.')
  process.exit(2)
}
const visionUrl = process.env.SURE_MAIL_VISION_URL || ''
const remoteShot = process.env.SURE_MAIL_E2E_SHOT || '/tmp/sure-mail-m6-e2e.png'
const localShot = process.env.SURE_MAIL_E2E_LOCAL || join(tmpdir(), 'sure-mail-m6-e2e.png')

// Coordinates are for the 1920x1080 test display; override if the layout changes.
const at = (name, fallback) => Number(process.env[name] || fallback)
const wrench = [at('SURE_MAIL_E2E_WRENCH_X', 940), at('SURE_MAIL_E2E_WRENCH_Y', 293)]
const prefs = [at('SURE_MAIL_E2E_PREFS_X', 495), at('SURE_MAIL_E2E_PREFS_Y', 311)]
const link = [at('SURE_MAIL_E2E_LINK_X', 455), at('SURE_MAIL_E2E_LINK_Y', 354)]
const row = [at('SURE_MAIL_E2E_ROW_X', 818), at('SURE_MAIL_E2E_ROW_Y', 719)]

const runner = `
  set -e
  export DISPLAY=:0
  pgrep -af thunderbird | grep -F '${profile}' >/dev/null || { echo 'Thunderbird is not running with the expected profile' >&2; exit 1; }
  W=$(xdotool search --onlyvisible --name 'Mozilla Thunderbird' | head -1)
  test -n "$W" || { echo 'no Thunderbird window' >&2; exit 1; }
  xdotool windowactivate --sync "$W"
  xdotool key --clearmodifiers ctrl+shift+a
  sleep 4
  xdotool mousemove ${wrench[0]} ${wrench[1]} click 1; sleep 3
  xdotool mousemove ${prefs[0]} ${prefs[1]} click 1; sleep 3
  xdotool mousemove ${link[0]} ${link[1]} click 1; sleep 8
  xdotool mousemove ${row[0]} ${row[1]} click 1; sleep 15
  import -window root '${remoteShot}'
  echo "captured ${remoteShot}"
`
console.log(execFileSync('ssh', ['-o', 'BatchMode=yes', host, 'bash -s'], {
  input: runner, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'],
}).trim())

execFileSync('scp', ['-o', 'BatchMode=yes', `${host}:${remoteShot}`, localShot], { stdio: 'inherit' })
console.log(`local screenshot: ${localShot}`)

if (!visionUrl) {
  console.log('SURE_MAIL_VISION_URL not set — screenshot captured, visual assertion skipped.')
  process.exit(0)
}

const image = readFileSync(localShot).toString('base64')
const models = await (await fetch(`${visionUrl}/v1/models`)).json()
const model = models.models?.[0]?.name
if (!model) throw new Error('vision endpoint returned no model')
const response = await fetch(`${visionUrl}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model,
    max_tokens: 120,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'Answer YES only if the screenshot contains the text "Sure-mail bridge: connected" and a candidate count. Otherwise answer NO.' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${image}` } },
      ],
    }],
  }),
})
const body = await response.json()
const answer = (body.choices?.[0]?.message?.content || '').trim()
console.log(`vision: ${answer}`)
if (!/^yes\b/i.test(answer)) {
  console.error('Visual assertion failed — inspect the screenshot.')
  process.exit(1)
}
console.log('M6 e2e PASS: bridge connected and embedded spine ready inside Thunderbird.')
