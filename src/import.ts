// dsh-chat-export - turning a file back into a conversation.
//
// Two sources can become a session:
//
//   A. a `log` sidecar (this plugin's own export, or a raw session artifact):
//      the events are real DSH events, so they are replayed with only the
//      bookkeeping rewritten - identity, sequence numbers, and the payload
//      fields that name a machine or a parent session.
//   B. a Markdown transcript: only the conversation survives, so one
//      user/assistant pair becomes one minimal step. Tool calls, reasoning, and
//      images are gone; that is the cost of reading a rendered file.
//
// The planner is pure and the creator is the only part that touches services,
// so the hard rules (sequence contiguity, dropped types, remapped references)
// are validated without a host.

import { randomUUID } from 'node:crypto'
import { dialogueTurns, readChatbox } from './chatbox.js'
import { SESSION_FORMAT_VERSION } from './log.js'
import type { ParsedLog } from './log.js'
import { idVariants } from './sources.js'
import type {
  DialogueBlock,
  DialogueDocument,
  DialogueMessage,
  DialogueTurn,
  HostContext,
  SeedEvent,
  SessionEvent,
  SessionHeader,
} from './types.js'

/** The parent relationship one source log records. */
export interface ParentLink {
  parentSession?: string
  origin?: string
  delegationDepth?: number
}

/** What `planImport` produces. */
export interface ImportPlan {
  header: SessionHeader
  events: SeedEvent[]
  warnings: string[]
  /** Event types that were dropped, once each. */
  dropped: string[]
  title: string
}

/** Options for `planImport`. */
export interface PlanImportOptions {
  id?: string
  cwd?: string
  title?: string
  now?: number
}

/** What the transcript emitters produce. */
export interface EmittedEvents {
  events: SeedEvent[]
  title: string
  warnings: string[]
  /** How many turns the source had. */
  turns: number
  /** How many messages were emitted. */
  messages: number
}

/** One block while it is still being collected from a transcript. */
interface BlockDraft extends DialogueBlock {
  lines: string[]
}

/** One turn while it is still being collected from a transcript. */
interface TurnDraft {
  index: number
  blocks: BlockDraft[]
}

/** A transcript split into turns, before it becomes events. */
interface ParsedTurns {
  title: string
  turns: TurnDraft[]
}

/**
 * The parent relationship a source log records, normalised into the pieces the
 * host's session header understands. An empty object means the log was a root
 * session, or that the recorded fields were malformed. Keeping this here (and
 * not in the host call) leaves the planner pure and testable.
 */
function parentLinkOf(source: SessionHeader | undefined): ParentLink {
  const parent = source?.parentSession
  if (typeof parent !== 'string' || parent === '') return {}
  const link: ParentLink = { parentSession: parent }
  if (typeof source?.origin === 'string' && source.origin !== '') link.origin = source.origin
  if (source?.delegationDepth !== undefined) {
    const depth = Number(source.delegationDepth)
    if (Number.isInteger(depth) && depth > 0) link.delegationDepth = depth
  }
  return link
}

/**
 * Locate a parent that really exists in this profile, returning its canonical
 * id. A raw id copied from another machine would leave a dangling link, so the
 * caller drops the relationship when this returns undefined.
 */
function findLocalParent(sessions: any, parentId: string): string | undefined {
  if (sessions === undefined || typeof sessions.get !== 'function') return undefined
  for (const variant of idVariants(parentId)) {
    try {
      const found = sessions.get(variant)
      if (found === undefined || found === null) continue
      const id = typeof found.header?.id === 'string' && found.header.id !== '' ? found.header.id : variant
      return id as string
    } catch {
      // Try the other spelling of the same id before giving up.
    }
  }
  return undefined
}

/**
 * Event types that name the machine, the parent, or a live process rather than
 * the conversation. Replaying them would either lie (a `cwd` from another
 * computer) or dangle (a seq reference into an event that was dropped).
 */
