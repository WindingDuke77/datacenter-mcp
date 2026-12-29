// Finds the installed game and its saves. Everything here only reads.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'

export const APP_ID = '4170200'
const DATA = 'Data Center_Data'

// Asset files the tools may read, by short name. Callers never pass a path.
export const ASSETS = {
  level0: `${DATA}/level0`,
  level1: `${DATA}/level1`,
  sharedassets0: `${DATA}/sharedassets0.assets`,
  sharedassets1: `${DATA}/sharedassets1.assets`,
  resources: `${DATA}/resources.assets`,
  globalgamemanagers: `${DATA}/globalgamemanagers.assets`,
  metadata: `${DATA}/il2cpp_data/Metadata/global-metadata.dat`,
  // Written by MelonLoader on its first run and again after a game update.
  gameAssembly: 'MelonLoader/Il2CppAssemblies/Assembly-CSharp.dll',
}

const vdfValue = (text, key) => text.match(new RegExp(`"${key}"\\s+"([^"]*)"`, 'i'))?.[1]

function steamRoots() {
  const home = os.homedir()
  // MCP clients often start servers with a trimmed environment, so do not depend on ProgramFiles variables alone.
  const drive = process.env.SystemDrive || 'C:'
  let registry
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      registry = out.match(/SteamPath\s+REG_SZ\s+(.+)/)?.[1].trim()
    } catch { /* Steam not registered for this user */ }
  }
  return [
    registry,
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Steam'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Steam'),
    `${drive}\\Program Files (x86)\\Steam`,
    `${drive}\\Program Files\\Steam`,
    path.join(home, '.steam', 'steam'),
    path.join(home, '.local', 'share', 'Steam'),
    path.join(home, 'Library', 'Application Support', 'Steam'),
  ].filter(Boolean)
}

function readManifest(library) {
  try {
    const text = fs.readFileSync(path.join(library, 'steamapps', `appmanifest_${APP_ID}.acf`), 'utf8')
    const installdir = vdfValue(text, 'installdir')
    if (!installdir) return null
    const updated = Number(vdfValue(text, 'LastUpdated'))
    return {
      dir: path.join(library, 'steamapps', 'common', installdir),
      buildId: vdfValue(text, 'buildid') ?? null,
      lastUpdated: updated ? new Date(updated * 1000).toISOString() : null,
    }
  } catch { return null }
}

let found
export function findGame() {
  if (found) return found
  const override = process.env.DATACENTER_DIR
  if (override) {
    // The manifest sits two levels above an install inside a Steam library; fine if it is missing.
    const manifest = readManifest(path.resolve(override, '..', '..', '..'))
    found = { dir: path.resolve(override), buildId: manifest?.buildId ?? null, lastUpdated: manifest?.lastUpdated ?? null }
  } else {
    for (const root of steamRoots()) {
      let libraries = [root]
      try {
        const vdf = fs.readFileSync(path.join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8')
        libraries = [...vdf.matchAll(/"path"\s+"([^"]*)"/gi)].map((m) => m[1].replace(/\\\\/g, '\\'))
      } catch { /* no Steam here */ }
      for (const library of libraries) {
        found = readManifest(library)
        if (found) break
      }
      if (found) break
    }
  }
  if (!found || !fs.existsSync(path.join(found.dir, DATA))) {
    found = undefined
    throw new Error('Data Center install not found. Set DATACENTER_DIR to the game folder (the one holding "Data Center_Data").')
  }
  return found
}

export const assetPath = (key) => {
  if (!Object.hasOwn(ASSETS, key)) throw new Error(`Unknown asset "${key}". Use one of: ${Object.keys(ASSETS).join(', ')}`)
  return path.join(findGame().dir, ASSETS[key])
}

export const savesDir = () =>
  process.env.DATACENTER_SAVES || path.join(os.homedir(), 'AppData', 'LocalLow', 'Waseku', 'Data Center', 'saves')

// Only a bare *.save file name inside the saves folder is accepted.
export function savePath(file) {
  if (typeof file !== 'string' || !/^[^\\/:*?"<>|]+\.save$/i.test(file) || file.includes('..')) {
    throw new Error('Pass a save file name from list_saves (no folders), ending in .save')
  }
  const dir = path.resolve(savesDir())
  const full = path.resolve(dir, file)
  if (path.dirname(full) !== dir || !fs.existsSync(full)) throw new Error(`Save not found: ${file}`)
  return full
}

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

// A folder of the user's own, not the temp folder, which other users of the machine can write to on Linux.
export const cacheDir = () => path.join(process.platform === 'win32'
  ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  : path.join(os.homedir(), '.cache'), 'datacenter-mcp-cache')

// Derived data is cached outside the game folder, keyed by this server's version, the tag, and the path, size and
// mtime of the source file and of every other file in `deps` that `compute` reads.
const memo = new Map()
export function cached(file, tag, compute, deps = []) {
  let stamps
  try {
    stamps = [file, ...deps].map((f) => { const stat = fs.statSync(f); return `${f}|${stat.size}|${stat.mtimeMs}` })
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    throw new Error(`Game file missing: ${path.basename(e.path)}. Verify the game's files in Steam.`)
  }
  const key = crypto.createHash('sha1').update([VERSION, tag, ...stamps].join('|')).digest('hex')
  if (memo.has(key)) return memo.get(key)
  const cacheFile = path.join(cacheDir(), `${key}.json`)
  let value
  try { value = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) } catch {
    value = compute(fs.readFileSync(file))
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 })
      fs.writeFileSync(cacheFile, JSON.stringify(value))
    } catch { /* cache is optional */ }
  }
  memo.set(key, value)
  return value
}

