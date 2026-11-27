import { createHash } from 'node:crypto'

export const TRANSFER_NOTE = '仅复制 user/assistant 文本；工具调用保留名称标记。系统提示、注入上下文、思维链、工具结果和附件二进制不迁移。'
const WRAPPER = /^<(?:user_instructions|environment_context|recommended_plugins|skills_instructions|permissions[_-]instructions|turn_context|command-name|command-message|local-command-stdout|system-reminder)\b/i
const MAX_SESSION_ID_CHARS = 256
const MAX_MODEL_CHARS = 256
const MAX_TITLE_CHARS = 4096
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const hash = value => createHash('sha256').update(value).digest('hex')

function validateMetadataBounds(session) {
  if (session.id.length > MAX_SESSION_ID_CHARS) throw new Error(`Hermes session id 超过 ${MAX_SESSION_ID_CHARS} 个字符。`)
  if (typeof session.model === 'string' && session.model.length > MAX_MODEL_CHARS) throw new Error(`Hermes session model 超过 ${MAX_MODEL_CHARS} 个字符。`)
  if (typeof session.title === 'string' && session.title.length > MAX_TITLE_CHARS) throw new Error(`Hermes session title 超过 ${MAX_TITLE_CHARS} 个字符。`)
}

function jsonStringByteLength(value) {
  let bytes = 2 // quotes
  for (const character of value) {
    const codePoint = character.codePointAt(0)
    if (character === '"' || character === '\\' || codePoint === 0x08 || codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0c || codePoint === 0x0d) bytes += 2
    else if (codePoint < 0x20 || (codePoint >= 0xd800 && codePoint <= 0xdfff)) bytes += 6
    else bytes += Buffer.byteLength(character, 'utf8')
  }
  return bytes
}

function serializedLineByteLength(value, text) {
  if (text === undefined) return Buffer.byteLength(JSON.stringify(value), 'utf8')
  const template = JSON.stringify({ ...value, payload: { ...value.payload, content: [{ ...value.payload.content[0], text: '' }] } })
  return Buffer.byteLength(template, 'utf8') - 2 + jsonStringByteLength(text)
}

export function textContent(content) {
  if (typeof content === 'string') return content
  if (content === null || content === undefined) return ''
  if (!Array.isArray(content)) throw new Error('消息 content 必须是字符串或内容块数组。')
  return content.map(block => {
    if (typeof block === 'string') return block
    if (!record(block)) throw new Error('消息含无效内容块。')
    if (['text', 'input_text', 'output_text'].includes(block.type)) {
      if (typeof block.text !== 'string') throw new Error('文本内容块缺少 text。')
      return block.text
    }
    if (['image', 'image_url', 'input_image'].includes(block.type)) return '[image — binary not transferred]'
    if (['file', 'input_file'].includes(block.type)) return '[file — binary not transferred]'
    return ''
  }).filter(Boolean).join('\n\n')
}

export function mergeTurns(turns) {
  const merged = []
  for (const item of turns) {
    const content = item.content
    if (!content.trim()) continue
    if (merged.at(-1)?.role === item.role) {
      merged.at(-1).content += '\n\n' + content
    } else {
      merged.push({ role: item.role, content, ...(item.time === undefined ? {} : { time: item.time }) })
    }
  }
  if (merged[0]?.role === 'assistant') {
    merged.unshift({ role: 'user', content: '(imported conversation begins with an assistant reply)' })
  }
  return merged
}

export function dshRawTranscript(snapshot) {
  const turns = []
  // Append-origin events are the human transcript. Compaction replacements are model-only.
  for (const event of snapshot.events) {
    if (event.surfaceOp !== 'append') continue
    const message = event.type === 'user/message' ? event.data : event.data?.message
    if (event.type === 'user/message') {
      if (message?.source?.kind !== 'user') continue
      const content = textContent(message.content)
      if (WRAPPER.test(content.trimStart())) continue
      if (content.trim()) turns.push({ role: 'user', content, time: event.time })
    } else if (event.type === 'assistant/message') {
      const parts = (message?.content ?? []).map(block => block.type === 'tool-call'
        ? `[ran tool: ${block.name}]`
        : textContent([block]))
      const content = parts.filter(Boolean).join('\n\n')
      if (content.trim()) turns.push({ role: 'assistant', content, time: event.time })
    }
  }
  return turns
}

