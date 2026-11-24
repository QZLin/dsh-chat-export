// dsh-chat-export - the shared domain model.
//
// Everything below is a plain data shape: no behaviour, no imports from the
// host, and nothing that only one module needs. Keeping them in one place is
// what lets the renderers, the importers, and the routes agree about a
// transcript without importing each other.
//
// One deliberate loosening: the raw event payloads (`SessionEvent.data`) stay
// `Record<string, unknown>`-with-`any` values rather than a declared schema.
// They are a third-party, versioned log format - fields appear, vanish, and
// change shape between harness releases - so each reader narrows the field it
// actually uses (`typeof data.turn === 'number'`) instead of trusting a type
// that would go stale silently. Everything this plugin produces from them IS
// fully typed: the transcript model below.

import type { ExportOptions, Format, ImageMode, Scope } from './options.js'

/** Session ids are stored with and without the `session-` prefix. */
export type SessionId = string

/**
 * One raw session event, as the store serves it.
 *
 * Only the envelope is declared: `seq` and `time` are what ordering and stamps
 * need, and `type` decides which branch reads `data`.
 */
export interface SessionEvent {
  type: string
  seq?: number
  time?: number
  /** `append`, or a `{op: 'replace', startSeq, endSeq}` surface operation. */
  surfaceOp?: unknown
  data?: Record<string, any>
}

/**
 * One event on its way into a session seed.
 *
 * The importer builds these itself, and the store wants two extra fields on
 * them: the surface operation that puts the event in the model context, and the
 * seqs of the `tool/call` events a result answers.
 */
export interface SeedEvent extends SessionEvent {
  /** Seqs of the tool calls this event is the result of. */
  sourceEventSeqs?: number[]
}

/** The header line of a session log, or of a synthesized import. */
export interface SessionHeader {
  id?: string
  version?: number
  cwd?: string
  createdAt?: number
  updatedAt?: number
  parentSession?: string
  origin?: string
  delegationDepth?: number
  agentPreset?: string
  title?: string
  [key: string]: unknown
}

/** One attachment reference as the events carry it. */
export interface AttachmentRef {
  attachmentId?: string
  name?: string
  mediaType?: string
  bytes?: number
  width?: number
  height?: number
  [key: string]: unknown
}

/** The accumulators an export fills while it walks a log. */
export interface AttachmentSink {
  images: Map<string, AttachmentRef>
  files: Map<string, AttachmentRef>
}

/** One renderable piece of a message. */
export type MessagePart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'image'; ref: AttachmentRef }
  | { type: 'file'; ref: AttachmentRef }

/** A tool result after truncation. */
export interface ToolResult {
  text: string
  truncated: boolean
  totalChars: number
  totalLines: number
  isError: boolean
  errorName: string
  images: AttachmentRef[]
}

/** One token accounting record, as an assistant message reports it. */
export interface StepUsage {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  totalTokens?: number
}

/** The usage table of a whole session. */
export interface SessionUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  reportedSteps: number
}

/** What one transcript contains, by kind. */
export interface TranscriptCounts {
  turns: number
  steps: number
  userMessages: number
  humanMessages: number
  injectedMessages: number
  /** Assistant rows actually rendered. */
  assistantMessages: number
  /** Every assistant step in the log, including steps with nothing to render. */
  assistantSteps: number
  toolCalls: number
  reasoningBlocks: number
  images: number
  files: number
  systems: number
  notes: number
}

/** A turn heading. */
export interface TurnEntry {
  kind: 'turn'
  index: number | null
  at: number
  seq: number | undefined
  startSeq: number | undefined
  endSeq: number | null
  durationMs: number | null
  reason: string | null
}

/** A one-line remark about the log itself (retry, compaction, ...). */
export interface NoteEntry {
  kind: 'note'
  at: number
  seq: number | undefined
  text: string
  level: 'info' | 'warn'
}

