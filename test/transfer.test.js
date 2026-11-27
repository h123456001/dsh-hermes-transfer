import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { dshTranscript, codexRollout, parseHermesExport, hermesTranscript, importIdentity, dshEvents, epochMillis, parseCommand, matchesEventPrefix, matchesTranscriptPrefix } from '../transfer.js'
import { HermesTransfer, apply } from '../index.js'

const cwd = path.resolve('test-workspace')
const row = () => ({ id: '20261127_120000_abcd12', title: '中文迁移', model: 'test-model', started_at: 1795777200, messages: [
  { role: 'user', content: '你好，帮我分析代码\n```js\nlet x = 1\n```', timestamp: 1795777201 },
  { role: 'assistant', content: '分析完成。', timestamp: 1795777202 },
] })
const messageEvent = (type, data, seq, extra = {}) => ({ type, data, seq, time: 1795777200000 + seq, surfaceOp: 'append', ...extra })
const snapshot = () => ({ session: { id: 'dsh-source', createdAt: 1795777200000, cwd }, events: [
  messageEvent('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '请分析中文代码' }] }, 0),
  messageEvent('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '<system-reminder>ACTUAL_INJECTED_SECRET' }] }, 1),
  messageEvent('user/message', { role: 'user', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'INJECTED_SECRET' }] }, 2),
  messageEvent('assistant/message', { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'PRIVATE_REASONING' }, { type: 'text', text: '分析中' }, { type: 'tool-call', name: 'read', id: 'c1', arguments: '{"path":"secret"}' }] } }, 3),
  messageEvent('tool/result', { message: { role: 'tool', content: [{ type: 'text', text: 'RAW_TOOL_SECRET' }] } }, 4),
  messageEvent('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'COMPACTION_REPLACEMENT' }] }, 5, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 4 } }),
] })

test('DSH human transcript preserves Unicode and tool names without private/injected content or compaction duplicates', () => {
  const turns = dshTranscript(snapshot())
  assert.equal(turns.length, 2)
  assert.equal(turns[0].content, '请分析中文代码')
  assert.equal(turns[1].content, '分析中\n\n[ran tool: read]')
  assert.doesNotMatch(JSON.stringify(turns), /SECRET|PRIVATE_REASONING|COMPACTION_REPLACEMENT/)
})

test('Codex rollout contains the exact records accepted by Hermes foreign parser', () => {
  const { text, turns } = codexRollout(snapshot())
  const lines = text.trim().split('\n').map(JSON.parse)
  assert.equal(lines[0].type, 'session_meta')
  assert.equal(lines[0].payload.id, 'dsh-source')
  assert.equal(lines[0].payload.cwd, cwd)
  assert.equal(lines[1].payload.content[0].type, 'input_text')
  assert.equal(lines[2].payload.content[0].type, 'output_text')
  assert.deepEqual(lines.slice(1).map(line => ({ role: line.payload.role, content: line.payload.content[0].text })), turns.map(({ role, content }) => ({ role, content })))
})

test('Hermes JSON/JSONL parsing supports BOM, CRLF, arrays and pretty single-session exports', () => {
  const one = row(), two = { ...row(), id: 'another' }
  assert.deepEqual(parseHermesExport('\uFEFF' + JSON.stringify(one) + '\r\n\r\n' + JSON.stringify(two) + '\r\n'), [one, two])
  assert.deepEqual(parseHermesExport(JSON.stringify(one, null, 2)), [one])
  assert.deepEqual(parseHermesExport(JSON.stringify({ sessions: [one, two] })), [one, two])
  assert.deepEqual(parseHermesExport(JSON.stringify([one])), [one])
})

test('Broken and wrong-format imports fail with context rather than dropping rows', () => {
  assert.throws(() => parseHermesExport(''), /为空/)
  assert.throws(() => parseHermesExport(JSON.stringify(row()) + '\n{broken'), /第 2 行/)
  assert.throws(() => parseHermesExport('{"messages":[]}'), /session id/)
  assert.throws(() => hermesTranscript({ ...row(), messages: [{ role: 'unknown', content: 'no' }] }), /role 无效/)
  assert.throws(() => hermesTranscript({ ...row(), messages: [{ role: 'user', content: 123 }] }), /content/)
})

