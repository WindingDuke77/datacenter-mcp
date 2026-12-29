// Talks to the bridge mod inside the running game (bridge/). Loopback only. Reading is a GET; acting on the game
// is a POST with a JSON body, which the mod refuses unless the player has switched control on.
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

// body: when given, the request is a POST carrying it as JSON.
export async function live(pathname, params = {}, body) {
  const info = bridgeInfo()
  const url = new URL(`http://127.0.0.1:${info.port}${pathname}`)
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, String(value))
  let response
  try {
    response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${info.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    })
  } catch {
    throw new Error(`No answer from the game on port ${info.port}. It is not running, or it was closed without cleaning up. ${HOW}`)
  }
  const answer = await response.json()
  if (!response.ok) throw new Error(answer.error || `Bridge answered ${response.status}`)
  return answer
}

// Load a save by its file name (without .save), the way the game's own menus do it: from the main menu through
// the load list, from a running game through the pause menu. The game then loads for a few seconds.
export async function loadSave(name) {
  const call = (body) => live('/call', {}, body)
  const one = async (component) => (await live('/find', { component, exact: true, inactive: true, limit: 1 })).objects[0]
  const { scene } = await live('/status')
  if (scene !== 'MainMenu') {
    const pause = await one('PauseMenu')
    if (!pause) throw new Error('The game is neither at its main menu nor in a loaded game, so there is no menu to load from')
    await call({ path: pause.path, component: 'PauseMenu', method: 'Load', args: [name] })
    return { loading: name, from: scene }
  }
  const menu = await one('MainMenu')
  await call({ path: menu.path, component: 'MainMenu', method: 'LoadGame' })
  const labels = (await live('/find', { component: 'TextMeshProUGUI', exact: true, limit: 200 })).objects.filter((o) => o.path.includes('/GameSaves/'))
  for (const label of labels) {
    const text = (await live('/object', { path: label.path })).components.find((c) => c.type.endsWith('TextMeshProUGUI'))?.fields.m_text?.value
    if (!text) continue
    // The list shows display names; the game's own lookup turns one back into "file name;display name".
    const entry = (await call({ type: 'SaveSystem', method: 'GetRawSaveEntry', args: [text] })).result
    if (entry !== name && !entry.startsWith(`${name};`)) continue
    await call({ path: menu.path, component: 'MainMenu', method: 'Load', args: [{ path: label.path, component: 'TextMeshProUGUI' }] })
    return { loading: name, from: scene }
  }
  throw new Error(`The game's load list does not show ${name}. It lists only the most recent saves`)
}