export const DROPPED_TYPES: ReadonlySet<string> = new Set([
  'subagent/descriptor',
  'subagent/catalog',
  'agent/inbox/spliced',
  'command/run',
  'command/done',
  'request/header',
  'request/context',
  'tool/ptc-dispatch-start',
  'tool/ptc-dispatch',
  'assistant/attempt',
  'llm/retry',
  'llm/retry-started',
  'session/end-seed',
  'compaction/start',
  'compaction/summary',
  'compaction/end',
  'compaction/prune',
])

/** An import failure the route reports as a refusal rather than a crash. */
export class ImportError extends Error {
  /** Machine-readable reason, e.g. `no-events` or `rejected`. */
  readonly code: string
  /** HTTP status the route should answer with. */
  readonly status: number

  constructor(code: string, message: string, status = 400) {
    super(message)
    this.name = 'ImportError'
    this.code = code
    this.status = status
  }
}

/** A fresh session identity in the spelling the store uses. */
export function newSessionId(): string {
  return `session-${randomUUID()}`
}

/** Rewrite one seq reference through the old-to-new map, dropping dead ones. */
function remapSeq(value: unknown, mapping: Map<number, number>): number | undefined {
  if (typeof value !== 'number') return undefined
  return mapping.get(value)
}

/** Rewrite every seq reference a surviving event carries. */
function remapReferences(event: SeedEvent, mapping: Map<number, number>): void {
  const data = event.data
  if (data === null || typeof data !== 'object') return

  if (event.type === 'session/title' && Array.isArray(data.messageSeqs)) {
    data.messageSeqs = data.messageSeqs
      .map((seq: unknown) => remapSeq(seq, mapping))
      .filter((seq: number | undefined) => seq !== undefined)
  }

  if (event.type === 'image/offload' && Array.isArray(data.targets)) {
    for (const target of data.targets) {
      if (target === null || typeof target !== 'object') continue
      if (typeof target.seq === 'number') {
        const next = remapSeq(target.seq, mapping)
        if (next === undefined) continue
        target.seq = next
      }
    }
  }

  const surfaceOp = event.surfaceOp
  if (surfaceOp !== null && typeof surfaceOp === 'object') {
    const op = surfaceOp as Record<string, any>
    if (Array.isArray(op.sourceEventSeqs)) {
      op.sourceEventSeqs = op.sourceEventSeqs
        .map((seq: unknown) => remapSeq(seq, mapping))
        .filter((seq: number | undefined) => seq !== undefined)
    }
    for (const key of ['startSeq', 'endSeq', 'seq']) {
      if (typeof op[key] === 'number') {
        const next = remapSeq(op[key], mapping)
        if (next === undefined) delete op[key]
        else op[key] = next
      }
    }
  }
}

/**
 * Plan the replay of a parsed sidecar as a new session.
 *
 * The host requires seed events to be contiguous from seq 0, so the surviving
 * events are renumbered by array position and every seq reference inside them
 * is rewritten to match. Events that name a machine or a live process are
 * dropped before that renumbering happens.
 *
 * @param parsed - the result of `parseLogArtifact`.
 * @param options - `{ id?, cwd?, title?, now? }`; `cwd` must be absolute.
 * @returns `{ header, events, warnings, dropped, title }`.
 */