/** A user (or injected) message. */
export interface UserEntry {
  kind: 'user'
  at: number
  seq: number | undefined
  id: string | undefined
  human: boolean
  sourceKind: string
  origin: string
  turn: number | null
  parts: MessagePart[]
}

/** An assistant message. */
export interface AssistantEntry {
  kind: 'assistant'
  at: number
  seq: number | undefined
  turn: number | null
  step: number | null
  model: string
  usage: StepUsage | null
  interrupted: boolean
  latencyMs: number | null
  parts: MessagePart[]
}

/** One tool call, with its result once it has one. */
export interface ToolEntry {
  kind: 'tool'
  at: number
  seq: number | undefined
  callId: string
  name: string
  arguments: string
  turn: number | null
  step: number | null
  result: ToolResult | null
  durationMs: number | null
  synthetic: boolean
}

/** The system prompt in force for one step. */
export interface SystemEntry {
  kind: 'system'
  at: number
  seq: number | undefined
  turn: number | null
  step: number | null
  text: string
}

/** Anything a renderer walks, in seq order. */
export type TranscriptEntry = TurnEntry | NoteEntry | UserEntry | AssistantEntry | ToolEntry | SystemEntry

/** The header block of a rendered document. */
export interface TranscriptMeta {
  sessionId: string
  title: string
  cwd: string
  version: number
  agentPreset: string
  createdAt: number
  updatedAt: number
  models: string[]
  usage: SessionUsage
  counts: TranscriptCounts
  scope: Scope
  options: ExportOptions
}

/** One session, reduced to what a renderer needs. */
export interface Transcript {
  meta: TranscriptMeta
  entries: TranscriptEntry[]
}

/** One subagent conversation, ready to render. */
export interface SubagentTranscript {
  header: SessionHeader
  events: SessionEvent[]
  title: string
  depth: number
}

// ---------------------------------------------------------------------------
// The turn shape every importer produces.
//
// A Chatbox export, a Markdown transcript, a DeepSeek archive, and the
// composer's hand-written dialogue all reduce to the same thing before they
// become events: turns of labelled blocks. Keeping this shape shared is what
// lets one emitter own the event grammar.
// ---------------------------------------------------------------------------

/** One labelled block inside a turn. */
export interface DialogueBlock {
  /** The speaking side, as the readers spell it: `用户` or `助手`. */
  label: string
  text: string
  /** The reasoning that preceded this answer; empty for user blocks. */
  reasoning: string
}

/** One turn: a user block and whatever answered it. */
export interface DialogueTurn {
  index: number
  blocks: DialogueBlock[]
}

/** A file (or a composer draft) that parsed into turns. */
export interface DialogueDocument {
  title: string
  turns: DialogueTurn[]
}

/** One message as the readers and the composer hand it over. */
export interface DialogueMessage {
  role: 'user' | 'assistant'
  text: string
  reasoning?: string
}


/** One produced artifact: bytes plus everything a route wants to say about it. */
export interface ExportArtifact {
  format: Format
  baseName: string
  filename: string
  contentType: string
  buffer: Buffer
  /** The same content as named files, so a ZIP bundle and a single file agree. */
  files: Array<{ path: string; data: string | Uint8Array }>
  transcript: Transcript
  missingImages: AttachmentRef[]
  mode: Exclude<ImageMode, 'auto'>
}

/** How one export ended up being written. */
export interface SaveResult {
  ok: true
  path: string
  operation: string
  bytes: number
  format: Format
  filename: string
  /** Set when the requested directory could not host the file and was replaced. */
  adjustedTo?: string
}

// ---------------------------------------------------------------------------
// The host surface this plugin uses.
//
// Nothing here is imported from `@deepseek-ai/*`: every service is resolved
// through the cordis context at call time, so these are the minimum shapes the
// plugin actually calls. Each is narrow on purpose - a service that gains a
// method elsewhere does not have to be added here, and a host that lacks one
// shows up as `undefined` rather than as a type error.
// ---------------------------------------------------------------------------