test('Archived/rewound rows never become active transcript; tool args/results and reasoning are omitted', () => {
  const source = { ...row(), messages: [
    { role: 'system', content: 'SYSTEM_SECRET' },
    { role: 'user', content: 'OLD_SECRET', active: 0 },
    { role: 'assistant', content: 'COMPACTED_SECRET', compacted: true },
     { role: 'assistant', content: 'MODEL_SUMMARY_SECRET', _compressed_summary: true },
    { role: 'user', content: '<system-reminder>INJECTED_SECRET' },
    { role: 'user', content: '当前问题', active: true },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'THINK_SECRET' }, { type: 'text', text: '可见回复' }], tool_calls: JSON.stringify([{ function: { name: 'terminal', arguments: 'ARGS_SECRET' } }]) },
    { role: 'tool', content: 'TOOL_SECRET' },
  ] }
  const turns = hermesTranscript(source)
  assert.equal(turns.length, 2)
  assert.equal(turns[1].content, '可见回复\n\n[ran tool: terminal]')
  assert.doesNotMatch(JSON.stringify(turns), /SECRET/)
})

test('Rejects oversized Hermes metadata before creating a DSH session', async () => {
  assert.throws(() => parseHermesExport(JSON.stringify({ ...row(), id: 'x'.repeat(257) })), /session id 超过 256/)
  assert.throws(() => hermesTranscript({ ...row(), model: 'm'.repeat(257) }), /model 超过 256/)
  const env = environment()
  const file = path.resolve(cwd, 'oversized-metadata.jsonl')
  env.files.set(file, { text: JSON.stringify({ ...row(), id: 'x'.repeat(257) }), version: 'input' })
  await assert.rejects(env.service.run({ action: 'import-file', path: file }, env.exec), /session id 超过 256/)
  assert.equal(env.storage.size, 0)
})

test('Codex rollout enforces a byte limit while appending records', () => {
  assert.throws(() => codexRollout(snapshot(), 64), error => error.code === 'ROLLOUT_TOO_LARGE')
  const full = codexRollout(snapshot()).text
  const bytes = Buffer.byteLength(full, 'utf8')
  assert.equal(codexRollout(snapshot(), bytes).text, full)
  assert.throws(() => codexRollout(snapshot(), bytes - 1), error => error.code === 'ROLLOUT_TOO_LARGE')
})

test('Transcript normalization merges same roles, retains attachment placeholders and handles leading assistant', () => {
  const turns = hermesTranscript({ ...row(), messages: [
    { role: 'assistant', content: '开头回复' },
    { role: 'assistant', content: [{ type: 'image_url', image_url: { url: 'https://example.invalid/secret' } }] },
    { role: 'user', content: '继续' },
  ] })
  assert.equal(turns.length, 3)
  assert.match(turns[0].content, /imported conversation/)
  assert.match(turns[1].content, /binary not transferred/)
  assert.doesNotMatch(JSON.stringify(turns), /https:/)
})

