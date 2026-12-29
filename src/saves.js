// Reads Data Center save files (.NET BinaryFormatter). Read-only: nothing here writes to the saves folder.
import fs from 'node:fs'
import path from 'node:path'
import { savesDir, savePath } from './game.js'
import { parse } from './nrbf.js'

const MAX_ANSWER = 150_000
const BINARY_TYPES = ['Primitive', 'String', 'Object', 'SystemClass', 'Class', 'ObjectArray', 'StringArray', 'PrimitiveArray']
const PRIMITIVES = {
  1: 'Boolean', 2: 'Byte', 3: 'Char', 5: 'Decimal', 6: 'Double', 7: 'Int16', 8: 'Int32', 9: 'Int64', 10: 'SByte', 11: 'Single',
  12: 'TimeSpan', 13: 'DateTime', 14: 'UInt16', 15: 'UInt32', 16: 'UInt64',
}

const describe = (m) => {
  const kind = BINARY_TYPES[m.kind] ?? `type${m.kind}`
  if (m.kind === 0 || m.kind === 7) return `${kind}:${PRIMITIVES[m.detail] ?? m.detail}`
  // Generic arguments arrive assembly-qualified ("Name, Assembly-CSharp, Version=..., PublicKeyToken=null"); keep the names.
  return typeof m.detail === 'string' ? `${kind}:${m.detail.replace(/, [^[\],]+, Version=[^\]]*/g, '')}` : kind
}

export function listSaves() {
  const dir = savesDir()
  let files
  try { files = fs.readdirSync(dir) } catch { throw new Error(`Saves folder not found: ${dir}. Set DATACENTER_SAVES to override.`) }
  return files.filter((f) => f.toLowerCase().endsWith('.save')).map((file) => {
    const stat = fs.statSync(path.join(dir, file))
    let meta = null
    try { meta = fs.readFileSync(path.join(dir, file.replace(/\.save$/i, '.meta')), 'utf8').slice(0, 500) } catch { /* no .meta */ }
    return { file, bytes: stat.size, modified: stat.mtime.toISOString(), meta }
  }).sort((a, b) => b.modified.localeCompare(a.modified))
}

// The game's own classes in a save: not .NET collections or Unity vectors, and not enums, which are stored as
// objects with one member and say nothing about what the save contains.
function gameClasses({ byClass, classes }) {
  const isEnum = (name) => classes.get(name)?.length === 1 && classes.get(name)[0].name === 'value__'
  return [...byClass].filter(([name]) => !/^(System|UnityEngine)\./.test(name) && !isEnum(name))
}

export function saveObjects(file, className, limit, offset) {
  const save = parse(fs.readFileSync(savePath(file)))
  const found = gameClasses(save).find(([name]) => name === className)?.[1]
  if (!found) throw new Error(`No ${className} objects in this save. Classes it holds: ${gameClasses(save).map(([name]) => name).sort().join(', ')}`)
  // The root object reaches the whole save; show fewer nested levels rather than return megabytes, and when one
  // level is still too much, fewer objects. plain() throws a RangeError when a walk gets out of hand.
  const wanted = found.slice(offset, offset + limit)
  const build = (depth) => {
    const budget = { left: 2_000_000 }
    try { return wanted.map((object) => save.plain(object, depth, budget)) } catch (e) { if (e instanceof RangeError && depth > 1) return null; throw e }
  }
  const fits = (list) => { try { return list !== null && JSON.stringify(list).length <= MAX_ANSWER } catch { return false } }
  let depth = 4, objects = build(depth)
  while (!fits(objects) && depth > 1) objects = build(--depth)
  while (!fits(objects) && objects.length > 1) objects = objects.slice(0, Math.ceil(objects.length / 2))
  const answer = { file, class: className, total: found.length, offset, returned: objects.length, depth, objects }
  if (objects.length < wanted.length) answer.note = `Cut to ${objects.length} objects to stay under about ${MAX_ANSWER} characters. Ask for the rest with offset ${offset + objects.length}.`
  return answer
}

export function saveSummary(file, classNames = ['SaveData', 'PlayerData']) {
  const full = savePath(file)
  const buf = fs.readFileSync(full)
  const parsed = parse(buf)
  const { root, classes, plain } = parsed
  const save = root.values
  const player = plain(save.playerData, 1) ?? {}
  const unlocks = plain(save.shopItemUnlockStates, 2)

  return {
    file,
    bytes: buf.length,
    modified: fs.statSync(full).mtime.toISOString(),
    saveName: plain(save.nameOfSave) ?? null,
    version: save.version ?? null,
    coins: player.coins ?? null,
    xp: player.xp ?? null,
    reputation: player.reputation ?? null,
    wallPrice: save.wallPrice ?? null,
    saveComplete: save.saveComplete ?? null,
    shopUnlocks: Array.isArray(unlocks) ? { total: unlocks.length, unlocked: unlocks.filter((u) => u?.value === true).length } : null,
    objectCounts: Object.fromEntries(gameClasses(parsed).map(([name, objects]) => [name, objects.length])),
    classes: Object.fromEntries(classNames.map((name) =>
      [name, classes.has(name) ? classes.get(name).map((m) => ({ name: m.name, type: describe(m) })) : null])),
  }
}