const NATIVE_MODS = `${DATA}/StreamingAssets/Mods`

// MelonLoader prints its version at the top of each run's log.
function melonLoaderVersion(dir) {
  try { return fs.readFileSync(path.join(dir, 'MelonLoader', 'Latest.log'), 'utf8').slice(0, 5000).match(/MelonLoader v(\S+)/)?.[1] ?? null } catch { return null }
}

export function gameInfo() {
  const game = findGame()
  const list = (dir) => { try { return fs.readdirSync(path.join(game.dir, dir), { withFileTypes: true }) } catch { return [] } }
  const size = (rel) => { try { return fs.statSync(path.join(game.dir, rel)).size } catch { return null } }
  let saves = null
  try { saves = fs.readdirSync(savesDir()).filter((f) => f.toLowerCase().endsWith('.save')).length } catch { /* none */ }
  return {
    dir: game.dir,
    buildId: game.buildId,
    lastUpdated: game.lastUpdated,
    melonLoader: fs.existsSync(path.join(game.dir, 'MelonLoader')),
    melonLoaderVersion: melonLoaderVersion(game.dir),
    mods: list('Mods').map((e) => (e.isDirectory() ? `${e.name}/` : e.name)),
    // The game's own mod loader reads these folders, Steam Workshop items included (workshop_<id>).
    nativeMods: list(NATIVE_MODS).filter((e) => e.isDirectory()).map((e) => {
      let modName = null
      try {
        const config = JSON.parse(fs.readFileSync(path.join(game.dir, NATIVE_MODS, e.name, 'config.json'), 'utf8'))
        if (typeof config.modName === 'string') modName = config.modName.slice(0, 100)
      } catch { /* a mod that ships only a DLL has no config.json */ }
      return { folder: e.name, modName, files: list(`${NATIVE_MODS}/${e.name}`).slice(0, 30).map((f) => f.name) }
    }),
    dataFiles: [
      ...list(DATA).filter((e) => e.isFile()).map((e) => ({ file: `${DATA}/${e.name}`, bytes: size(`${DATA}/${e.name}`) })),
      { file: ASSETS.metadata, bytes: size(ASSETS.metadata) },
      { file: 'GameAssembly.dll', bytes: size('GameAssembly.dll') },
    ],
    savesDir: savesDir(),
    saveCount: saves,
  }
}

// `filter` takes every line and returns the ones to keep.
export function melonLog(lines, filter) {
  const file = path.join(findGame().dir, 'MelonLoader', 'Latest.log')
  if (!fs.existsSync(file)) throw new Error('No MelonLoader/Latest.log. MelonLoader is not installed or the game has not been run with it.')
  const all = fs.readFileSync(file, 'utf8').split(/\r?\n/)
  const kept = filter ? filter(all) : all
  return { file, modified: fs.statSync(file).mtime.toISOString(), totalLines: all.length, matchedLines: kept.length, lines: kept.slice(-lines) }
}
