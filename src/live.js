// Talks to the bridge mod inside the running game (bridge/). Loopback only, read-only.
import fs from 'node:fs'
import path from 'node:path'
import { findGame } from './game.js'

const HOW = 'Build bridge/ and copy DataCenterMcpBridge.dll into the game\'s Mods folder (MelonLoader needed), then start the game.'

// The mod writes its port and token here on start and removes the file on a clean exit.
function bridgeInfo() {
  const file = path.join(findGame().dir, 'UserData', 'datacenter-mcp-bridge.json')
  let info
  try { info = JSON.parse(fs.readFileSync(file, 'utf8')) } catch {
    throw new Error(`The game is not running with the bridge mod (no ${path.basename(file)} in UserData). ${HOW}`)
  }
  if (!Number.isInteger(info.port) || info.port < 1024 || info.port > 65535 || !/^[0-9A-F]{16,128}$/.test(info.token)) {
    throw new Error('The bridge info file is malformed. Restart the game to rewrite it.')
  }
  return info
}

export async function live(pathname, params = {}) {
  const info = bridgeInfo()
  const url = new URL(`http://127.0.0.1:${info.port}${pathname}`)
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, String(value))
  let response
  try {
    response = await fetch(url, { headers: { authorization: `Bearer ${info.token}` }, signal: AbortSignal.timeout(10000) })
  } catch {
    throw new Error(`No answer from the game on port ${info.port}. It is not running, or it was closed without cleaning up. ${HOW}`)
  }
  const body = await response.json()
  if (!response.ok) throw new Error(body.error || `Bridge answered ${response.status}`)
  return body
}
