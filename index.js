import { randomUUID } from 'node:crypto'
import {
  TRANSFER_NOTE, codexRollout, parseHermesExport, hermesTranscript,
  epochMillis, importIdentity, dshEvents, dshRawTranscript, matchesEventPrefix, matchesTranscriptPrefix, parseCommand,
} from './transfer.js'

export const name = 'hermes-transfer'
export const inject = ['tools', 'commands', 'fs', 'subprocess', 'workingDirectory', 'sessionQuery', 'sessionPersistence', 'sessions', 'approval']
const MAX_FILE_BYTES = 32 * 1024 * 1024
const HELP = `Hermes 会话迁移（Nous Research Hermes Agent）\n\n/hermes list\n  列出最近 50 个 Hermes 会话；更早会话请先在 Hermes 中查找完整 ID，再执行 /hermes from-hermes <ID>。\n/hermes to-hermes [DSH会话ID]\n  把当前或指定 DSH 会话复制到 Hermes；成功后显示恢复命令。Agent 工具仅允许当前工作区会话。\n/hermes from-hermes <Hermes会话ID>\n  提取 Hermes 会话，在当前工作区创建可继续聊天的新 DSH 会话。\n/hermes import-file <Hermes导出文件路径>\n  导入 hermes sessions export 生成的 JSON/JSONL，支持多会话。\n/hermes export-file <目标路径>\n  导出当前 DSH 会话为 Hermes 官方导入器支持的 Codex JSONL。\n\n包含空格的路径可用双引号；目标文件必须不存在。\n${TRANSFER_NOTE}\n只复制，不删除或覆盖源会话。相同 Hermes 导出重复导入会复用已有副本。\n需要 hermes 在 DSH 的 PATH 中；遵循 HERMES_HOME 指向的配置。Agent 发起迁移或导出写操作时会请求 DSH approval。`

export class HermesTransfer {
  constructor(ctx) {
    this.ctx = ctx
    this.importQueue = Promise.resolve()
  }