export function planImport(parsed: ParsedLog, options: PlanImportOptions = {}): ImportPlan {
  const now = options.now ?? Date.now()
  const events = Array.isArray(parsed.events) ? parsed.events : []
  if (events.length === 0) throw new ImportError('no-events', '这份文件里没有会话事件')

  const dropped = new Map<string, number>()
  const kept: SessionEvent[] = []
  const mapping = new Map<number, number>()

  for (const event of events) {
    const type = typeof event?.type === 'string' ? event.type : ''
    if (type === '' || DROPPED_TYPES.has(type)) {
      const key = type === '' ? '(无 type)' : type
      dropped.set(key, (dropped.get(key) ?? 0) + 1)
      continue
    }
    const seq = typeof event.seq === 'number' ? event.seq : undefined
    mapping.set(seq ?? -1, kept.length)
    kept.push(event)
  }

  if (kept.length === 0) {
    throw new ImportError('all-dropped', '所有事件都属于机器相关或临时记录，没有可回灌的对话内容')
  }

  const replayed: SeedEvent[] = kept.map((event, index) => {
    const next: SeedEvent = {
      type: event.type,
      seq: index,
      time: typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : now,
      data: event.data === undefined ? {} : structuredClone(event.data),
    }
    if (event.surfaceOp !== undefined) next.surfaceOp = structuredClone(event.surfaceOp)
    remapReferences(next, mapping)
    return next
  })

  const cwd = typeof options.cwd === 'string' && options.cwd !== '' ? options.cwd : undefined
  if (cwd !== undefined && !cwd.startsWith('/')) throw new ImportError('invalid-cwd', 'cwd 必须是绝对路径')

  const header: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: typeof options.id === 'string' && options.id !== '' ? options.id : newSessionId(),
    createdAt: now,
    ...(cwd === undefined ? {} : { cwd }),
    // A subagent's link to its parent is kept as *intent* here. It is only
    // honoured in createImportedSession, after checking the parent exists in
    // this profile; a raw id from another machine must never dangle.
    ...parentLinkOf(parsed.header),
    // agentPreset is still dropped: this profile may not compose the preset a
    // foreign session named, and there is no safe way to verify it here.
    isSeeded: false,
  }

  const title = typeof options.title === 'string' && options.title !== '' ? options.title : (parsed.title ?? '')
  const warnings = [...(parsed.warnings ?? [])]
  if (dropped.size > 0) {
    const summary = [...dropped].map(([type, count]) => `${type}×${count}`).join('、')
    warnings.push(`已跳过机器相关记录：${summary}`)
  }
  if (parsed.header?.id !== undefined) warnings.push(`原会话是 ${parsed.header.id}，导入后是 ${header.id}`)

  return { header, events: replayed, warnings, dropped: [...dropped.keys()], title }
}

/** Split Markdown into the header block and one entry per `## 回合` / `###` block. */
function readMarkdownBlocks(text: string): ParsedTurns {
  const lines = String(text ?? '').split(/\r?\n/u)
  const turns: TurnDraft[] = []
  let title = ''
  let current: TurnDraft | null = null
  let block: BlockDraft | null = null

  for (const line of lines) {
    const titleMatch = /^#\s+(.+)$/u.exec(line)
    if (titleMatch !== null && title === '' && turns.length === 0 && block === null) {
      title = titleMatch[1].trim()
      continue
    }
    const turnMatch = /^##\s+回合\s+(\d+)/u.exec(line)
    if (turnMatch !== null) {
      current = { index: Number(turnMatch[1]), blocks: [] }
      turns.push(current)
      block = null
      continue
    }
    const blockMatch = /^###\s+(.+)$/u.exec(line)
    if (blockMatch !== null) {
      if (current === null) {
        current = { index: turns.length + 1, blocks: [] }
        turns.push(current)
      }
      block = { label: blockMatch[1].trim(), text: '', reasoning: '', lines: [] }
      current.blocks.push(block)
      continue
    }
    if (block !== null) block.lines.push(line)
  }

  for (const turn of turns) {
    for (const entry of turn.blocks) {
      entry.text = entry.lines.join('\n').replace(/^\n+/u, '').replace(/\s+$/u, '')
    }
  }
  return { title, turns }
}

/** Which speaker one `###` label belongs to. */
function speakerOf(label: string): 'user' | 'injected' | 'assistant' | 'other' {
  if (label.startsWith('用户')) return 'user'
  if (label.startsWith('注入内容')) return 'injected'
  if (label.startsWith('助手')) return 'assistant'
  return 'other'
}

/**
 * Speaker labels people write when they paste a transcript out of some other
 * chat tool. Both the full-width colon and `**bold**` wrappers show up in the
 * wild, so both are accepted.
 */
