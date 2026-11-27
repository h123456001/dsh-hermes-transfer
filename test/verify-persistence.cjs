const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')

;(async () => {
  if (!process.env.DSH_INSTALL_DIR || !process.versions.electron) throw new Error('Run with the installed DSH Electron runtime and ELECTRON_RUN_AS_NODE=1.')
  const installed = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
  const { Context } = installed('@deepseek-ai/cordis')
  const Sessions = installed('@deepseek-ai/dsh-session')
  const Jsonl = installed('@deepseek-ai/dsh-session-persistence-jsonl')
  const { Session, SessionId, SessionLogOffset } = Sessions
  const { HermesTransfer } = await import(pathToFileURL(path.resolve(__dirname, '../index.js')).href)
  const { parseHermesExport, hermesTranscript, importIdentity, epochMillis, dshEvents, dshRawTranscript, codexRollout } = await import(pathToFileURL(path.resolve(__dirname, '../transfer.js')).href)
  const cwd = path.resolve(__dirname, '../../..')
  const verification = path.join(cwd, '.verification')
  await fs.mkdir(verification, { recursive: true })
  const compression = process.env.DSH_VERIFY_COMPRESSION ?? 'zstd'
  if (!['none', 'zstd'].includes(compression)) throw new Error('DSH_VERIFY_COMPRESSION must be none or zstd')
  const root = await fs.mkdtemp(path.join(verification, 'dsh-persistence-'))
  let ctx
  const start = async () => {
    ctx = new Context()
    await ctx.plugin(Sessions.default).await()
    await ctx.plugin(Jsonl, { root, compression, listConcurrency: 3 }).await()
  }
  const exec = { agent: { session: { header: { cwd } } }, signal: new AbortController().signal, direct: true }
  const sample = { id: 'persistence-roundtrip', title: '中文往返 🧪', started_at: 1795777200, messages: [
    { role: 'user', content: '    return "保留缩进"\n', timestamp: 1795777201 },
    { role: 'assistant', content: '可见回复', tool_calls: [{ function: { name: 'test_tool', arguments: 'ARGS_PRIVATE' } }], reasoning: 'PRIVATE_REASONING', timestamp: 1795777202 },
    { role: 'tool', content: 'TOOL_PRIVATE' },
    { role: 'user', content: 'ARCHIVED_PRIVATE', active: 0 },
  ] }
  const read = async id => {
    const stat = await ctx.sessionPersistence.stat(id)
    const handle = await ctx.sessionPersistence.open(id, 'read')
    try {
      const stored = await handle.read()
      return { session: stat.header, events: stored.events, eventState: stored.eventState }
    } finally { await handle.close() }
  }
  const prepare = row => {
    const turns = hermesTranscript(row)
    const createdAt = epochMillis(row.started_at) ?? turns.find(t => t.time !== undefined)?.time ?? Date.now()
    const id = importIdentity(row, turns, cwd)
    return ctx.sessions.prepare(id, { seed: dshEvents(row, turns, createdAt), meta: { cwd, createdAt } })
  }
  try {
    await start()
    let transfer = new HermesTransfer(ctx)
    const first = await transfer.importRows([sample], exec, cwd)
    const id = first.sessions[0].session_id
    assert.equal(first.counts.imported, 1)
    assert.equal(ctx.sessions.get(id), undefined)
    const initial = await read(id)
    assert.deepEqual(dshRawTranscript(initial).map(({ role, content }) => ({ role, content })), hermesTranscript(sample).map(({ role, content }) => ({ role, content })))
    assert.doesNotMatch(JSON.stringify(initial.events), /ARGS_PRIVATE|PRIVATE_REASONING|TOOL_PRIVATE|ARCHIVED_PRIVATE/)
    assert.equal((await transfer.importRows([sample], exec, cwd)).counts.reused, 1)

    await ctx.fiber.dispose()
    await start()
    transfer = new HermesTransfer(ctx)
    const reopened = await read(id)
    assert.deepEqual(reopened.events, initial.events)
    assert.equal((await ctx.sessionPersistence.list()).length, 1)
    const restored = Session.fromRestore(SessionId(id), reopened.events, reopened.session, SessionLogOffset(0), reopened.eventState)
    const oldLength = restored.snapshotEvents().length
    restored.append([
      ['turn/start', { turn: 2 }],
      ['step/start', { turn: 2, step: 1 }],
      ['user/message', { id: 'continued-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续验证' }] }, { surfaceOp: 'append' }],
      ['assistant/message', { turn: 2, step: 1, message: { id: 'continued-assistant', role: 'assistant', source: { kind: 'model', provider: 'verification', model: 'no-llm' }, content: [{ type: 'text', text: '本地构造的回复，无模型调用' }] }, stream: [] }, { surfaceOp: 'append' }],
      ['step/end', { turn: 2, step: 1 }],
      ['turn/end', { turn: 2, reason: { kind: 'completed' } }],
    ])
    const continuation = await ctx.sessionPersistence.open(id, 'write')
    try { await continuation.append(restored.snapshotEvents().slice(oldLength)); await continuation.flush() } finally { await continuation.close() }
    assert.equal((await transfer.importRows([sample], exec, cwd)).counts.reused, 1)
    const continued = await read(id)
    assert.equal(dshRawTranscript(continued).length, 4)
    assert.equal(dshRawTranscript(continued).at(-1).content, '本地构造的回复，无模型调用')

    const partialRow = { ...sample, id: 'persistence-partial' }
    const partial = prepare(partialRow)
    const partialHandle = await ctx.sessionPersistence.create(partial.header)
    try { await partialHandle.append(partial.snapshotEvents().slice(0, 3)); await partialHandle.flush() } finally { await partialHandle.close() }
    const repaired = await transfer.importRows([partialRow], exec, cwd)
    assert.equal(repaired.counts.repaired, 1)
    assert.deepEqual((await read(partial.header.id)).events.map(({ time, ...event }) => event), partial.snapshotEvents().map(({ time, ...event }) => event))

    const conflictRow = { ...sample, id: 'persistence-conflict' }
    const conflict = prepare(conflictRow)
    const conflictingEvents = structuredClone(conflict.snapshotEvents())
    conflictingEvents.find(event => event.type === 'user/message').data.content[0].text = '已有冲突文本，不能覆盖'
    const conflictHandle = await ctx.sessionPersistence.create(conflict.header)
    try { await conflictHandle.append(conflictingEvents); await conflictHandle.flush() } finally { await conflictHandle.close() }
    await assert.rejects(transfer.importRows([conflictRow], exec, cwd), /前缀与源导出不匹配/)
    assert.deepEqual((await read(conflict.header.id)).events, conflictingEvents)
    const owned = await ctx.sessionPersistence.open(id, 'write')
    try { await assert.rejects(transfer.importRows([sample], exec, cwd), /owned|owner/i) } finally { await owned.close() }

    let realExport
    if (process.argv[2]) {
      const rows = parseHermesExport(await fs.readFile(path.resolve(process.argv[2]), 'utf8'))
      assert.equal(rows.length, 1)
      const imported = await transfer.importRows(rows, exec, cwd)
      assert.equal(imported.counts.imported, 1)
      const importedSnapshot = await read(imported.sessions[0].session_id)
      const rollout = codexRollout(importedSnapshot)
      assert.deepEqual(rollout.turns.map(({ role, content }) => ({ role, content })), hermesTranscript(rows[0]).map(({ role, content }) => ({ role, content })))
      assert.equal(rows[0].api_call_count, 0)
      if (process.argv[3]) await fs.writeFile(path.resolve(process.argv[3]), rollout.text, { encoding: 'utf8', flag: 'wx' })
      realExport = { hermesId: rows[0].id, turns: rollout.turns.length, apiCalls: rows[0].api_call_count }
    }
    console.log(JSON.stringify({ dsh: installed('@deepseek-ai/dsh/package.json').version, electron: process.versions.electron, backend: 'native JSONL', compression, coldImport: true, restartReadback: true, duplicateReuse: true, continuationPersistenceWithoutModel: true, prefixRepair: true, conflictUnchanged: true, exclusiveWriter: true, realHermesExport: realExport, validated: true }, null, 2))
  } finally {
    await ctx?.fiber.dispose()
    if (path.dirname(root) !== verification || !path.basename(root).startsWith('dsh-persistence-')) throw new Error('Refusing unexpected cleanup path')
    await fs.rm(root, { recursive: true })
  }
})().catch(error => { console.error(error); process.exitCode = 1 })