  async run(args, exec) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('参数必须是对象。')
    const { action } = args
    if (action === 'help') return { text: HELP }
    if (!['list', 'to-hermes', 'from-hermes', 'import-file', 'export-file'].includes(action)) throw new Error('未知 action；使用 help 查看用法。')
    for (const key of Object.keys(args)) {
      if (!['action', 'session_id', 'path'].includes(key)) throw new Error(`不支持参数：${key}`)
    }
    for (const key of ['session_id', 'path']) {
      if (args[key] !== undefined && (typeof args[key] !== 'string' || !args[key].trim() || args[key].includes('\0'))) throw new Error(`${key} 必须为非空字符串。`)
    }
    if (!exec.agent?.session) throw new Error('请在一个 DSH 会话中执行此操作。')
    const invoke = () => this.executeAction(args, exec)
    if (action !== 'import-file' && action !== 'from-hermes') return invoke()
    const operation = this.importQueue.then(invoke, invoke)
    this.importQueue = operation.then(() => undefined, () => undefined)
    return operation
  }

  async executeAction(args, exec) {
    const { action } = args
    const { ctx } = this
    const { agent, signal } = exec
    const cwd = ctx.workingDirectory.get(agent.session)
    const policy = ctx.get('sandboxPolicy')?.resolve({ session: agent.session })
    const io = { cwd, policy, signal }
    if (action === 'list') {
      await this.requireApproval(exec, '读取 Hermes 最近会话列表及预览，供当前 DSH Agent 查看。')
      const output = await this.hermes(['sessions', 'list', '--limit', '50'], io)
      return { text: `${output}\n\n仅显示最近 50 个会话；更早会话请先在 Hermes 中查找完整 ID，再执行 /hermes from-hermes <ID>。` }
    }
    if (action === 'import-file') {
      if (!args.path) throw new Error('import-file 需要 path。')
      const target = await ctx.fs.resolve(args.path, { cwd, signal })
      if (!exec.direct) {
        const root = await ctx.fs.resolve(cwd, { signal })
        if (!ctx.fs.contains(root, target)) throw new Error('Agent 只能从当前 DSH 工作区导入文件；工作区外文件请由用户直接输入 /hermes import-file <路径>。')
      }
      await this.requireApproval(exec, '把 Hermes 导出文件中的可见对话保存为新的 DSH 会话。')
      return this.importRows(parseHermesExport(await this.readFile(target, signal)), exec, cwd)
    }
    if (action === 'from-hermes') {
      const id = args.session_id
      if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(id)) throw new Error('from-hermes 需要有效 Hermes 会话 ID 或唯一前缀；先执行 /hermes list。')
      await this.requireApproval(exec, `从 Hermes 读取会话 ${id}，并把可见对话保存为新的 DSH 会话。`)
      return this.withTemp(io, async target => {
        await this.hermes(['sessions', 'export', ctx.fs.processPath(target), '--session-id', id, '--format', 'jsonl'], io)
        const rows = parseHermesExport(await this.readFile(target, signal))
        if (rows.length !== 1) throw new Error('Hermes 未返回唯一会话，未导入。请使用完整会话 ID。')
        return this.importRows(rows, exec, cwd)
      })
    }
    const sourceId = args.session_id ?? agent.session.id
    if (sourceId !== agent.session.id && !exec.direct) {
      const rows = await ctx.sessionQuery.listSessions(signal)
      const row = rows.find(item => item.header.id === sourceId)
      if (!row || !await this.sameWorkspace(row.header.cwd, agent.session.header.cwd, signal)) {
        throw new Error('Agent 只能导出当前会话或原始工作目录相同的 DSH 会话。')
      }
    }
    const snapshot = await ctx.sessionQuery.readSession(sourceId)
    let rollout
    try {
      rollout = codexRollout(snapshot, MAX_FILE_BYTES)
    } catch (error) {
      if (error.code === 'ROLLOUT_TOO_LARGE') throw new Error('会话文本超过 32 MiB，未导出。', { cause: error })
      throw error
    }
    if (Buffer.byteLength(rollout.text, 'utf8') > MAX_FILE_BYTES) throw new Error('会话文本超过 32 MiB，未导出。')
    if (action === 'export-file') {
      if (!args.path) throw new Error('export-file 需要 path。')
      const target = await ctx.fs.resolve(args.path, { cwd, signal })
      if (!exec.direct) {
        const root = await ctx.fs.resolve(cwd, { signal })
        if (!ctx.fs.contains(root, target)) throw new Error('Agent 只能在当前 DSH 工作区导出文件；工作区外路径请由用户直接输入 /hermes export-file <路径>。')
      }
      await this.requireApproval(exec, '把 DSH 会话的可见文本写入新的 Hermes Codex 导出文件。')
      await ctx.fs.writeText(target, rollout.text, { kind: 'createIfAbsent' }, signal, policy)
      const path = ctx.fs.processPath(target)
      return { text: `已导出 ${rollout.turns.length} 个文本轮次：${path}\n在 Hermes 所在终端执行：\nhermes sessions import --from codex ${quote(path)}\n${TRANSFER_NOTE}`, path, source_session_id: sourceId }
    }
    await this.requireApproval(exec, `把 DSH 会话 ${sourceId} 的 ${rollout.turns.length} 个文本轮次复制到 Hermes，创建新 Hermes 会话。${TRANSFER_NOTE}`)
    return this.withTemp(io, async (target, version) => {
      await ctx.fs.writeText(target, rollout.text, { kind: 'replaceIfVersion', version }, signal, policy)
      const output = await this.hermes(['sessions', 'import', '--from', 'codex', ctx.fs.processPath(target)], io)
      const clean = output.replace(/\x1b\[[0-9;]*m/g, '')
      const id = clean.match(/Imported .*? session as ([a-zA-Z0-9_.:-]+)/i)?.[1]
        ?? clean.match(/hermes\s+--resume\s+([a-zA-Z0-9_.:-]+)/i)?.[1]
      // Some Hermes releases print an error and still return exit code zero.
      if (!id) throw new Error(`Hermes 没有返回导入成功凭据，无法确认迁移结果。请先检查 hermes sessions list 再重试。\n${output}`)
      return { text: `已把 ${rollout.turns.length} 个文本轮次复制到 Hermes。\nhermes --resume ${id}\n${TRANSFER_NOTE}\nHermes 将按其官方 Codex 导入器命名新会话。`, session_id: id, source_session_id: sourceId }
    })
  }

  async requireApproval(exec, reason) {
    if (exec.direct) return
    const approval = this.ctx.get('approval')
    if (!approval) throw new Error('此 Agent 操作需要 DSH approval 服务；也可由用户直接输入 /hermes 命令。')
    const outcome = await approval.request({ agent: exec.agent, toolName: 'hermes_sessions', callId: exec.callId, signal: exec.signal, reason })
    if (outcome !== 'allowed-once') throw new Error(`操作未获批准：${outcome}`)
  }

  async sameWorkspace(leftPath, rightPath, signal) {
    if (!leftPath || !rightPath) return false
    try {
      const [left, right] = await Promise.all([
        this.ctx.fs.resolve(leftPath, { signal }),
        this.ctx.fs.resolve(rightPath, { signal }),
      ])
      const [leftInfo, rightInfo] = await Promise.all([
        this.ctx.fs.stat(left, signal),
        this.ctx.fs.stat(right, signal),
      ])
      return leftInfo?.type === 'directory' && rightInfo?.type === 'directory'
        && this.ctx.fs.contains(left, right) && this.ctx.fs.contains(right, left)
    } catch (error) {
      signal?.throwIfAborted()
      return false
    }
  }

  async readFile(target, signal) {
    const bytes = await this.ctx.fs.readBytes(target, signal, MAX_FILE_BYTES)
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw new Error('导出文件必须采用 UTF-8 编码。') }
  }

  async importRows(rows, exec, cwd) {
    const { ctx } = this
    if (!rows.length || rows.length > 100) throw new Error('一次导入需要 1–100 个 Hermes 会话。')
    const seen = new Set()
    const plans = []
    let totalTurns = 0
    let duplicateRows = 0
    for (const row of rows) {
      const turns = hermesTranscript(row)
      const createdAt = epochMillis(row.started_at) ?? turns.find(item => item.time !== undefined)?.time ?? Date.now()
      const id = importIdentity(row, turns, cwd)
      if (seen.has(id)) { duplicateRows += 1; continue }
      seen.add(id)
      totalTurns += turns.length
      if (totalTurns > 20_000) throw new Error('本次导入累计超过 20000 个文本轮次，未创建任何 DSH 会话。')
      plans.push({ row, turns, id, createdAt, seed: dshEvents(row, turns, createdAt) })
    }
    const results = []
    for (const plan of plans) {
      if (exec.signal.aborted) {
        const completed = results.map(item => item.session_id)
        throw new Error(`导入已取消；已完成 ${results.length} 个副本${completed.length ? `（${completed.join(', ')}）` : ''}，这些副本仍保留。`)
      }
      try {
        const status = await this.createOrReuse(plan, exec, cwd)
        const title = plan.seed.find(event => event.type === 'session/title')?.data?.title ?? `[Hermes] ${plan.row.id}`
        results.push({ source_session_id: plan.row.id, session_id: plan.id, title, turns: plan.turns.length, status })
      } catch (error) {
        const completed = results.map(item => item.session_id)
        const prior = completed.length ? `已完成 ${completed.length} 个副本（${completed.join(', ')}）。\n` : ''
        throw new Error(`${prior}源 Hermes 会话 ${plan.row.id} → 目标 DSH 会话 ${plan.id} 失败。状态可能为部分持久化；不要删除源。安全重试会校验/补齐该目标前缀。\n原因：${error.message}`, { cause: error })
      }
    }
    const counts = {
      imported: results.filter(item => item.status === 'imported').length,
      reused: results.filter(item => item.status === 'reused').length,
      repaired: results.filter(item => item.status === 'repaired').length,
      fileDuplicates: duplicateRows,
    }
    const detail = results.map(item => `${item.status === 'imported' ? '已导入' : item.status === 'repaired' ? '已补齐' : '复用'} ${item.title} · ${item.source_session_id} → ${item.session_id}（${item.turns} 轮）`)
    return {
      text: `导入完成：新建 ${counts.imported}，复用 ${counts.reused}，补齐 ${counts.repaired}，文件内重复 ${counts.fileDuplicates}。\n${detail.join('\n')}\n目标工作区：${cwd}\n导入不会恢复 Agent 或发送 prompt；在左侧列表手动打开标题匹配的 [Hermes] 会话继续。未看到新会话时刷新当前页面。\n${TRANSFER_NOTE}`,
      sessions: results,
      counts,
    }
  }

  async createOrReuse(plan, exec, cwd) {
    const { ctx } = this
    const live = ctx.sessions.get(plan.id)
    if (live) {
      const snapshot = await ctx.sessionQuery.readSession(plan.id)
      const actual = dshRawTranscript(snapshot)
      if (matchesTranscriptPrefix(actual, plan.turns)) return 'reused'
      throw new Error('目标是正在使用的 DSH 会话，但导入消息前缀不匹配；为避免覆盖，已停止。')
    }

    let prepared
    try {
      prepared = ctx.sessions.prepare(plan.id, {
        seed: plan.seed,
        meta: { cwd, createdAt: plan.createdAt, ...(exec.agent.session.header.agentPreset ? { agentPreset: exec.agent.session.header.agentPreset } : {}) },
      })
    } catch (error) {
      const nowLive = ctx.sessions.get(plan.id)
      if (nowLive) {
        const snapshot = await ctx.sessionQuery.readSession(plan.id)
        if (matchesTranscriptPrefix(dshRawTranscript(snapshot), plan.turns)) return 'reused'
      }
      throw error
    }
    const expected = prepared.snapshotEvents()
    if (await ctx.sessionPersistence.stat(plan.id, { signal: exec.signal })) return this.reuseOrRepair(plan, expected, exec)

    let handle
    try {
      handle = await ctx.sessionPersistence.create(prepared.header, { signal: exec.signal })
      await handle.append(expected, { signal: exec.signal })
      await handle.flush({ signal: exec.signal })
      await handle.close()
      handle = undefined
      return 'imported'
    } catch (error) {
      try { await handle?.close() } catch {}
      const appeared = error?.name === 'SessionAlreadyExistsError'
        || await ctx.sessionPersistence.stat(plan.id, { signal: exec.signal })
      if (appeared) {
        try { return await this.reuseOrRepair(plan, expected, exec) } catch (repairError) {
          throw new Error(`目标 ${plan.id} 已存在但前缀校验/补齐失败：${repairError.message}`, { cause: error })
        }
      }
      throw error
    }
  }

  async reuseOrRepair(plan, expected, exec) {
    const handle = await this.ctx.sessionPersistence.open(plan.id, 'write', { signal: exec.signal })
    let status = 'reused'
    try {
      const { events } = await handle.read(undefined, undefined, { signal: exec.signal })
      if (!matchesEventPrefix(events, expected)) throw new Error('已有目标日志前缀与源导出不匹配；为避免覆盖，已停止。')
      if (events.length < expected.length) {
        await handle.append(expected.slice(events.length), { signal: exec.signal })
        await handle.flush({ signal: exec.signal })
        status = 'repaired'
      }
    } finally { await handle.close() }
    return status
  }

  async withTemp(io, operation) {
    const { fs } = this.ctx
    const target = await fs.resolve(`rollout-dsh-transfer-${randomUUID()}.jsonl`, { cwd: io.cwd, signal: io.signal })
    const initial = await fs.writeText(target, '', { kind: 'createIfAbsent' }, io.signal, io.policy)
    let value, failure
    try { value = await operation(target, initial.version) } catch (error) { failure = error }
    try {
      const info = await fs.stat(target)
      if (info) await fs.deleteFile(target, { version: info.version }, undefined, io.policy)
    } catch (error) {
      const message = `临时文件未清理：${target.displayPath}（${error.message}）`
      if (failure) failure = new Error(`${failure.message}\n${message}`, { cause: failure })
      else value = { ...value, text: value.text + '\n' + message, warnings: [...(value.warnings ?? []), message] }
    }
    if (failure) throw failure
    return value
  }

  async hermes(args, io) {
    const executable = await this.ctx.subprocess.resolveExecutable('hermes', undefined, io.signal)
    const timeout = AbortSignal.timeout(120_000)
    const signal = AbortSignal.any([io.signal, timeout])
    const handle = this.ctx.subprocess.spawn({
      argv: [executable, ...args], cwd: io.cwd, signal, graceMs: 1500,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 131072 }, stderr: { maxBytes: 65536 } },
    })
    const outcome = await handle.done
    io.signal.throwIfAborted()
    if (timeout.aborted) throw new Error('Hermes 命令超过 120 秒；若正在导入，请先检查 Hermes 会话列表，再决定是否重试。')
    const stdout = handle.collected.stdout?.readFrom(0)
    const stderr = handle.collected.stderr?.readFrom(0)
    if (outcome.exitCode !== 0) throw new Error(`Hermes 命令失败（exit ${outcome.exitCode ?? outcome.signal}）：\n${stderr?.text || stdout?.text || '无错误输出'}`)
    if (stdout?.lossy) throw new Error('Hermes 输出超出上限，无法可靠判断结果；请在 Hermes 中检查会话。')
    return (stdout?.text || stderr?.text || '').trim()
  }
}