export function dshTranscript(snapshot) {
  const merged = mergeTurns(dshRawTranscript(snapshot))
  if (!merged.length) throw new Error('该 DSH 会话没有可迁移的用户/助手消息。')
  return merged
}

export function matchesTranscriptPrefix(actual, expected) {
  return actual.length >= expected.length && expected.every((turn, index) =>
    actual[index]?.role === turn.role && actual[index]?.content === turn.content)
}

export function matchesEventPrefix(actual, expected) {
  const shared = Math.min(actual.length, expected.length)
  return actual.slice(0, shared).every((event, index) => {
    const wanted = expected[index]
    return wanted?.seq === event.seq
      && wanted?.type === event.type
      && wanted?.surfaceOp === event.surfaceOp
      && JSON.stringify(wanted?.data) === JSON.stringify(event.data)
  })
}

export function codexRollout(snapshot, maxBytes = Number.POSITIVE_INFINITY) {
  if (!(maxBytes >= 0) || Number.isNaN(maxBytes)) throw new Error('maxBytes 必须是非负数。')
  const turns = dshTranscript(snapshot)
  const header = snapshot.session
  const timestamp = new Date(header.createdAt).toISOString()
  const lines = []
  let bytes = 1 // trailing newline
  const append = (value, text) => {
    const lineBytes = serializedLineByteLength(value, text)
    const next = bytes + lineBytes + (lines.length ? 1 : 0)
    if (next > maxBytes) {
      const error = new Error('rollout exceeds byte limit')
      error.code = 'ROLLOUT_TOO_LARGE'
      throw error
    }
    lines.push(JSON.stringify(text === undefined ? value : { ...value, payload: { ...value.payload, content: [{ ...value.payload.content[0], text }] } }))
    bytes = next
  }
  append({
    timestamp, type: 'session_meta',
    payload: { id: header.id, timestamp, originator: 'dsh-hermes-transfer', ...(header.cwd ? { cwd: header.cwd } : {}) },
  })
  for (const item of turns) {
    append({
      timestamp: new Date(item.time ?? header.createdAt).toISOString(),
      type: 'response_item',
      payload: {
        type: 'message', role: item.role,
        content: [{ type: item.role === 'user' ? 'input_text' : 'output_text', text: '' }],
      },
    }, item.content)
  }
  return { text: lines.join('\n') + '\n', turns }
}

export function parseHermesExport(text) {
  const source = text.replace(/^\uFEFF/, '').trim()
  if (!source) throw new Error('Hermes 导出文件为空。')
  let parsed
  try { parsed = JSON.parse(source) } catch {
    parsed = source.split(/\r?\n/).flatMap((line, i) => {
      if (!line.trim()) return []
      try { return [JSON.parse(line)] } catch { throw new Error(`Hermes JSONL 第 ${i + 1} 行不是有效 JSON。`) }
    })
  }
  const rows = Array.isArray(parsed) ? parsed : record(parsed) && Array.isArray(parsed.sessions) ? parsed.sessions : [parsed]
  return rows.map((row, index) => {
    if (!record(row) || typeof row.id !== 'string' || !row.id.trim() || !Array.isArray(row.messages)) {
      throw new Error(`第 ${index + 1} 个对象缺少 Hermes session id 或 messages 数组；请使用 hermes sessions export 的 JSONL 导出。`)
    }
    validateMetadataBounds(row)
    return row
  })
}