const LOOSE_USER = /^\s*(?:\*\*)?(?:user|human|用户|我)(?:\*\*)?\s*[:：]\s*(?:\*\*)?\s?(.*)$/iu
const LOOSE_MODEL = /^\s*(?:\*\*)?(?:model|assistant|ai|bot|助手|模型)(?:\*\*)?\s*[:：]\s*(?:\*\*)?\s?(.*)$/iu
/**
 * A reasoning block. It belongs to the next assistant message, which is how
 * people write it: the thought, then the answer it produced.
 */
const LOOSE_THINK = /^\s*(?:\*\*)?(?:思维|思考|thinking|reasoning)(?:\*\*)?\s*[:：]\s*(?:\*\*)?\s?(.*)$/iu

/** Whether a parsed turn list carries at least one real message. */
function hasMessage(turns: readonly TurnDraft[]): boolean {
  return turns.some((turn) => turn.blocks.some((entry) => entry.text !== '' && speakerOf(entry.label) !== 'other'))
}

/**
 * Split a hand-written transcript into turns.
 *
 * Recognises the plain `user:` / `model:` shape - the label on its own line, or
 * `label: text` on one line. Labels inside a fenced code block are ignored,
 * because a transcript about code regularly contains lines like `user: root`.
 *
 * A `思维:` / `思考:` block is collected and attached to the next assistant
 * message as its reasoning, so a hand-written transcript can carry the chain of
 * thought instead of flattening it into the answer.
 *
 * Blocks are labelled 用户 / 助手 so the rest of the importer treats them
 * exactly like a transcript this plugin exported.
 *
 * @param text - the pasted transcript.
 * @returns `{ title, turns }`, the same shape `readMarkdownBlocks` returns.
 */
function readLooseTurns(text: string): ParsedTurns {
  const lines = String(text ?? '').split(/\r?\n/u)
  const turns: TurnDraft[] = []
  let block: BlockDraft | null = null
  // Where plain continuation lines go: the current message, or the reasoning
  // block being collected for the next assistant message.
  let sink: { lines: string[] } | null = null
  let reasoning: { lines: string[] } | null = null
  let fence = ''
  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/u.exec(line)
    if (fenceMatch !== null) {
      if (fence === '') fence = fenceMatch[1][0].repeat(3)
      else if (line.trimStart().startsWith(fence)) fence = ''
    }
    if (fence === '') {
      const think = LOOSE_THINK.exec(line)
      if (think !== null) {
        // Several 思维 blocks in a row describe one thought; they join rather
        // than replace each other.
        if (reasoning === null) reasoning = { lines: [] }
        if (think[1] !== '') reasoning.lines.push(think[1])
        sink = reasoning
        continue
      }
      const user = LOOSE_USER.exec(line)
      const model = user === null ? LOOSE_MODEL.exec(line) : null
      const match = user ?? model
      if (match !== null) {
        const isUser = user !== null
        block = { label: isUser ? '用户' : '助手', text: '', reasoning: '', lines: [] }
        if (!isUser && reasoning !== null) {
          block.reasoning = reasoning.lines.join('\n')
          reasoning = null
        }
        if (match[1] !== '') block.lines.push(match[1])
        // A new user turn starts a new round; consecutive assistant blocks
        // stay in the one the user opened.
        if (turns.length === 0 || isUser) turns.push({ index: turns.length + 1, blocks: [] })
        turns[turns.length - 1].blocks.push(block)
        sink = block
        continue
      }
    }
    if (sink !== null) sink.lines.push(line)
  }
  for (const turn of turns) {
    for (const entry of turn.blocks) {
      entry.text = entry.lines.join('\n').replace(/^\n+/u, '').replace(/\s+$/u, '')
    }
  }
  return { title: '', turns }
}

/**
 * Synthesize a minimal event stream from a Markdown transcript.
 *
 * One user/assistant pair becomes one step; an assistant block with no user
 * before it still opens its own step, because the transcript genuinely has one.
 *
 * @param text - the Markdown document.
 * @param options - `{ now? }`.
 * @returns `{ events, title, warnings, turns, messages }`.
 */
