import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { createStore } from '../lib/store.js'
import { createService } from '../lib/service.js'
import { createHandler, refusal, BASE } from '../lib/routes.js'
import { apply as applyPlugin } from '../lib/index.js'
import { makeWav, validateWav, scaleWav, playerCommand } from '../lib/audio.js'
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-signal-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const store = createStore(dir), played = []
  let at = new Date(2026, 10, 15, 12, 0).getTime()
  const service = createService(store, { now: () => at, player: { play: async file => { played.push(fs.readFileSync(file)); return { ok: true } }, dispose() {} } })
  t.after(() => service.dispose())
  return { dir, store, service, played, advance: ms => { at += ms } }
}
const session = { id: 's', header: { origin: 'user' } }
const end = turn => ({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
test('host-persisted settings survive restart, malformed settings degrade, custom files are bounded', t => {
  const { dir, store } = fixture(t)
  store.update({ volume: 0.23, events: { approval: { enabled: true } } })
  assert.equal(createStore(dir).settings.volume, 0.23)
  assert.equal(createStore(dir).settings.events.approval.enabled, true)
  fs.writeFileSync(path.join(dir, 'settings.json'), '{broken')
  assert.ok(createStore(dir).warning)
  const wav = makeWav(); assert.ok(validateWav(wav)); store.setCustom(wav); assert.deepEqual(store.custom(), wav)
  assert.throws(() => validateWav(Buffer.from('not audio')))
  const bad = Buffer.from(wav); bad.writeUInt32LE(0xffffffff, 40); assert.throws(() => validateWav(bad))
  assert.ok(scaleWav(wav, 0).subarray(44).every(v => v === 0))
})
test('foreground gating expires, cooldown merges bursts, mute resets with service', async t => {
  const { store, service, advance, played } = fixture(t)
  store.update({ backgroundOnly: true, output: 'native' })
  service.presence('client', true)
  assert.equal(service.onEvent(session, end(1)), null)
  advance(16000)
  assert.ok(service.onEvent(session, end(2)))
  assert.equal(service.onEvent(session, end(3)), null)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(played.length, 1)
  advance(1000); service.mute(true)
  assert.equal(service.onEvent(session, end(4)), null)
})
test('browser claim is exactly once across pages and old deliveries expire', t => {
  const { store, service, advance } = fixture(t)
  store.update({ output: 'browser' })
  const first = service.onEvent(session, end(1))
  assert.ok(service.claim(first.seq)); assert.equal(service.claim(first.seq), null)
  advance(1000); const second = service.onEvent(session, end(2)); advance(16000)
  assert.equal(service.claim(second.seq), null)
})
test('HTTP rejects foreign origins, DNS rebinding and non-owner principals', () => {
  const owner = { requestRejection: () => undefined, admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
  const req = { headers: { host: '127.0.0.1:8520', origin: 'http://127.0.0.1:8520' } }
  assert.equal(refusal(req, owner), null)
  assert.equal(refusal({ headers: { ...req.headers, origin: 'https://evil.example' } }, owner), 403)
  assert.equal(refusal({ headers: { host: 'evil.example:8520' } }, owner), 403)
  assert.equal(refusal(req, undefined), 401)
  assert.equal(refusal(req, { requestRejection: () => undefined, admit: () => ({ peer: { principal: { kind: 'guest' } } }) }), 403)
})
test('real HTTP route validates auth, JSON, upload limits, and saves settings', async t => {
  const { service } = fixture(t)
  const handler = createHandler(service, () => ({ requestRejection: () => undefined, admit: req => req.headers['x-test-owner'] === 'yes' ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 } }))
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = 'http://127.0.0.1:' + server.address().port + BASE
  assert.equal((await fetch(base + '/status')).status, 401)
  const headers = { 'x-test-owner': 'yes', 'content-type': 'application/json' }
  const saved = await fetch(base + '/settings', { method: 'POST', headers, body: JSON.stringify({ volume: 0.2 }) })
  assert.equal(saved.status, 200); assert.equal((await saved.json()).settings.volume, 0.2)
  assert.equal((await fetch(base + '/settings', { method: 'POST', headers, body: '[]' })).status, 400)
  assert.equal((await fetch(base + '/custom.wav', { method: 'PUT', headers, body: makeWav() })).status, 200)
  assert.equal((await fetch(base + '/custom.wav', { method: 'PUT', headers, body: Buffer.alloc(2 * 1024 * 1024 + 1) })).status, 413)
})
test('Windows command uses hidden process and environment data, not path interpolation', () => {
  const maliciousLookingPath = "D:/audio/it's $(calc).wav"
  const spec = playerCommand(maliciousLookingPath, 'win32')
  const code = Buffer.from(spec.args.at(-1), 'base64').toString('utf16le')
  assert.equal(spec.env.DSH_TASK_SIGNAL_WAV, maliciousLookingPath)
  assert.ok(!code.includes(maliciousLookingPath)); assert.ok(spec.args.includes('Hidden'))
})
test('Codex is the default; imported application presets work without redistribution', async t => {
  const { store, service, played } = fixture(t)
  assert.equal(store.settings.events.done.sound, 'codex')
  store.setPreset('codex', makeWav('ding', 1))
  store.setPreset('zcode', makeWav('knock', 1))
  assert.deepEqual(service.status().presets, { codex: true, zcode: true })
  const result = await service.preview('codex')
  assert.equal(result.ok, true); assert.ok(played[0].length > 44)
  assert.throws(() => store.setPreset('../outside', Buffer.from('x')))
  assert.equal(store.preset('../outside'), null)
})
test('an unloading plugin cannot remove a replacement instance playback file', t => {
  const { dir, store } = fixture(t), replacement = createStore(dir)
  const oldFile = store.writePlayback(makeWav()), newFile = replacement.writePlayback(makeWav('music'))
  assert.notEqual(oldFile, newFile)
  store.cleanupPlayback()
  assert.equal(fs.existsSync(oldFile), false)
  assert.equal(fs.existsSync(newFile), true)
  replacement.cleanupPlayback()
})


test('Host policy is authoritative, synchronous and runs before owner, body and service work', async () => {
  const req = { method: 'POST', url: BASE + '/settings', headers: { host: '127.0.0.1:8520', 'content-type': 'application/json' }, [Symbol.asyncIterator]() { throw new Error('must not read body') } }
  let admits = 0, work = 0
  const admit = () => { admits++; return { peer: { principal: { kind: 'owner' } } } }
  for (const make of [() => 401, () => 403, () => null, () => false, () => 0, () => 200, () => ({}), () => Promise.resolve(undefined), () => Promise.reject(new Error('async policy')), () => ({ then: (_ok, reject) => reject(new Error('thenable policy')) }), () => { throw new Error('broken policy') }]) {
    const answer = make
    const service = { store: { update() { work++ } } }
    let status
    const res = { writeHead(code) { status = code }, end() {} }
    await createHandler(service, () => ({ requestRejection: answer, admit }))(req, res)
    assert.ok([401, 403].includes(status))
  }
  assert.equal(admits, 0); assert.equal(work, 0)
  assert.equal(refusal(req, { admit }), 401)
  assert.equal(refusal(req, { requestRejection: () => undefined }), 401)
  for (const make of [() => undefined, () => null, () => ({}), () => ({ rejection: undefined }), () => ({ rejection: 200 }), () => ({ peer: {} }), () => Promise.reject(new Error('async owner'))]) {
    assert.equal(refusal(req, { requestRejection: () => undefined, admit: make }), 403)
  }
  await new Promise(resolve => setImmediate(resolve))
})

test('DSH 0.3.0 HostConnectionService uses isTrustedRequest and admit when requestRejection is absent', async () => {
  const req = { method: 'POST', url: BASE + '/settings', headers: { host: '127.0.0.1:8520', 'content-type': 'application/json' } }
  let admits = 0
  const admit = () => { admits++; return { peer: { principal: { kind: 'owner' } } } }
  assert.equal(refusal(req, { isTrustedRequest: () => true, admit }), null)
  assert.equal(admits, 1)
  admits = 0
  for (const trust of [() => false, () => null, () => 1, () => Promise.resolve(true), () => Promise.reject(new Error('async trust')), () => { throw new Error('broken trust') }]) {
    assert.equal(refusal(req, { isTrustedRequest: trust, admit }), 403)
  }
  assert.equal(admits, 0)
  assert.equal(refusal(req, { isTrustedRequest: () => true, admit: () => ({ rejection: 401 }) }), 401)
  assert.equal(refusal(req, { isTrustedRequest: () => true, admit: () => ({ peer: { principal: { kind: 'guest' } } }) }), 403)
  assert.equal(
    refusal(
      req,
      { isTrustedRequest: () => true, admit: () => { throw new Error('cannot get property "connection.authentication" without inject') } },
      { authenticate: () => ({ peer: { principal: { kind: 'owner' } } }) },
    ),
    null,
  )
  // DSH 0.4.0-rc.1 / Cordis 4.3: associated service key uses ':' instead of '.'.
  assert.equal(
    refusal(
      req,
      { isTrustedRequest: () => true, admit: () => { throw new Error('cannot get property "connection:authentication" without inject') } },
      { authenticate: () => ({ peer: { principal: { kind: 'owner' } } }) },
    ),
    null,
  )
  await new Promise(resolve => setImmediate(resolve))
})

test('apply activates on Cordis 4.2 where reading uninjected ctx.root throws', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-signal-apply-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  t.after(() => {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const events = []
  const routes = []
  const disposers = []
  const ctx = {
    get root() { throw new Error('cannot get property "root" without inject') },
    get() { return undefined },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    on(name, listener) { events.push(name); return () => {} },
    inject(deps, cb) {
      assert.deepEqual(deps, ['webServer', 'connection'])
      cb({
        get() { return undefined },
        effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
        webServer: { register(route) { routes.push(route); return () => {} } },
      })
    },
    logger: { info() {}, warn() {} },
  }
  applyPlugin(ctx)
  t.after(() => disposers.forEach(d => d()))
  assert.deepEqual(events, ['session/event', 'session/disposed'])
  assert.equal(routes.length, 1)
  assert.equal(routes[0].path, BASE)
})