test('Transcript conversion preserves significant whitespace and identity/prefix checks distinguish it', () => {
  const content = '    return "中文"\n\n'
  const source = { ...row(), messages: [{ role: 'user', content }] }
  const turns = hermesTranscript(source)
  assert.equal(turns[0].content, content)
  const changed = hermesTranscript({ ...source, messages: [{ role: 'user', content: content.trim() }] })
  assert.notEqual(importIdentity(source, turns, cwd), importIdentity(source, changed, cwd))
  assert.equal(matchesTranscriptPrefix(changed, turns), false)
  const input = snapshot()
  input.events = [messageEvent('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: content }] }, 0)]
  const lines = codexRollout(input).text.trim().split('\n').map(JSON.parse)
  assert.equal(lines[1].payload.content[0].text, content)
  assert.throws(() => hermesTranscript({ ...source, messages: [{ role: 'user', content: ' \n\t ' }] }), /没有可迁移/)
})

test('Import identity is stable and distinguishes changed history and destination workspace', () => {
  const source = row(), turns = hermesTranscript(source)
  const id = importIdentity(source, turns, cwd)
  assert.equal(importIdentity(source, turns, cwd), id)
  assert.notEqual(importIdentity(source, turns, cwd + '-other'), id)
  assert.notEqual(importIdentity(source, [...turns, { role: 'user', content: 'new' }], cwd), id)
  assert.match(id, /20261127_120000_abcd12/)
})

test('Generated DSH logs close every turn/step, retain source IDs and use no plugin event vocabulary', () => {
  const source = row(), turns = hermesTranscript(source)
  turns.push({ role: 'user', content: '尚无回复' })
  const events = dshEvents(source, turns, 1795777200000)
  assert.deepEqual(events.map(event => event.seq), events.map((_, i) => i))
  assert.equal(events.filter(event => event.type === 'turn/start').length, 2)
  assert.equal(events.filter(event => event.type === 'turn/end').length, 2)
  assert.equal(events.at(-1).data.reason.kind, 'interrupted')
  assert.equal(events.find(event => event.type === 'user/message').data.id, `hermes:${source.id}:0`)
  assert.ok(events.every(event => !event.type.startsWith('plugin:')))
  assert.ok(events.filter(event => event.type.endsWith('/message')).every(event => event.surfaceOp === 'append'))
})

test('Timestamp conversion and command parsing preserve Windows paths with spaces', () => {
  assert.equal(epochMillis(1795777200), 1795777200000)
  assert.equal(epochMillis(1795777200000), 1795777200000)
  assert.equal(epochMillis('not-a-date'), undefined)
  assert.deepEqual(parseCommand(''), { action: 'help' })
  assert.deepEqual(parseCommand('import-file "E:\\my exports\\history.jsonl"'), { action: 'import-file', path: 'E:\\my exports\\history.jsonl' })
  assert.throws(() => parseCommand('from-hermes'), /用法/)
  assert.throws(() => parseCommand('list unexpected'), /不接受/)
})

function environment() {
  const files = new Map(), storage = new Map(), live = new Set(), spawns = [], registrations = {}
  const agent = { session: { id: 'dsh-source', header: { cwd, agentPreset: 'test-preset' } } }
  let version = 0
  const ctx = {
    get: key => key === 'sandboxPolicy' ? { resolve: () => ({ mode: 'workspace-write', workspaceRoot: cwd }) } : undefined,
    workingDirectory: { get: () => cwd },
    fs: {
      resolve: async file => ({ displayPath: path.resolve(cwd, file), targetKey: path.resolve(cwd, file) }),
      processPath: target => target.displayPath,
      contains: (parent, child) => child.displayPath === parent.displayPath || child.displayPath.startsWith(parent.displayPath + path.sep),
      writeText: async (target, text, expected) => {
        const old = files.get(target.displayPath)
        if (expected?.kind === 'createIfAbsent' && old) throw new Error('already exists')
        if (expected?.kind === 'replaceIfVersion' && old?.version !== expected.version) throw new Error('stale')
        const value = { text, version: String(++version) }
        files.set(target.displayPath, value)
        return value
      },
      readBytes: async (target, _signal, cap) => {
        const value = files.get(target.displayPath)
        if (!value) throw new Error('missing file')
        const bytes = Buffer.from(value.text)
        if (bytes.length > cap) throw new Error('too large')
        return bytes
      },
      stat: async target => files.get(target.displayPath),
      deleteFile: async (target, expected) => {
        if (files.get(target.displayPath)?.version !== expected.version) throw new Error('stale cleanup')
        files.delete(target.displayPath)
      },
    },
    sessions: {
      get: id => live.has(id) ? { id } : undefined,
      prepare: (id, options) => {
        if (live.has(id)) throw new Error('duplicate live session')
        return { header: { version: 4, id, isSeeded: false, ...options.meta }, snapshotEvents: () => [...options.seed, { seq: options.seed.length, time: Date.now(), type: 'session/end-seed', data: {} }] }
      },
    },
    sessionPersistence: {
      stat: async id => storage.has(id) ? { header: storage.get(id).header } : undefined,
      create: async header => {
        if (storage.has(header.id)) {
          const error = new Error('already exists')
          error.name = 'SessionAlreadyExistsError'
          throw error
        }
        const stored = { header, events: [] }; storage.set(header.id, stored)
        return {
          append: async events => {
            if (ctx.failAppend) { stored.events.push(...events.slice(0, 3)); ctx.failAppend = false; throw new Error('simulated append failure') }
            stored.events.push(...events)
          },
          flush: async () => {}, close: async () => {},
        }
      },
      open: async (id, access) => {
        if (!storage.has(id)) throw new Error('not found')
        const stored = storage.get(id)
        return { read: async () => ({ events: [...stored.events], eventState: 'detached' }), append: async events => { stored.events.push(...events) }, flush: async () => {}, close: async () => {} }
      },
    },
    sessionQuery: {
      readSession: async id => id === agent.session.id ? snapshot() : storage.has(id) ? { session: storage.get(id).header, events: storage.get(id).events } : { ...snapshot(), session: { ...snapshot().session, id, cwd: cwd + '-forbidden' } },
      listSessions: async () => [{ header: { id: 'foreign-id', cwd: cwd + '-forbidden' } }],
    },
    subprocess: {
      resolveExecutable: async () => '/hermes',
      spawn: spec => {
        spawns.push(spec)
        const args = spec.argv.slice(1)
        if (args[1] === 'export') files.set(args[2], { text: JSON.stringify(row()) + '\n', version: String(++version) })
        const output = ctx.cliOutput ?? (args[1] === 'import' ? '✓ Imported session\nhermes --resume 20261127_130000_123abc' : 'Hermes CLI output')
        return { done: Promise.resolve({ exitCode: ctx.cliExit ?? 0, signal: null }), collected: { stdout: { readFrom: () => ({ text: output, lossy: false }) }, stderr: { readFrom: () => ({ text: ctx.cliError ?? '', lossy: false }) } }, terminate: () => {}, waitForExit: async () => true }
      },
    },
    tools: { register: definition => { registrations.tool = definition; return () => {} } },
    commands: { register: definition => { registrations.command = definition; return () => {} } },
    effect: fn => { const generator = fn(); while (!generator.next().done) {} },
  }
  const exec = { agent, signal: new AbortController().signal, direct: true }
  return { ctx, exec, files, storage, spawns, registrations, service: new HermesTransfer(ctx) }
}

test('Hermes import creates a cold persistent DSH session and reuses its original prefix after continuation', async () => {
  const env = environment()
  env.files.set(path.resolve(cwd, 'history.jsonl'), { text: JSON.stringify(row()), version: 'input' })
  const args = { action: 'import-file', path: 'history.jsonl' }
  const first = await env.service.run(args, env.exec)
  const stored = [...env.storage.values()][0]
  assert.match(first.text, /\[Hermes\] 中文迁移/)
  assert.match(first.text, /目标工作区/)
  assert.match(first.text, /刷新当前页面/)
  const sourceId = first.sessions[0].session_id
  const seq = stored.events.length
  stored.events.push(
    { type: 'turn/start', seq, time: Date.now(), data: { turn: 2 } },
    { type: 'user/message', seq: seq + 1, time: Date.now(), surfaceOp: 'append', data: { id: 'later-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '续聊问题' }] } },
    { type: 'assistant/message', seq: seq + 2, time: Date.now(), surfaceOp: 'append', data: { turn: 2, step: 1, message: { id: 'later-assistant', role: 'assistant', source: { kind: 'model', provider: 'test', model: 'test' }, content: [{ type: 'text', text: '续聊回复' }] }, stream: [] } },
  )
  const second = await env.service.run(args, env.exec)
  assert.equal(env.storage.size, 1)
  assert.equal(first.sessions[0].session_id, second.sessions[0].session_id)
  assert.equal(second.sessions[0].status, 'reused')
  assert.equal(sourceId, second.sessions[0].session_id)
  assert.equal(stored.header.cwd, cwd)
  assert.equal(stored.header.agentPreset, 'test-preset')
  assert.equal(stored.header.version, 4)
  assert.equal(env.ctx.sessions.get(sourceId), undefined)
})

test('Mismatched persisted import prefix is rejected without changing existing events', async () => {
  const env = environment()
  env.files.set(path.resolve(cwd, 'history.jsonl'), { text: JSON.stringify(row()), version: 'input' })
  const input = { action: 'import-file', path: 'history.jsonl' }
  const first = await env.service.run(input, env.exec)
  const id = first.sessions[0].session_id
  const stored = env.storage.get(id)
  const userEvent = stored.events.find(event => event.type === 'user/message')
  userEvent.data.content[0].text = 'conflicting history'
  const before = structuredClone(stored.events)
  await assert.rejects(env.service.run(input, env.exec), /前缀不匹配|前缀与源导出不匹配/)
  assert.deepEqual(stored.events, before)
})

test('Concurrent command paths serialize, file duplicates deduplicate, and partial writes repair by prefix', async () => {
  const env = environment()
  const duplicateFile = path.resolve(cwd, 'duplicates.jsonl')
  env.files.set(duplicateFile, { text: JSON.stringify([row(), row()]), version: 'input' })
  env.ctx.failAppend = true
  const [first, second] = await Promise.all([
    env.service.run({ action: 'import-file', path: duplicateFile }, env.exec),
    env.service.run({ action: 'import-file', path: duplicateFile }, env.exec),
  ])
  assert.equal(env.storage.size, 1)
  assert.equal(first.counts.repaired + second.counts.repaired, 1)
  assert.equal(first.counts.fileDuplicates + second.counts.fileDuplicates, 2)
  assert.equal(first.counts.imported + second.counts.imported + first.counts.repaired + second.counts.repaired, 1)
})

test('Batch import cancellation reports completed target IDs and preserves finished copies', async () => {
  const env = environment()
  const controller = new AbortController()
  env.exec.signal = controller.signal
  const second = { ...row(), id: 'second-hermes-session', title: '第二条会话' }
  const file = path.resolve(cwd, 'cancelled-batch.jsonl')
  env.files.set(file, { text: JSON.stringify([row(), second]), version: 'input' })
  const create = env.service.createOrReuse.bind(env.service)
  env.service.createOrReuse = async (...args) => {
    const result = await create(...args)
    controller.abort()
    return result
  }
  await assert.rejects(env.service.run({ action: 'import-file', path: file }, env.exec), error => {
    assert.match(error.message, /导入已取消/)
    assert.match(error.message, /hermes-20261127_120000_abcd12-/)
    return true
  })
  assert.equal(env.storage.size, 1)
})

test('Batch validation rejects bad exports before creating any sessions', async () => {
  const env = environment()
  env.files.set(path.resolve(cwd, 'bad.jsonl'), { text: JSON.stringify([row(), { ...row(), id: 'bad', messages: [{ role: 'nonsense', content: 'fail' }] }]), version: 'input' })
  await assert.rejects(env.service.run({ action: 'import-file', path: 'bad.jsonl' }, env.exec), /role 无效/)
  assert.equal(env.storage.size, 0)
})

test('DSH to Hermes passes separated argv, verifies resume receipt and removes only its temporary file', async () => {
  const env = environment()
  env.files.set(path.resolve(cwd, 'user-owned.txt'), { text: 'keep', version: 'owned' })
  const result = await env.service.run({ action: 'to-hermes' }, env.exec)
  assert.equal(result.session_id, '20261127_130000_123abc')
  assert.deepEqual(env.spawns[0].argv.slice(1, 5), ['sessions', 'import', '--from', 'codex'])
  assert.equal(env.files.size, 1)
  assert.equal([...env.files.values()][0].text, 'keep')
  assert.equal(env.storage.size, 0)
})

test('Hermes errors including exit-zero error prints do not report false success, and clean temporary exports', async () => {
  const env = environment()
  env.ctx.cliOutput = 'Error: source not supported'
  await assert.rejects(env.service.run({ action: 'to-hermes' }, env.exec), /没有返回导入成功凭据/)
  assert.equal(env.files.size, 0)
  env.ctx.cliExit = 1; env.ctx.cliError = 'install.lock not writable'
  await assert.rejects(env.service.run({ action: 'to-hermes' }, env.exec), /install.lock not writable/)
  assert.equal(env.files.size, 0)
})

test('Hermes export extraction imports one session and cleans its scratch file', async () => {
  const env = environment()
  const result = await env.service.run({ action: 'from-hermes', session_id: '20261127' }, env.exec)
  assert.equal(result.sessions[0].source_session_id, row().id)
  assert.equal(env.files.size, 0)
  assert.equal(env.storage.size, 1)
  await assert.rejects(env.service.run({ action: 'from-hermes', session_id: '--bad-flag' }, env.exec), /有效 Hermes/)
})

test('Export-file refuses to overwrite existing data and cross-workspace exports', async () => {
  const env = environment()
  await env.service.run({ action: 'export-file', path: 'export.jsonl' }, env.exec)
  const before = env.files.get(path.resolve(cwd, 'export.jsonl')).text
  await assert.rejects(env.service.run({ action: 'export-file', path: 'export.jsonl' }, env.exec), /already exists/)
  assert.equal(env.files.get(path.resolve(cwd, 'export.jsonl')).text, before)
  env.exec.direct = false
  await assert.rejects(env.service.run({ action: 'export-file', path: 'foreign.jsonl', session_id: 'foreign-id' }, env.exec), /Agent 只能导出当前会话或原始工作目录相同/)
  assert.equal(env.files.size, 1)
})

test('Agent write requires approval and denied operations do not spawn Hermes', async () => {
  const env = environment()
  env.exec.direct = false
  await assert.rejects(env.service.run({ action: 'to-hermes' }, env.exec), /approval/)
  assert.equal(env.spawns.length, 0)
  const oldGet = env.ctx.get
  env.ctx.get = key => key === 'approval' ? { request: async () => 'rejected' } : oldGet(key)
  await assert.rejects(env.service.run({ action: 'to-hermes' }, env.exec), /rejected/)
  assert.equal(env.spawns.length, 0)
})

test('Agent export-file requires approval and rejects workspace-external targets', async () => {
  const env = environment()
  env.exec.direct = false
  const oldGet = env.ctx.get
  env.ctx.get = key => key === 'approval' ? { request: async () => 'allowed-once' } : oldGet(key)
  const result = await env.service.run({ action: 'export-file', path: 'agent-export.jsonl' }, env.exec)
  assert.match(result.text, /已导出/)
  assert.ok(env.files.has(path.resolve(cwd, 'agent-export.jsonl')))
  const outside = path.join('..', 'outside-export.jsonl')
  await assert.rejects(env.service.run({ action: 'export-file', path: outside }, env.exec), /工作区/)
  assert.equal(env.files.has(path.resolve(cwd, outside)), false)
})

test('Denied or failed Agent approvals for reading/importing have no side effects', async () => {
  for (const args of [{ action: 'list' }, { action: 'from-hermes', session_id: row().id }, { action: 'import-file', path: 'source.jsonl' }]) {
    for (const outcome of ['rejected', 'cancelled', 'throws']) {
      const env = environment()
      env.exec.direct = false
      env.exec.callId = 'approval-verification'
      const oldGet = env.ctx.get
      let request
      env.ctx.get = key => key === 'approval' ? { request: async value => {
        request = value
        if (outcome === 'throws') throw new Error('approval unavailable')
        return outcome
      } } : oldGet(key)
      await assert.rejects(env.service.run(args, env.exec), /rejected|cancelled|approval unavailable/)
      assert.equal(request.toolName, 'hermes_sessions')
      assert.equal(request.callId, env.exec.callId)
      assert.equal(request.agent, env.exec.agent)
      assert.equal(request.signal, env.exec.signal)
      assert.equal(env.spawns.length, 0)
      assert.equal(env.files.size, 0)
      assert.equal(env.storage.size, 0)
    }
  }
})

test('Temporary-file cleanup failures retain successful receipts and original operation errors', async () => {
  const env = environment()
  env.ctx.fs.deleteFile = async () => { throw new Error('cleanup refused') }
  const result = await env.service.run({ action: 'to-hermes' }, env.exec)
  assert.equal(result.session_id, '20261127_130000_123abc')
  assert.match(result.warnings[0], /临时文件未清理.*cleanup refused/)
  env.ctx.cliExit = 1
  env.ctx.cliError = 'import refused'
  await assert.rejects(env.service.run({ action: 'to-hermes' }, env.exec), error => {
    assert.match(error.message, /import refused/)
    assert.match(error.message, /临时文件未清理.*cleanup refused/)
    return true
  })
})

test('A live imported session with whitespace-only content drift is refused unchanged', async () => {
  const env = environment()
  const first = await env.service.importRows([row()], env.exec, cwd)
  const id = first.sessions[0].session_id
  const stored = env.storage.get(id)
  stored.events.find(event => event.type === 'user/message').data.content[0].text += '\n'
  const before = structuredClone(stored.events)
  env.ctx.sessions.get = sourceId => sourceId === id ? { id } : undefined
  await assert.rejects(env.service.importRows([row()], env.exec, cwd), /前缀不匹配/)
  assert.deepEqual(stored.events, before)
})

test('Native slash command and Agent tool call the same operation and render native responses', async () => {
  const env = environment(); apply(env.ctx)
  assert.equal(env.registrations.command.name, 'hermes')
  assert.equal(env.registrations.tool.name, 'hermes_sessions')
  const command = await env.registrations.command.handler({ ...env.exec, rawInput: 'help' })
  const tool = await env.registrations.tool.execute({ action: 'help' }, env.exec)
  assert.equal(command.kind, 'success')
  assert.equal(command.text, tool.text)
  const bad = await env.registrations.command.handler({ ...env.exec, rawInput: 'invalid' })
  assert.equal(bad.kind, 'error')
  assert.match(bad.text, /用法/)
  const controller = new AbortController(); controller.abort()
  const cancelled = await env.registrations.command.handler({ ...env.exec, signal: controller.signal, rawInput: 'to-hermes' })
  assert.equal(cancelled.kind, 'error')
  assert.match(cancelled.text, /先执行 \/hermes list/)
})