export function eventsFromMarkdown(text: string, options: { now?: number } = {}): EmittedEvents {
  // A Chatbox export is neither this plugin's Markdown nor a hand-written one,
  // so it is recognised first and its own structure decides the roles.
  const chatbox = readChatbox(text)
  let parsed: DialogueDocument
  if (chatbox === null) {
    // The strict reader knows this plugin's own export. A transcript pasted
    // from another chat tool is plain `user:` / `model:` and falls through to
    // the loose reader, which is only tried when the strict one found nothing.
    const strict = readMarkdownBlocks(text)
    parsed = hasMessage(strict.turns) ? strict : readLooseTurns(text)
  } else {
    parsed = chatbox
  }
  return emitFromTurns(parsed.turns, { now: options.now, title: parsed.title })
}

/**
 * Turn messages the user authored in the composer into a session event stream.
 *
 * This is the same pipeline an import takes, minus the parsing: the composer
 * already knows who said what, so it hands over `[{ role, text, reasoning }]`
 * and gets back the events a session is seeded with.
 *
 * @param messages - `[{ role: 'user'|'assistant', text, reasoning? }]`.
 * @param options - `{ now?, title? }`.
 * @returns `{ events, title, warnings, turns, messages }`.
 */
export function eventsFromDialogue(
  messages: readonly DialogueMessage[],
  options: { now?: number; title?: string } = {},
): EmittedEvents {
  const kept = (Array.isArray(messages) ? messages : []).filter(
    (message) =>
      message !== null &&
      typeof message === 'object' &&
      (typeof message.text === 'string' ? message.text.trim() : '') !== '',
  )
  if (kept.length === 0) throw new ImportError('no-messages', '还没有写任何内容，先填一条用户或模型消息')
  return emitFromTurns(dialogueTurns(kept), {
    now: options.now,
    title: options.title,
    fallbackTitle: '新建的会话',
  })
}

/** Options for the turn emitter. */
interface EmitOptions {
  now?: number
  title?: string
  /** What to call a session the source never named. */
  fallbackTitle?: string
}

/**
 * Emit one session's worth of events from parsed turns.
 *
 * @param turns - `[{ index, blocks: [{ label, text, reasoning }] }]`.
 * @param options - `{ now?, title? }`.
 */
