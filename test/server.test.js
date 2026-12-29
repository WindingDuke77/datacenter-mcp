// Pure checks always run. Checks against real game data run only when the game is installed.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { findGame, savePath, assetPath } from '../src/game.js'
import { codeNames, compile, customers, dcToolsExport, localization, parseCsv, search, shopItems } from '../src/data.js'
import { listSaves, saveSummary } from '../src/saves.js'

let game = null
try { game = findGame() } catch { /* not installed: data tests skip */ }
const needsGame = { skip: game ? false : 'Data Center is not installed' }
let saves = []
try { saves = listSaves() } catch { /* no saves folder */ }
const needsSave = { skip: saves.length ? false : 'no save files found' }

test('parseCsv handles quotes, escaped quotes, commas and CRLF', () => {
  assert.deepEqual(parseCsv('uid,string,description\r\n1,New Game,\r\n2,"a, ""b""",note, more\r\n'),
    [['uid', 'string', 'description'], ['1', 'New Game', ''], ['2', 'a, "b"', 'note', ' more']])
})

test('invalid and oversized patterns are rejected', () => {
  assert.throws(() => compile('('), /Unterminated group/)
  assert.throws(() => compile('a'.repeat(201)), /too long/)
  assert.deepEqual(search(['Alpha', 'beta', 'alphabet'], '^alpha', 1), { total: 2, returned: 1, results: ['Alpha'] })
})

test('save and asset arguments cannot leave their folders', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcmcp-'))
  fs.writeFileSync(path.join(dir, 'ok.save'), '')
  const before = process.env.DATACENTER_SAVES
  process.env.DATACENTER_SAVES = dir
  try {
    assert.equal(savePath('ok.save'), path.join(dir, 'ok.save'))
    for (const bad of ['../ok.save', '..\\ok.save', 'sub/ok.save', path.join(dir, 'ok.save'), 'ok.txt', 'missing.save', '..save']) {
      assert.throws(() => savePath(bad), /Save not found|Pass a save file name/, bad)
    }
  } finally {
    if (before === undefined) delete process.env.DATACENTER_SAVES; else process.env.DATACENTER_SAVES = before
    fs.rmSync(dir, { recursive: true })
  }
  assert.throws(() => assetPath('../../secret'), /Unknown asset/)
})

test('shop prices match known in-game values', needsGame, () => {
  const item = Object.fromEntries(shopItems().map((i) => [i.key.replace('ShopItemSO_', ''), i]))
  assert.equal(item.Rack47U.price, 1250)
  assert.deepEqual([item.Switch_16RJ.price, item.Switch_16RJ.unlockXp], [250, 0])
  assert.deepEqual([item.Switch_32QSFP.price, item.Switch_32QSFP.unlockXp], [3800, 2500])
  assert.deepEqual([item['Router_4QSFP_16SFP 1'].price, item['Router_4QSFP_16SFP 1'].unlockXp], [12000, 700])
  assert.deepEqual([item.StorageBox3U.price, item.StorageBox3U.unlockXp], [15000, 1000])
  assert.equal(item.Rack47U.displayName, 'Lanberg Rack Cabinet 19" 47U/800X800')
})

test('customers decode to 34 entries with known requirements', needsGame, () => {
  const list = customers()
  assert.equal(list.length, 34)
  assert.deepEqual(list.map((c) => c.id), Array.from({ length: 34 }, (_, i) => i))
  assert.equal(list[0].name, 'Bermuda Triangle Backup')
  assert.deepEqual(list[0].iops, { system: 40000, risc: 0, mainframe: 0, gpu: 0 })
  assert.equal(list[33].name, 'EvilCorp')
  assert.equal(list[33].reputation, 7000)
})

test('localization and code names are readable', needsGame, () => {
  const tables = localization()
  assert.deepEqual(tables.English.find((r) => r.uid === 1), { uid: 1, text: 'New Game', comment: '' })
  assert.ok(tables.English.find((r) => r.uid === 377).text.includes('SAN (Storage Area Network)'))
  assert.ok(Object.keys(tables).length >= 10)
  assert.ok(codeNames().includes('openedWallUIDs'))
})

test('DC-Tools export has the expected shape', needsGame, () => {
  const out = dcToolsExport()
  assert.deepEqual(out.customers[0], {
    id: 1, name: 'Bermuda Triangle Backup', switch: null, rep: 0, image: null,
    requirements: { system: { iops: 40000, usable_ips: null }, risc: { iops: 0, usable_ips: null }, mainframe: { iops: 0, usable_ips: null }, gpu: { iops: 0, usable_ips: null } },
  })
  assert.deepEqual(out.prices.SERVER_PRICES.system, { '3u': 400, '7u': 1600 })
  assert.deepEqual(out.prices.SWITCH_PRICES, { tor: 250, core: 3800, agg: 3500, sfp4: 400 })
  assert.equal(out.prices.RACK_PRICE, 1250)
})