/** One `ctx.fs` target handle. */
export interface FsTarget {
  targetKey?: string
  displayPath?: string
  version?: unknown
}

/** What one call to an export needs from `ctx.fs`. */
export interface FsService {
  resolve(path: string, options?: { signal?: AbortSignal }): Promise<FsTarget>
  stat?(target: FsTarget, signal?: AbortSignal): Promise<{ version?: unknown } | undefined>
  writeText?(target: FsTarget, content: string, intent: unknown, signal?: AbortSignal, sandboxPolicy?: unknown): Promise<void>
  readText?(target: FsTarget, signal?: AbortSignal): Promise<string>
}

/** The open handle `sessionPersistence.open(id, 'read')` returns. */
export interface SessionReadHandle {
  header: SessionHeader | undefined
  read(from: number, to: number | undefined, options: { signal?: AbortSignal }): Promise<{ events: SessionEvent[] }>
  close(): Promise<void> | void
}

/** One session snapshot, as the query engine reports it. */
export interface SessionSnapshot {
  session?: SessionHeader
  events?: SessionEvent[]
}

/** The services one export resolves from the host context. */
export interface ExportServices {
  persistence?: {
    open?(id: string, mode: 'read', options: { signal?: AbortSignal }): Promise<SessionReadHandle>
    list?(options: Record<string, unknown>): Promise<Array<{ header?: SessionHeader }>>
  }
  query?: {
    readSession?(id: string): Promise<SessionSnapshot | undefined>
    readSurface?(id: string): Promise<SessionSnapshot | undefined>
    readTitle?(id: string, signal?: AbortSignal): Promise<{ title?: string } | undefined>
    listSessions?(): Promise<Array<{ header?: SessionHeader }>>
  }
  attachments?: {
    readImage?(ref: AttachmentRef, signal?: AbortSignal): Promise<{ data?: Uint8Array } | undefined>
    readFileStream?(ref: AttachmentRef, signal?: AbortSignal): AsyncIterable<Uint8Array>
    saveImage?(input: { data: Uint8Array; mediaType?: string; name?: string }): Promise<AttachmentRef | null | undefined>
  }
  fs?: FsService
  sessions?: { get(id: string): unknown }
  sandboxPolicy?: { resolve(request: { session?: unknown }): unknown }
}

/** One session log, from whichever reader produced it. */
export interface SessionLog {
  header: SessionHeader | undefined
  events: SessionEvent[]
  /** Which reader answered: `persistence` / `sessionQuery` / `surface` / `artifact`. */
  source: string
}

/** What the command registry hands one command handler. */
export interface CommandInvocation {
  /** Exact text after the command name, including its separator space. */
  rawInput?: string
  agent?: {
    session?: { id?: string }
    sessionId?: string
    id?: string
  }
}

/** What a command handler returns. */
export interface CommandResult {
  kind: 'success' | 'error'
  text: string
}

/** A command as `ctx.commands.register` takes it. */
export interface CommandDefinition {
  name: string
  description?: string
  input?: { hint?: string }
  handler: (invocation: CommandInvocation) => CommandResult | Promise<CommandResult>
}

/** One authenticated route as `ctx.connection.fetch.register` takes it. */
export interface FetchRoute {
  path: string
  methods: string[]
  requestBody?: string
  fetch: (request: Request) => Promise<Response> | Response
}

/**
 * The cordis context, as far as this plugin reads it.
 *
 * `get` is intentionally `any`: it is the host's service locator, and typing
 * every service the harness may or may not mount would couple the plugin to one
 * harness version. Callers narrow what they get (see `exportServices`).
 */
export interface HostContext {
  get(service: string): any
  effect(setup: () => void | (() => void), label?: string): void
  commands: { register(definition: CommandDefinition): () => void }
  workspaceRegistry?: { list(): Array<{ id?: string; path?: string; title?: string }> }
  connection?: { fetch: { register(route: FetchRoute): () => void } }
}