function emitFromTurns(turns: readonly (DialogueTurn | TurnDraft)[], options: EmitOptions = {}): EmittedEvents {
  const now = options.now ?? Date.now()
  const title = options.title ?? ''
  // What to call a session the source never named. An import keeps the old
  // wording; a composed dialogue is not "imported" from anywhere.
  const fallbackTitle = options.fallbackTitle ?? '导入的会话'
  const events: SeedEvent[] = []
  const warnings: string[] = []
  let messages = 0
  let turnNumber = 0

  const push = (type: string, data: Record<string, any>, surfaceOp?: unknown): void => {
    const event: SeedEvent = { type, seq: events.length, time: now, data }
    // Message-producing types are "surface-eligible" and the store refuses a
    // seed event without a marker: `Session.create` validates every one of
    // them. A synthesized turn is always an append at its own log position.
    if (surfaceOp !== undefined) event.surfaceOp = surfaceOp
    events.push(event)
  }
  const userEvent = (body: string): void => {
    push(
      'user/message',
      {
        content: [{ type: 'text', text: body }],
        source: { kind: 'user' },
        role: 'user',
        id: randomUUID(),
      },
      'append',
    )
    messages += 1
  }
  const assistantEvent = (turn: number, step: number, body: string, reasoning = ''): void => {
    const content: any[] = []
    // Reasoning first: that is the order the model produced it in, and the
    // transcript renderer folds it above the answer.
    if (reasoning !== '') content.push({ type: 'reasoning', text: reasoning })
    content.push({ type: 'text', text: body })
    push(
      'assistant/message',
      {
        turn,
        step,
        message: {
          role: 'assistant',
          content,
          source: { kind: 'model', provider: 'dsh-chat-export', model: 'imported' },
          id: randomUUID(),
        },
        stream: [],
      },
      'append',
    )
    messages += 1
  }

  for (const turn of turns) {
    const steps: Array<{ users: string[]; assistant: string | null; reasoning: string }> = []
    let pending: string[] = []
    for (const entry of turn.blocks) {
      const speaker = speakerOf(entry.label)
      if (entry.text === '') continue
      if (speaker === 'injected') continue
      if (speaker === 'other') {
        warnings.push(`跳过无法归类的小节：「${entry.label}」`)
        continue
      }
      if (speaker === 'user') {
        pending.push(entry.text)
        continue
      }
      steps.push({ users: pending, assistant: entry.text, reasoning: entry.reasoning ?? '' })
      pending = []
    }
    if (pending.length > 0) steps.push({ users: pending, assistant: null, reasoning: '' })
    if (steps.length === 0) continue

    turnNumber += 1
    push('turn/start', { turn: turnNumber })
    steps.forEach((step, index) => {
      const stepNumber = index + 1
      push('step/start', { turn: turnNumber, step: stepNumber })
      // The first surface node must be a protected system head. Without one the
      // store refuses to load the log ("system/message requires a protected
      // first surface head"), so the import would only look fine until it was
      // reopened. An empty head is deliberate: a resumed Agent replaces it with
      // the real prompt instead of appending one after the imported history.
      if (turnNumber === 1 && index === 0) {
        push(
          'system/message',
          {
            turn: turnNumber,
            step: stepNumber,
            message: { role: 'system', content: [], source: { kind: 'system-prompt' }, id: randomUUID() },
          },
          'append',
        )
      }
      for (const body of step.users) userEvent(body)
      if (step.assistant !== null) assistantEvent(turnNumber, stepNumber, step.assistant, step.reasoning)
      push('step/end', { turn: turnNumber, step: stepNumber })
    })
    push('turn/end', { turn: turnNumber, reason: { kind: 'completed' } })
  }

  if (messages === 0) throw new ImportError('no-messages', '没有识别出任何用户或助手消息')

  const firstUser = events.find((event) => event.type === 'user/message')
  const resolved = title === '' ? fallbackTitle : title
  push('session/title', {
    title: resolved,
    messageSeqs: firstUser === undefined ? [] : [firstUser.seq],
    source: { kind: 'fallback' },
  })

  return { events, title: resolved, warnings, turns: turnNumber, messages }
}

/** What `attachToWorkspace` reports. */
export interface AttachResult {
  attached: boolean
  workspace?: string
  reason?: string
}

/**
 * Put a created session into a workspace so the sidebar can see it.
 *
 * `attachSession` lives on a workspace ENTITY, not on the registry: the host's
 * own session-creation path resolves an entity first and then calls it. The
 * entity for the target directory is created-or-reused through the registry, so
 * importing into a directory that is already a workspace lands in that one
 * rather than making a second registration for the same path.
 *
 * @param ctx - host context.
 * @param header - the new session header.
 * @returns `{ attached, workspace?, reason? }`.
 */
async function attachToWorkspace(ctx: HostContext, header: SessionHeader): Promise<AttachResult> {
  const registry: any = ctx.get('workspaceRegistry')
  if (registry === undefined || typeof registry.list !== 'function') {
    return { attached: false, reason: '宿主没有挂载 workspaceRegistry，新会话不会出现在侧边栏' }
  }

  let workspace: any
  if (typeof header.cwd === 'string' && header.cwd !== '' && typeof registry.create === 'function') {
    try {
      workspace = await registry.create(header.cwd)
    } catch {
      // A recorded directory that no longer exists cannot own a workspace;
      // fall through to whatever the registry already has.
      workspace = undefined
    }
  }
  if (workspace === undefined) {
    const all = registry.list()
    workspace = Array.isArray(all) ? all[0] : undefined
  }
  if (workspace === undefined || typeof workspace.attachSession !== 'function') {
    return { attached: false, reason: '宿主里没有任何工作区，新会话不会出现在侧边栏' }
  }

  await workspace.attachSession(header.id)
  return { attached: true, workspace: workspace.path ?? String(workspace.id ?? '') }
}