function quote(value) { return '"' + value.replace(/"/g, '\\"') + '"' }

export function apply(ctx) {
  const service = new HermesTransfer(ctx)
  const active = new Set()
  const lifetime = new AbortController()
  const run = (args, exec) => {
    const work = service.run(args, { ...exec, signal: AbortSignal.any([exec.signal, lifetime.signal]) })
    active.add(work)
    void work.then(() => active.delete(work), () => active.delete(work))
    return work
  }
  ctx.effect(function* () {
    yield async () => { lifetime.abort(); await Promise.allSettled(active) }
    yield ctx.tools.register({
      name: 'hermes_sessions',
      description: 'Copy conversations between DSH and Nous Research Hermes Agent. Transfers user/assistant text and tool-name notes. Returns new session IDs and continuation instructions; never deletes source sessions. Use help for command usage.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['help', 'list', 'to-hermes', 'from-hermes', 'import-file', 'export-file'] },
          session_id: { type: 'string', description: 'Required Hermes ID or unique prefix for from-hermes; optional same-workspace DSH ID for to-hermes/export-file, default current session.' },
          path: { type: 'string', description: 'Required for import-file/export-file. UTF-8 Hermes JSON/JSONL input, or a new Codex JSONL output file. Relative to current working directory. Multi-session import-file imports all sessions (up to 100).' },
        },
        required: ['action'], additionalProperties: false,
      },
      output: { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: value.text }] },
      timeoutMs: 180_000,
      isConcurrencySafe: () => false,
      execute: (args, exec) => run(args, exec),
      presentCall: args => ({ card: 'generic', title: `Hermes · ${args.action ?? 'help'}`, kind: 'other' }),
    })
    yield ctx.commands.register({
      name: 'hermes', description: '在 DSH 与 Hermes 间复制会话文本（不含附件或工具结果）',
      input: { hint: 'help | list | to-hermes [DSH ID] | from-hermes <Hermes ID> | import-file <路径> | export-file <路径>' },
      handler: async invocation => {
        let action
        try {
          const args = parseCommand(invocation.rawInput)
          action = args.action
          const result = await run(args, { ...invocation, direct: true })
          return { kind: 'success', text: result.text }
        } catch (error) {
          if (!invocation.signal.aborted) return { kind: 'error', text: error.message }
          if (action === 'to-hermes') return { kind: 'error', text: 'Hermes 迁移已取消；操作可能已提交，请先执行 /hermes list 确认结果，再决定是否重试。' }
          if (action === 'export-file') return { kind: 'error', text: `${error.message}\n导出已取消；请先检查目标文件是否已创建，再决定是否重试。` }
          if (action === 'import-file' || action === 'from-hermes') return { kind: 'error', text: `${error.message}\n已完成的 DSH 副本不会撤销；请检查左侧 [Hermes] 会话列表后再重试。` }
          if (action === 'list') return { kind: 'error', text: 'Hermes 会话列表查询已取消。' }
          return { kind: 'error', text: error.message }
        }
      },
    })
  }, 'hermes-transfer lifecycle')
}