export function hermesTranscript(session) {
  validateMetadataBounds(session)
  if (session.messages.length > 20_000) throw new Error(`Hermes 会话 ${session.id} 消息数超过 20000，未导入。`)
  const turns = []
  for (const [index, message] of session.messages.entries()) {
    if (!record(message) || !['user', 'assistant', 'system', 'developer', 'tool', 'function'].includes(message.role)) {
      throw new Error(`Hermes 会话 ${session.id} 的第 ${index + 1} 条消息 role 无效。`)
    }
    // Backups contain rewound/archived rows. They must never become live model context.
    if (message.active === false || message.active === 0 || message.compacted === true || message.compacted === 1) continue
    // Hermes compaction summaries are model-generated context, not an authored turn.
    if (message._compressed_summary === true) continue
    if (!['user', 'assistant'].includes(message.role)) continue
    const content = textContent(message.content)
    if (message.role === 'user' && WRAPPER.test(content.trimStart())) continue
    let calls = message.tool_calls ?? []
    if (typeof calls === 'string') {
      try { calls = JSON.parse(calls) } catch { throw new Error(`Hermes 会话 ${session.id} 含无效 tool_calls JSON。`) }
    }
    if (!Array.isArray(calls)) throw new Error(`Hermes 会话 ${session.id} 的 tool_calls 必须为数组。`)
    const notes = message.role === 'assistant' ? calls.map(call => `[ran tool: ${call?.function?.name ?? call?.name ?? 'tool'}]`) : []
    turns.push({ role: message.role, content: [content, ...notes].filter(Boolean).join('\n\n'), time: epochMillis(message.timestamp) })
  }
  const merged = mergeTurns(turns)
  if (!merged.length) throw new Error(`Hermes 会话 ${session.id} 没有可迁移的活跃文本消息。`)
  return merged
}

export function epochMillis(value) {
  let result
  if (typeof value === 'number') result = value < 100_000_000_000 ? value * 1000 : value
  else if (typeof value === 'string' && value.trim()) result = Date.parse(value)
  return Number.isFinite(result) && result >= 0 && result <= 8_640_000_000_000_000 ? Math.round(result) : undefined
}

export function importIdentity(session, turns, cwd) {
  const digest = hash(JSON.stringify({ source: session.id, model: session.model ?? '', title: session.title ?? '', turns, cwd })).slice(0, 24)
  return `hermes-${session.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)}-${digest}`
}

export function dshEvents(session, turns, createdAt) {
  const events = []
  let turn = 0
  let open = false
  let clock = createdAt
  const append = (type, data, surface = false) => {
    events.push({ type, seq: events.length, time: clock, data, ...(surface ? { surfaceOp: 'append' } : {}) })
  }
  const close = completed => {
    if (!open) return
    append('step/end', { turn, step: 1 })
    append('turn/end', { turn, reason: { kind: completed ? 'completed' : 'interrupted' } })
    open = false
  }
  const safeTitle = String(session.title || session.id).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)
  append('session/title', { title: `[Hermes] ${safeTitle}`, messageSeqs: [], source: { kind: 'user' } })
  for (const [index, item] of turns.entries()) {
    clock = Math.max(clock, item.time ?? createdAt)
    const message = {
      id: `hermes:${session.id}:${index}`,
      role: item.role,
      content: [{ type: 'text', text: item.content }],
      source: item.role === 'user' ? { kind: 'user' } : { kind: 'model', provider: 'hermes-import', model: typeof session.model === 'string' && session.model ? session.model : 'unknown' },
    }
    if (item.role === 'user') {
      close(true)
      turn += 1
      append('turn/start', { turn })
      append('step/start', { turn, step: 1 })
      open = true
      append('user/message', message, true)
    } else {
      append('assistant/message', { turn, step: 1, message, stream: [] }, true)
      close(true)
    }
  }
  close(false)
  return events
}

export function parseCommand(rawInput) {
  const input = rawInput.trim()
  if (!input) return { action: 'help' }
  const space = input.search(/\s/)
  const action = space < 0 ? input : input.slice(0, space)
  let value = space < 0 ? '' : input.slice(space).trim()
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
  if (action === 'help' || action === 'list') {
    if (value) throw new Error(`${action} 不接受额外参数。`)
    return { action }
  }
  if (action === 'to-hermes') return { action, ...(value ? { session_id: value } : {}) }
  if (action === 'from-hermes' && value) return { action, session_id: value }
  if (action === 'import-file' && value) return { action, path: value }
  if (action === 'export-file' && value) return { action, path: value }
  throw new Error('用法：/hermes help | list | to-hermes [DSH会话ID] | from-hermes <Hermes会话ID> | import-file <路径> | export-file <路径>')
}