/** What `createImportedSession` produces. */
export interface CreatedSession {
  sessionId: string | undefined
  eventCount: number
  attached: boolean
  workspace?: string
  warnings: string[]
}

/** Options for `createImportedSession`. */
export interface CreateOptions {
  signal?: AbortSignal
  /** Attach the new session to a workspace; defaults to true. */
  attach?: boolean
}

/**
 * Create a real session from a plan.
 *
 * The three calls mirror the agent factory's own creation path: seed the
 * session through the store (which validates every event), take the durable
 * write handle, and append the seed. Without the handle the session would exist
 * only in memory and vanish with the process.
 *
 * @param ctx - host context.
 * @param plan - the result of `planImport` or `eventsFromMarkdown`.
 * @param options - `{ signal?, attach? }`; `attach` defaults to true.
 * @returns `{ sessionId, eventCount, attached, workspace?, warnings }`.
 */
export async function createImportedSession(
  ctx: HostContext,
  plan: { header: SessionHeader; events: readonly SessionEvent[]; warnings?: readonly string[] },
  options: CreateOptions = {},
): Promise<CreatedSession> {
  const sessions: any = ctx.get('sessions')
  const persistence: any = ctx.get('sessionPersistence')
  if (sessions === undefined || typeof sessions.create !== 'function') {
    throw new ImportError('no-sessions', '宿主没有挂载 sessions 服务，无法新建会话', 503)
  }
  if (persistence === undefined || typeof persistence.create !== 'function') {
    throw new ImportError('no-persistence', '宿主没有挂载 sessionPersistence 服务，导入的会话无法落盘', 503)
  }

  const { header, events } = plan
  const warnings = [...(plan.warnings ?? [])]

  // Honour a recorded parent only when it resolves to a live session here.
  // Otherwise strip the link so the new session opens as an ordinary root
  // rather than referencing a parent that does not exist in this profile.
  const plainMeta: Record<string, any> = {
    createdAt: header.createdAt,
    ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
  }
  let meta: Record<string, any> = plainMeta
  let linked = false
  if (typeof header.parentSession === 'string' && header.parentSession !== '') {
    const parentId = findLocalParent(sessions, header.parentSession)
    if (parentId === undefined) {
      warnings.push(`原会话是子会话，但父会话 ${header.parentSession} 不在本机，已作为独立会话导入`)
    } else {
      meta = { ...plainMeta, parentSession: parentId }
      if (typeof header.origin === 'string' && header.origin !== '') meta.origin = header.origin
      if (Number.isInteger(header.delegationDepth) && Number(header.delegationDepth) > 0) {
        meta.delegationDepth = header.delegationDepth
      }
      linked = true
    }
  }

  let session: any
  try {
    session = sessions.create(header.id, { seed: events, meta })
  } catch (error) {
    // A host may refuse a parented header even when the parent is present. This
    // is a capability probe in disguise: fall back to a root session rather
    // than losing the import, and say plainly what happened.
    if (linked) {
      warnings.push(`宿主不接受子会话头（${error instanceof Error ? error.message : String(error)}），已作为独立会话导入`)
      try {
        session = sessions.create(header.id, { seed: events, meta: plainMeta })
      } catch (second) {
        throw new ImportError(
          'rejected',
          `宿主拒绝了这份事件流：${second instanceof Error ? second.message : String(second)}`,
          422,
        )
      }
    } else {
      throw new ImportError(
        'rejected',
        `宿主拒绝了这份事件流：${error instanceof Error ? error.message : String(error)}`,
        422,
      )
    }
  }

  const handle = await persistence.create(session.header, { inheritedEventCount: 0 })
  try {
    await handle.append(session.snapshotEvents())
  } finally {
    await handle.close()
  }

  let attach: AttachResult = { attached: false }
  if (options.attach !== false) {
    attach = await attachToWorkspace(ctx, header)
    if (attach.attached === false && attach.reason !== undefined) warnings.push(attach.reason)
  }

  return {
    sessionId: header.id,
    eventCount: events.length,
    attached: attach.attached,
    workspace: attach.workspace,
    warnings,
  }
}