test('a save summarises with sane values and is left untouched', needsSave, () => {
  const { file } = saves[0]
  const full = savePath(file)
  const before = fs.statSync(full)
  const s = saveSummary(file)
  assert.ok(Number.isFinite(s.coins) && Number.isFinite(s.xp) && Number.isFinite(s.reputation))
  assert.ok(Number.isInteger(s.version))
  assert.ok(s.shopUnlocks.total > 0 && s.shopUnlocks.unlocked <= s.shopUnlocks.total)
  assert.deepEqual(s.classes.PlayerData.slice(1, 4).map((m) => m.name), ['coins', 'xp', 'reputation'])
  assert.ok(s.classes.SaveData.some((m) => m.name === 'wallPrice' && m.type === 'Primitive:Single'))
  const after = fs.statSync(full)
  assert.deepEqual([after.size, after.mtimeMs], [before.size, before.mtimeMs])
})

test('server answers over stdio', needsGame, async () => {
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/index.js', import.meta.url))],
    stderr: 'pipe',
  }))
  try {
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map((t) => t.name).sort(), ['customers', 'export_dc_tools_data', 'game_info', 'list_saves', 'live_find_objects', 'live_inspect_object', 'live_status', 'melon_log',
      'save_summary', 'search_asset_strings', 'search_code_names', 'search_text', 'shop_items'])
    assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true && t.description.length > 20))
    const call = async (name, args = {}) => {
      const res = await client.callTool({ name, arguments: args })
      return { isError: res.isError === true, body: res.isError ? res.content[0].text : JSON.parse(res.content[0].text) }
    }
    const info = await call('game_info')
    assert.equal(info.body.dir, game.dir)
    const san = await call('search_text', { query: 'SAN' })
    assert.ok(san.body.results.some((r) => r.uid === 377 && r.truncated && r.text.length === 600))
    const text = await call('search_text', { query: 'storage', limit: 3 })
    assert.equal(text.body.returned, 3)
    assert.ok(text.body.total > 3)
    assert.equal((await call('search_text', { uid: 1 })).body.text, 'New Game')
    assert.equal((await call('search_code_names', { pattern: '^StorageBox', limit: 5 })).body.returned, 5)
    const bad = await call('search_code_names', { pattern: '(' })
    assert.ok(bad.isError && /Unterminated group/.test(bad.body))
    const escape = await call('save_summary', { file: '..\\..\\..\\Windows\\win.ini' })
    assert.ok(escape.isError)
    const lang = await call('search_text', { query: 'x', language: 'Klingon' })
    assert.ok(lang.isError && /Available: /.test(lang.body))
  } finally {
    await client.close()
  }
})

test('live tools reach a bridge through its info file and token', async () => {
  // A stand-in for the in-game mod, in a throwaway "game folder", driven in a child process so the
  // real install found by the other tests is not involved.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcmcp-live-'))
  fs.mkdirSync(path.join(dir, 'Data Center_Data'))
  fs.mkdirSync(path.join(dir, 'UserData'))
  const token = 'AB12'.repeat(12)
  const seen = []
  const fake = http.createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization, host: req.headers.host, origin: req.headers.origin })
    const ok = req.headers.authorization === `Bearer ${token}`
    res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' })
    res.end(JSON.stringify(ok ? { total: 1, echo: req.url } : { error: 'Missing or wrong token' }))
  })
  await new Promise((resolve) => fake.listen(0, '127.0.0.1', resolve))
  const port = fake.address().port
  const run = (code) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, DATACENTER_DIR: dir }, cwd: path.dirname(fileURLToPath(import.meta.url)) })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.on('close', () => resolve(out.trim()))
  })
  const call = `import { live } from '../src/live.js'; try { console.log(JSON.stringify(await live('/find', { name: 'Rack 1', limit: 5, skipped: undefined }))) } catch (e) { console.log('ERR ' + e.message) }`
  try {
    assert.match(await run(call), /^ERR The game is not running with the bridge mod/)
    fs.writeFileSync(path.join(dir, 'UserData', 'datacenter-mcp-bridge.json'), JSON.stringify({ port, token, pid: 1, version: 'test' }))
    assert.deepEqual(JSON.parse(await run(call)), { total: 1, echo: '/find?name=Rack+1&limit=5' })
    assert.deepEqual(seen.at(-1), { url: '/find?name=Rack+1&limit=5', auth: `Bearer ${token}`, host: `127.0.0.1:${port}`, origin: undefined })
    fs.writeFileSync(path.join(dir, 'UserData', 'datacenter-mcp-bridge.json'), JSON.stringify({ port, token: 'CD34'.repeat(12), pid: 1 }))
    assert.equal(await run(call), 'ERR Missing or wrong token')
    fs.writeFileSync(path.join(dir, 'UserData', 'datacenter-mcp-bridge.json'), JSON.stringify({ port: 'http://example.com', token }))
    assert.match(await run(call), /^ERR The bridge info file is malformed/)
    await new Promise((resolve) => fake.close(resolve))
    fs.writeFileSync(path.join(dir, 'UserData', 'datacenter-mcp-bridge.json'), JSON.stringify({ port, token }))
    assert.match(await run(call), /^ERR No answer from the game on port/)
  } finally {
    fake.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
