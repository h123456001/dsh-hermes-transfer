const assert = require('node:assert/strict')
const path = require('node:path')
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')

;(async () => {
  if (!process.env.DSH_INSTALL_DIR || !process.versions.electron) throw new Error('Run with DSH_NODE_EXECUTABLE and ELECTRON_RUN_AS_NODE=1 from the installed DSH environment.')
  const installed = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
  const { Session, SessionId, SessionLogOffset, SESSION_FORMAT_VERSION } = installed('@deepseek-ai/dsh-session')
  const { validateStoredEvents } = installed('@deepseek-ai/dsh-session-persistence')
  const { hermesTranscript, dshEvents } = await import(pathToFileURL(path.resolve(__dirname, '../transfer.js')).href)
  const fixtures = [
    [{ role: 'user', content: '中文真实校验' }, { role: 'assistant', content: '```js\nconst x = 1\n```' }],
    [{ role: 'assistant', content: '只有助手历史' }],
    [{ role: 'user', content: '只有待处理问题' }],
    [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }, { role: 'assistant', content: 'd' }],
  ]
  for (const [index, messages] of fixtures.entries()) {
    const source = { id: `validation-${index}`, model: 'test', messages }
    const turns = hermesTranscript(source)
    const id = SessionId(`hermes-validation-${index}`)
    const header = { version: SESSION_FORMAT_VERSION, id, createdAt: 1795777200000, cwd: process.cwd(), isSeeded: false }
    const events = dshEvents(source, turns, header.createdAt)
    const prepared = Session.create(id, events, header)
    const stored = validateStoredEvents(header, structuredClone(prepared.snapshotEvents()))
    const restored = Session.fromRestore(id, stored, header, SessionLogOffset(0), 'detached')
    const derived = restored.deriveMessages()
    assert.deepEqual(derived.map(message => ({ role: message.role, content: message.content[0].text })), turns.map(({ role, content }) => ({ role, content })))
    assert.equal(restored.snapshotEvents().at(-1).type, 'session/end-seed')
  }
  console.log(JSON.stringify({ electron: process.versions.electron, dsh: installed('@deepseek-ai/dsh/package.json').version, sessionFormat: SESSION_FORMAT_VERSION, fixtures: fixtures.length, validated: true }, null, 2))
})().catch(error => { console.error(error); process.exitCode = 1 })