/**
 * Rewrite every attachment reference in `events` through `idMap`.
 *
 * Import writes the bytes back through the attachment store, which may hand out
 * a fresh `attachmentId` (content-addressed in practice, but not by contract).
 * Any event citing the old id is updated in place so the replayed session points
 * at bytes that exist on this machine.
 *
 * @param events - parsed event objects (mutated in place).
 * @param idMap - `Map<oldAttachmentId, newAttachmentId>`.
 * @returns the same `events` array.
 */
export function rewriteAttachmentRefs<T extends readonly unknown[]>(events: T, idMap: Map<string, string>): T {
  if (idMap.size === 0) return events
  const seen = new WeakSet<object>()
  const walk = (value: any): void => {
    if (value === null || typeof value !== 'object') return
    if (seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) walk(item)
      return
    }
    if (typeof value.attachmentId === 'string' && idMap.has(value.attachmentId)) {
      value.attachmentId = idMap.get(value.attachmentId)
    }
    for (const key of Object.keys(value)) walk(value[key])
  }
  for (const event of events) walk(event)
  return events
}

/**
 * Write the assets of an exported ZIP back into the host attachment store.
 *
 * @param ctx - host context.
 * @param entries - `Map<path, Buffer>` from `readZip`.
 * @param manifest - the parsed `assets.json` array.
 * @returns `{ idMap, imported, skipped }`.
 */
export async function importZipAssets(
  ctx: HostContext,
  entries: Map<string, Buffer>,
  manifest: unknown,
): Promise<{ idMap: Map<string, string>; imported: number; skipped: number }> {
  const store: any = ctx.get('attachments')
  const idMap = new Map<string, string>()
  let imported = 0
  let skipped = 0
  for (const item of Array.isArray(manifest) ? manifest : []) {
    if (item === null || typeof item !== 'object') continue
    const bytes = entries.get(String(item.path ?? ''))
    if (bytes === undefined) {
      skipped += 1
      continue
    }
    const mediaType = typeof item.mediaType === 'string' ? item.mediaType : ''
    const name = typeof item.name === 'string' && item.name !== '' ? item.name : undefined
    // Mirror the store's own image/file decision: its advertised media types win,
    // otherwise the declared type family is the only signal.
    const imageTypes: string[] | null =
      store && store.imageLimits && Array.isArray(store.imageLimits.mediaTypes) ? store.imageLimits.mediaTypes : null
    const asImage =
      mediaType !== '' &&
      typeof store?.saveImage === 'function' &&
      (imageTypes === null ? mediaType.startsWith('image/') : imageTypes.includes(mediaType))
    try {
      let ref: any
      if (asImage) {
        ref = await store.saveImage(name === undefined ? { data: bytes, mediaType } : { data: bytes, mediaType, name })
      } else if (typeof store?.saveFile === 'function') {
        ref = await store.saveFile(name === undefined ? { data: bytes } : { data: bytes, name })
      }
      if (
        ref !== undefined &&
        ref !== null &&
        typeof ref.attachmentId === 'string' &&
        typeof item.attachmentId === 'string' &&
        item.attachmentId !== ''
      ) {
        idMap.set(item.attachmentId, ref.attachmentId)
        imported += 1
      } else {
        skipped += 1
      }
    } catch {
      // A refused upload (size, media type, unwritable root) leaves the image
      // unresolved rather than aborting the whole import.
      skipped += 1
    }
  }
  return { idMap, imported, skipped }
}
