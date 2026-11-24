// dsh-chat-export - host half.
//
// One human command and four authenticated JSON/binary routes:
//
//   POST /api/dsh-chat-export.export   -> the artifact (download)
//   GET  /api/dsh-chat-export.pending  -> the request the last command line parsed to
//   POST /api/dsh-chat-export.save     -> write a text artifact into a directory
//   GET  /api/dsh-chat-export.preview  -> a Markdown excerpt for the dialog
//
// The routes go through `ctx.connection.fetch` rather than a raw `webServer`
// route so they inherit the connection service's authentication and its
// host/origin fence for free. The module imports nothing from the DSH SDK:
// `commands`, `connection`, `fs`, and the session services are all resolved
// through the cordis context at call time, so the plugin loads on any profile
// and reports a clear failure instead of breaking the boot when one is absent.
import { posix, win32 } from 'node:path'
import {
  API_PREFIX,
  COMMAND_HINT,
  contentDisposition,
  isTextFormat,
  defaultOptions,
  exportFilename,
  optionsFromQuery,
  optionsToQuery,
  parseCommandInput,
  PLUGIN_ID,
  tokenize,
} from './options.js'
import type { ExportOptions, Format } from './options.js'
import { produceExport, dataUri } from './export.js'
import {
  exportServices,
  readFileBytes,
  readImageBytes,
  readSessionLog,
  readSessionTitle,
  sessionSandboxMode,
  writeTextFile,
} from './sources.js'
import type { ExportServices } from './types.js'
import { parseLogArtifact } from './log.js'
import {
  ImportError,
  createImportedSession,
  eventsFromDialogue,
  eventsFromMarkdown,
  importZipAssets,
  newSessionId,
  planImport,
  rewriteAttachmentRefs,
} from './import.js'
import { looksLikeChatboxJson } from './chatbox.js'
import { loadSubagents } from './subagents.js'
import {
  convertDeepseekSession,
  fileEntriesOf,
  looksLikeDeepseekExport,
  rankSessions,
  readDeepseekExport,
} from './deepseek.js'
import { readZip } from './zip.js'
import type {
  CommandInvocation,
  CommandResult,
  ExportArtifact,
  HostContext,
  SaveResult,
  SessionEvent,
  SessionHeader,
  SessionLog,
} from './types.js'

/** Cordis plugin name. */
export const name = PLUGIN_ID

/** Both services are required: without them the plugin has nothing to register. */
// `workspaceRegistry` is listed so the service is actually composed into this
// plugin's context: without the declaration the lookup came back empty and the
// composer's workspace picker had nothing to offer, while imports silently fell
// back to "not attached".
export const inject = ['commands', 'connection', 'workspaceRegistry']

/** How long a command-parsed request stays available to the browser half. */
const PENDING_TTL_MS = 5 * 60 * 1000

/** Preview bodies are capped so opening the dialog cannot pull a huge document. */
const DEFAULT_PREVIEW_CHARS = 120_000

/** One pending command request, waiting for the browser half to pick it up. */
interface PendingRequest {
  options: ExportOptions
  save: string | null
  at: number
}

/** The plugin's mutable state for one host instance. */
interface PluginState {
  pending: Map<string, PendingRequest>
}

/** One request, after the query string and any pending command are merged. */
interface ResolvedRequest {
  sessionId: string
  options: ExportOptions
  save: string | null
}

/** Plugin configuration. */
export interface PluginConfig {
  /** Directory a bare `--save` writes into, relative to the session working directory. */
  defaultSaveDir: string
  /** Character cap on a preview body. */
  previewChars: number
}

/** Default configuration. */
const DEFAULT_CONFIG: PluginConfig = {
  defaultSaveDir: 'dsh-chat-exports',
  previewChars: DEFAULT_PREVIEW_CHARS,
}

/** Every shape of request failure this plugin reports. */
class ExportError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ExportError'
    this.status = status
    this.code = code
  }
}

/** A JSON response. */
function json(body: unknown, status = 200): Response {
  return new Response(`${JSON.stringify(body, null, 2)}\n`, {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/** A plain-text failure response. */
function fail(status: number, code: string, message: string): Response {
  return json({ ok: false, code, error: message }, status)
}

/** Validate a session id shape before it reaches any service. */
function requireSessionId(value: string | null | undefined): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ExportError(400, 'invalid', 'sessionId is required')
  }
  const trimmed = value.trim()
  if (!/^(session-)?[0-9a-fA-F-]{8,64}$/u.test(trimmed)) {
    throw new ExportError(400, 'invalid', 'sessionId is not a valid session identifier')
  }
  return trimmed
}

/** Read the JSON body of a POST request. */
async function readJsonBody(request: Request): Promise<Record<string, any>> {
  try {
    const text = await request.text()
    if (text.trim() === '') return {}
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ExportError(400, 'invalid', 'the request body must be a JSON object')
    }
    return parsed
  } catch (error) {
    if (error instanceof ExportError) throw error
    throw new ExportError(400, 'invalid', 'the request body is not valid JSON')
  }
}

/**
 * Resolve the effective request from query parameters and any pending command.
 * @param ctx - host context.
 * @param state - the plugin's mutable state.
 * @param searchParams - the request query.
 * @returns `{ sessionId, options, save }`.
 */
function resolveRequest(state: PluginState, searchParams: URLSearchParams): ResolvedRequest {
  const sessionId = requireSessionId(searchParams.get('sessionId'))
  const fromQuery = optionsFromQuery(searchParams)
  if (fromQuery.errors.length > 0) throw new ExportError(400, 'invalid', fromQuery.errors.join('; '))

  let options = fromQuery.options
  let save = fromQuery.save

  if (searchParams.get('usePending') === '1') {
    const pending = takePending(state, sessionId)
    if (pending === undefined) {
      throw new ExportError(409, 'no-pending', 'the export request expired; run the command again')
    }
    // The query wins where it is explicit, so the browser can still narrow a
    // pending request (for example by forcing a format from the dialog).
    options = { ...pending.options, ...explicitKeys(searchParams, fromQuery.options) }
    if (fromQuery.save === null) save = pending.save
  }

  return { sessionId, options, save }
}

/** The option keys the query actually set, so defaults never override a pending request. */
function explicitKeys(searchParams: URLSearchParams, parsed: ExportOptions): Partial<ExportOptions> {
  const keys = new Set<keyof ExportOptions>(['format'])
  // Every option a request can carry, not just the ones with a command flag:
  // the dialog's form must be able to narrow a pending request (and itself).
  const optional: Array<keyof ExportOptions> = [
    'userInput',
    'modelOutput',
    'thinking',
    'tools',
    'system',
    'injected',
    'timestamps',
    'usage',
    'scope',
    'images',
    'toolResultLimit',
    'subagents',
    'withLog',
  ]
  for (const key of optional) {
    if (searchParams.get(key) !== null) keys.add(key)
  }
  const out: Partial<ExportOptions> = {}
  for (const key of keys) out[key] = parsed[key] as never
  return out
}

/** Remember the request a command line parsed to, for the browser half to pick up. */
function putPending(state: PluginState, sessionId: string, request: { options: ExportOptions; save: string | null }): void {
  state.pending.set(sessionId, { ...request, at: Date.now() })
  sweepPending(state)
}

/** Take (and consume) a pending request. */
function takePending(state: PluginState, sessionId: string): PendingRequest | undefined {
  const entry = state.pending.get(sessionId)
  if (entry === undefined) return undefined
  state.pending.delete(sessionId)
  if (Date.now() - entry.at > PENDING_TTL_MS) return undefined
  return entry
}

/** Drop expired pending requests. */
function sweepPending(state: PluginState): void {
  const now = Date.now()
  for (const [key, entry] of state.pending) {
    if (now - entry.at > PENDING_TTL_MS) state.pending.delete(key)
  }
}

/**
 * Build one export artifact for a request.
 * @param ctx - host context.
 * @param resolved - `{ sessionId, options, save }`.
 * @param signal - request cancellation.
 * @returns `{ artifact, log }`.
 */
async function buildArtifact(
  ctx: HostContext,
  resolved: ResolvedRequest,
  signal: AbortSignal | undefined,
): Promise<{ artifact: ExportArtifact; log: SessionLog }> {
  const services = exportServices(ctx)
  const log = await readSessionLog(services, resolved.sessionId, signal)
  if (log === undefined) throw new ExportError(404, 'session-not-found', 'no stored log was found for this session')

  const title = await readSessionTitle(services, resolved.sessionId, log.events, signal)
  // Subagent conversations live in their own session files, so they have to be
  // found and read separately; the parent log only knows they were delegated.
  const subagents =
    resolved.options.subagents === false ? [] : await loadSubagents(ctx, services, resolved.sessionId, signal)
  const artifact = await produceExport({
    header: log.header,
    events: log.events,
    title,
    subagents,
    options: resolved.options,
    loadImage: (ref) => readImageBytes(services, ref, signal),
    loadFile: (ref) => readFileBytes(services, ref, signal),
  })
  return { artifact, log }
}

/** Absolute target directory for a save request, plus any adjustment made to it. */
function resolveSaveDirectory(
  save: string | null,
  log: SessionLog,
  config: PluginConfig,
): { directory: string; adjusted: boolean } {
  const base = typeof save === 'string' && save !== '' ? save : config.defaultSaveDir
  const directory = (posix.isAbsolute(base) || win32.isAbsolute(base)) ? base : relativeToSession(base, log)
  // A Windows volume root cannot host the write itself: the host's atomic write
  // calls `mkdir(dirname, { recursive: true })` first, and Node returns EPERM for
  // a drive root even when it exists (`mkdir('X:\\')`, `mkdir('C:\\')`), which
  // surfaces as "permission denied" for a directory the user can demonstrably
  // write to. A subdirectory is fine, so a root becomes `<root>\dsh-chat-exports`.
  if (!isWindowsRoot(directory)) return { directory, adjusted: false }
  return { directory: win32.join(directory, config.defaultSaveDir), adjusted: true }
}

/**
 * Whether a path is a Windows volume root: `X:\`, `X:/`, or a UNC share root.
 *
 * Detected by shape, not by `process.platform`, so the rule is deterministic and
 * testable on any machine: a drive-letter path only means anything on Windows.
 *
 * @param path - the candidate directory.
 * @returns true for `X:\` / `X:/` / `\\server\share\`.
 */
export function isWindowsRoot(path: string): boolean {
  if (/^[A-Za-z]:[\\/]*$/u.test(path)) return true
  const unc = /^\\\\[^\\/]+[\\/][^\\/]+[\\/]*$/u.test(path)
  return unc
}

/** Resolve a relative save directory against the session's own working directory. */
function relativeToSession(base: string, log: SessionLog): string {
  const cwd =
    log.header !== undefined && typeof log.header.cwd === 'string' && log.header.cwd !== ''
      ? log.header.cwd
      : process.cwd()
  const paths = /^[A-Za-z]:[\\/]|^\\\\/u.test(cwd) ? win32 : posix
  return paths.join(cwd, base)
}

/**
 * Write the text artifact of one export into a directory.
 *
 * Only text formats can be saved: the host's `ctx.fs` exposes a text write and
 * no binary write, and routing around it with `node:fs` would ignore the
 * sandbox policy the session is running under. A ZIP therefore stays a
 * download, which is reported as such rather than silently producing nothing.
 */
async function saveArtifact(
  services: ExportServices,
  resolved: ResolvedRequest,
  artifact: ExportArtifact,
  log: SessionLog,
  config: PluginConfig,
  signal: AbortSignal | undefined,
): Promise<SaveResult> {
  if (!isTextFormat(artifact.format)) {
    throw new ExportError(
      400,
      'unsupported-save',
      '保存到目录只支持 Markdown / HTML / 纯文本；ZIP 请用浏览器下载（宿主 ctx.fs 没有二进制写入）',
    )
  }
  const { directory, adjusted } = resolveSaveDirectory(resolved.save, log, config)
  const filename = exportFilename(artifact.format, artifact.transcript.meta.title, artifact.transcript.meta.createdAt)
  const paths = /^[A-Za-z]:[\\/]|^\\\\/u.test(directory) ? win32 : posix
  const path = paths.join(directory, filename)
  const text = artifact.buffer.toString('utf8')
  const written = await writeTextFile(services, path, text, signal, {
    sessionId: resolved.sessionId,
    mode: sessionSandboxMode(log.events),
  })
  return {
    ok: true,
    path: written.path,
    operation: written.operation,
    bytes: Buffer.byteLength(text),
    format: artifact.format,
    filename,
    // Say so rather than let the file quietly land somewhere the user did not type.
    ...(adjusted ? { adjustedTo: directory } : {}),
  }
}

/** Parse one `/export-chat` line. */
function parseCommand(invocation: CommandInvocation) {
  const parsed = parseCommandInput(invocation.rawInput ?? '')
  return parsed
}

/** How each format is named in the command's confirmation line. */
const FORMAT_LABELS: Record<Format, string> = {
  md: 'Markdown',
  html: 'HTML',
  zip: 'ZIP',
  txt: '纯文本',
  log: '会话日志',
}

/** Human-facing help for the import command. */
const IMPORT_HINT = '<文件路径> [--cwd=目录] [--title=标题] [--md|--log] [--dry]'

/** One parsed `/import-session` line. */
export interface ParsedImportInput {
  path?: string
  cwd?: string
  title?: string
  kind?: 'markdown' | 'log'
  dryRun: boolean
  errors: string[]
}

/**
 * Parse one `/import-session` line.
 *
 * The grammar is deliberately smaller than the export one: a path, an optional
 * working directory, an optional title, a forced source kind, and a dry run.
 *
 * @param rawInput - exact text after the command name.
 * @returns `{ path, cwd, title, kind, dryRun, errors }`.
 */
export function parseImportInput(rawInput: string | undefined): ParsedImportInput {
  const errors: string[] = []
  let path: string | undefined
  let cwd: string | undefined
  let title: string | undefined
  let kind: 'markdown' | 'log' | undefined
  let dryRun = false

  for (const token of tokenize(rawInput ?? '')) {
    if (token.startsWith('--')) {
      const body = token.slice(2)
      const eq = body.indexOf('=')
      const name = eq === -1 ? body : body.slice(0, eq)
      const value = eq === -1 ? undefined : body.slice(eq + 1)
      if (name === 'cwd') {
        if (value === undefined || value === '') errors.push('--cwd 需要一个绝对路径')
        else cwd = value
        continue
      }
      if (name === 'title') {
        if (value === undefined || value === '') errors.push('--title 需要一个标题')
        else title = value
        continue
      }
      if (name === 'md' || name === 'markdown') {
        kind = 'markdown'
        continue
      }
      if (name === 'log' || name === 'jsonl') {
        kind = 'log'
        continue
      }
      if (name === 'dry' || name === 'dry-run') {
        dryRun = true
        continue
      }
      errors.push(`未知选项 --${name}`)
      continue
    }
    if (path === undefined) path = token
    else errors.push(`多余参数 "${token}"`)
  }

  return { path, cwd, title, kind, dryRun, errors }
}

/** Which reader a file needs, from its extension and then its first character. */
export function detectImportKind(
  path: string | undefined,
  text: string,
  forced: 'markdown' | 'log' | undefined,
): 'markdown' | 'log' {
  if (forced === 'log' || forced === 'markdown') return forced
  const lower = String(path ?? '').toLowerCase()
  if (lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.txt')) return 'markdown'
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'markdown'
  // A Chatbox backup is a dialogue, not a session log, even though it is JSON.
  // The shape decides, because `.json` is also the log's extension.
  if (looksLikeChatboxJson(text)) return 'markdown'
  if (lower.endsWith('.jsonl') || lower.endsWith('.json') || lower.endsWith('.ndjson')) return 'log'
  const head = String(text ?? '').trimStart().slice(0, 1)
  return head === '{' || head === '[' ? 'log' : 'markdown'
}

/** Read one import source through the sandbox-aware `ctx.fs`. */
async function readImportFile(ctx: HostContext, path: string, signal?: AbortSignal): Promise<string> {
  const fs = ctx.get('fs')
  if (fs === undefined || typeof fs.resolve !== 'function' || typeof fs.readText !== 'function') {
    throw new ImportError('no-fs', '宿主没有挂载 fs 服务，无法读取文件；请改用导入接口直接上传内容', 503)
  }
  const target = await fs.resolve(path, { signal })
  return fs.readText(target, signal)
}

/** What one import reports back. */
export interface ImportSummary {
  ok: true
  dryRun: boolean
  kind: string
  sessionId: string | undefined
  title: string
  eventCount: number
  warnings: string[]
  attached?: boolean
  turns?: number
  messages?: number
  workspace?: string
  [key: string]: unknown
}

/**
 * Turn one text payload into a session.
 *
 * @param ctx - host context.
 * @param request - `{ text, path?, kind?, cwd?, title?, dryRun?, attach?, signal? }`.
 * @returns a JSON-ready summary.
 */
export async function runImport(
  ctx: HostContext,
  request: {
    text?: string
    path?: string
    kind?: 'markdown' | 'log'
    cwd?: string
    title?: string
    dryRun?: boolean
    attach?: boolean
    signal?: AbortSignal
  },
): Promise<ImportSummary> {
  const text = String(request.text ?? '')
  if (text.trim() === '') throw new ImportError('empty', '没有可导入的内容')
  const kind = detectImportKind(request.path, text, request.kind)
  const now = Date.now()

  const parsed =
    kind === 'markdown'
      ? ((): { header: SessionHeader; events: SessionEvent[]; title: string; warnings: string[] } => {
          const built = eventsFromMarkdown(text, { now })
          return { header: {}, events: built.events, title: built.title, warnings: built.warnings }
        })()
      : parseLogArtifact(text)

  // An explicit --cwd wins. Otherwise the session keeps the directory it was
  // recorded in, which is what makes a self-import land back where it belongs;
  // a log from another machine can override it with --cwd.
  const recorded =
    typeof parsed.header?.cwd === 'string' && parsed.header.cwd.startsWith('/') ? parsed.header.cwd : undefined
  const cwd = request.cwd ?? recorded
  const plan = planImport(parsed, {
    cwd,
    title: request.title ?? parsed.title,
    now,
  })
  if (request.cwd === undefined && recorded !== undefined) {
    plan.warnings.push(`工作目录沿用原会话记录：${recorded}（不存在请用 --cwd= 指定）`)
  }

  const summary = {
    kind,
    sessionId: plan.header.id,
    title: plan.title,
    eventCount: plan.events.length,
    warnings: plan.warnings,
  }
  if (request.dryRun === true) return { ok: true, dryRun: true, ...summary }

  const created = await createImportedSession(ctx, plan, { signal: request.signal, attach: request.attach })
  return { ok: true, dryRun: false, ...summary, attached: created.attached }
}

/**
 * Create a session out of messages the user typed into the composer.
 *
 * Same landing as an import - a real, continuable session in a workspace - but
 * the content never existed as a file. An empty draft is refused rather than
 * creating an empty session, and a message with no body is skipped so a stray
 * blank box does not become an empty bubble in the transcript.
 *
 * @param ctx - host context.
 * @param request - `{ messages, title?, cwd?, dryRun? }`.
 * @returns a JSON-ready summary.
 */
export async function runCompose(
  ctx: HostContext,
  request: {
    messages?: Array<{ role?: string; text?: unknown; reasoning?: unknown }>
    title?: string
    cwd?: string
    dryRun?: boolean
    signal?: AbortSignal
  },
): Promise<ImportSummary> {
  const now = Date.now()
  const raw = Array.isArray(request.messages) ? request.messages : []
  const messages = raw
    .map((message) => {
      const item: { role?: string; text?: unknown; reasoning?: unknown } =
        message !== null && typeof message === 'object' ? message : {}
      const role: 'user' | 'assistant' = item.role === 'user' ? 'user' : 'assistant'
      return {
        role,
        text: typeof item.text === 'string' ? item.text : '',
        // Only the model has a chain of thought; anything a client sends on a
        // user turn is discarded here rather than silently dropped later.
        reasoning: role === 'assistant' && typeof item.reasoning === 'string' ? item.reasoning : '',
      }
    })
    .filter((message) => message.text.trim() !== '')

  const title = typeof request.title === 'string' ? request.title.trim() : ''
  const built = eventsFromDialogue(messages, { now, title })
  const plan = planImport(
    { header: {}, events: built.events, title: built.title, warnings: built.warnings },
    { cwd: request.cwd, title: title === '' ? built.title : title, now },
  )

  const summary = {
    kind: 'compose',
    sessionId: plan.header.id,
    title: plan.title,
    eventCount: plan.events.length,
    turns: built.turns,
    messages: built.messages,
    warnings: plan.warnings,
  }
  if (request.dryRun === true) return { ok: true, dryRun: true, ...summary }

  const created = await createImportedSession(ctx, plan, { signal: request.signal, attach: true })
  return { ok: true, dryRun: false, ...summary, attached: created.attached, workspace: created.workspace }
}

/**
 * The workspaces this profile already knows about, for the composer's picker.
 *
 * @param ctx - host context.
 * @returns `{ ok, workspaces: [{ id, path }] }`.
 */
export function listWorkspaces(ctx: HostContext): {
  ok: true
  workspaces: Array<{ id: string; path: string; title: string }>
} {
  const registry = ctx.workspaceRegistry ?? ctx.get('workspaceRegistry')
  const all = registry !== undefined && typeof registry.list === 'function' ? registry.list() : []
  const workspaces = (Array.isArray(all) ? all : [])
    .map((workspace: any) => {
      const path = typeof workspace?.path === 'string' ? workspace.path : ''
      // The sidebar shows a workspace by its title ("Default Project"), not by
      // its directory, so the picker does the same and falls back to the path
      // only when the record has no title.
      const title = typeof workspace?.title === 'string' ? workspace.title.trim() : ''
      return { id: String(workspace?.id ?? ''), path, title: title === '' ? path : title }
    })
    .filter((workspace) => workspace.path !== '')
  return { ok: true, workspaces }
}

/** What one DeepSeek-archive import reports back. */
export interface DeepseekImportSummary extends ImportSummary {
  available: number
  sourceId: string
  files: number
  images: number
  imported: Array<Record<string, unknown>>
  failed: Array<{ id: string; reason: string }>
}

/**
 * Import one conversation out of a DeepSeek chat export.
 *
 * The archive holds every conversation the account had. This plugin creates one
 * session per import, so the newest conversation is taken unless the caller
 * names one; the rest are reported rather than silently dropped.
 *
 * @param ctx - host context.
 * @param request - `{ zip, cwd?, title?, sessionId?, dryRun?, attach?, signal? }`.
 * @param entries - the archive's entries.
 * @returns a JSON-ready summary.
 */
export async function runImportDeepseek(
  ctx: HostContext,
  request: {
    cwd?: string
    title?: string
    sessionId?: string
    limit?: number
    dryRun?: boolean
    attach?: boolean
    signal?: AbortSignal
  },
  entries: Map<string, Buffer>,
): Promise<DeepseekImportSummary> {
  const now = Date.now()
  let parsed
  try {
    parsed = readDeepseekExport(entries)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new ImportError('unreadable-archive', `这个 DeepSeek 导出读不了：${reason}`)
  }

  const ranked = rankSessions(parsed.index)
  if (ranked.length === 0) throw new ImportError('no-conversations', '这个 DeepSeek 导出里没有列出任何会话')

  const wanted = typeof request.sessionId === 'string' && request.sessionId !== '' ? request.sessionId : undefined
  if (wanted !== undefined && !ranked.some((row) => row.id === wanted)) {
    throw new ImportError('session-not-found', `这个导出里没有会话 ${wanted}`)
  }
  // One session per conversation. The default is the newest one, which is what
  // a single-file import means everywhere else in this plugin; `limit` widens
  // it to a batch, newest first.
  const limit = Number.isInteger(request.limit) && Number(request.limit) > 0 ? Number(request.limit) : 1
  const targets = wanted === undefined ? ranked.slice(0, limit) : ranked.filter((row) => row.id === wanted)

  const store: any = ctx.get('attachments')
  const imported: Array<Record<string, unknown>> = []
  const failed: Array<{ id: string; reason: string }> = []
  for (const target of targets) {
    const file = parsed.sessions.get(target.id)
    if (file === undefined) {
      failed.push({ id: target.id, reason: 'unreadable-archive' })
      continue
    }

    // Images live inside the archive, so they are stored before conversion and
    // handed over as refs; the converter itself stays pure.
    const files = fileEntriesOf(file)
    const images = new Map()
    let savedImages = 0
    if (request.dryRun !== true && store !== undefined && typeof store.saveImage === 'function') {
      for (const entry of files) {
        if (!entry.isImage || entry.exportPath === undefined) continue
        const bytes = entries.get(entry.exportPath)
        if (bytes === undefined) continue
        try {
          const ref = await store.saveImage({ data: bytes, mediaType: entry.mediaType, name: entry.name })
          if (ref !== undefined && ref !== null) {
            images.set(entry.id, ref)
            savedImages += 1
          }
        } catch {
          // A refused image still becomes a card, just without bytes.
        }
      }
    }

    let built
    try {
      built = convertDeepseekSession(file, { now, images })
    } catch (error) {
      failed.push({ id: target.id, reason: error instanceof Error ? error.message : String(error) })
      continue
    }

    const plan = planImport(
      { header: built.header, events: built.events, title: built.title, warnings: built.warnings },
      { cwd: request.cwd, title: request.title ?? built.title, now },
    )
    if (files.length > 0) {
      plan.warnings.push(
        request.dryRun === true
          ? `这份会话带 ${files.length} 个附件`
          : `附件 ${files.length} 个：图片写回 ${savedImages} 个，其余显示为无内容的文件卡片`,
      )
    }

    const summary = {
      sourceId: target.id,
      sessionId: plan.header.id,
      title: plan.title,
      eventCount: plan.events.length,
      files: files.length,
      images: savedImages,
      warnings: plan.warnings,
    }
    if (request.dryRun === true) {
      imported.push(summary)
      continue
    }
    const created = await createImportedSession(ctx, plan, { signal: request.signal, attach: request.attach })
    imported.push({ ...summary, attached: created.attached })
  }

  if (imported.length === 0) {
    const reason = failed[0]?.reason ?? 'unknown'
    throw new ImportError('no-messages', `会话 ${failed[0]?.id ?? ''} 无法导入：${reason}`)
  }

  const first = imported[0]
  const warnings = [...((first.warnings as string[] | undefined) ?? [])]
  if (ranked.length > imported.length) {
    warnings.push(
      `这个导出有 ${ranked.length} 个会话，导入了最新的 ${imported.length} 个；要换一个用 --session=<id>，要更多用 --limit=N`,
    )
  }
  if (failed.length > 0) warnings.push(`${failed.length} 个会话无法导入`)

  return {
    ok: true,
    dryRun: request.dryRun === true,
    kind: 'deepseek',
    // The first conversation keeps the flat fields, so a single-session import
    // reads exactly like every other import this plugin does.
    sessionId: first.sessionId as string,
    title: first.title as string,
    eventCount: first.eventCount as number,
    available: ranked.length,
    sourceId: first.sourceId as string,
    files: first.files as number,
    images: first.images as number,
    imported,
    failed,
    warnings,
  }
}

/**
 * Import a ZIP bundle: its `log.jsonl` seeds the session, and `assets.json`
 * names the images to write back into the attachment store.
 *
 * A dry run parses and plans but writes nothing, so it cannot tell you whether
 * an image will be refused; it reports how many it *would* restore.
 *
 * @param ctx - host context.
 * @param request - `{ zip, cwd?, title?, dryRun?, attach?, signal? }`.
 * @returns a JSON-ready summary.
 */
export async function runImportZip(
  ctx: HostContext,
  request: {
    zip?: Buffer | Uint8Array
    cwd?: string
    title?: string
    sessionId?: string
    limit?: number
    dryRun?: boolean
    attach?: boolean
    signal?: AbortSignal
  },
): Promise<ImportSummary> {
  const zip = Buffer.isBuffer(request.zip) ? request.zip : Buffer.from(request.zip ?? '')
  if (zip.length === 0) throw new ImportError('invalid', '没有收到 ZIP 内容')
  const entries = readZip(zip)
  // A DeepSeek chat export is a ZIP too, but it is a different protocol: it
  // carries a manifest and one file per conversation instead of a session log.
  if (looksLikeDeepseekExport(entries)) return runImportDeepseek(ctx, request, entries)
  const logName = [...entries.keys()].find((name) => name.toLowerCase().endsWith('.jsonl'))
  if (logName === undefined) {
    throw new ImportError('no-log', '这个 ZIP 里没有会话日志：导出时请附带日志（ZIP 的 withLog / --with-log）')
  }
  const logText = entries.get(logName)?.toString('utf8') ?? ''
  let manifest: any[] = []
  const manifestBytes = entries.get('assets.json')
  if (manifestBytes !== undefined) {
    try {
      const parsedManifest = JSON.parse(manifestBytes.toString('utf8'))
      if (Array.isArray(parsedManifest)) manifest = parsedManifest
    } catch {
      manifest = []
    }
  }

  const now = Date.now()
  const parsed = parseLogArtifact(logText)
  let assetInfo = { idMap: new Map<string, string>(), imported: 0, skipped: 0 }
  if (request.dryRun !== true && manifest.length > 0) {
    assetInfo = await importZipAssets(ctx, entries, manifest)
    rewriteAttachmentRefs(parsed.events, assetInfo.idMap)
  }

  const recorded =
    typeof parsed.header?.cwd === 'string' && parsed.header.cwd.startsWith('/') ? parsed.header.cwd : undefined
  const cwd = request.cwd ?? recorded
  const plan = planImport(parsed, { cwd, title: request.title ?? parsed.title, now })
  if (request.cwd === undefined && recorded !== undefined) {
    plan.warnings.push(`工作目录沿用原会话记录：${recorded}（不存在请用 --cwd= 指定）`)
  }
  if (manifest.length > 0) {
    plan.warnings.push(
      request.dryRun === true
        ? `将写回 ${manifest.length} 个图片资产`
        : `图片资产 ${manifest.length} 个：写回 ${assetInfo.imported} 个，跳过 ${assetInfo.skipped} 个`,
    )
  }

  const summary = {
    kind: 'log',
    sessionId: plan.header.id,
    title: plan.title,
    eventCount: plan.events.length,
    assets: manifest.length,
    warnings: plan.warnings,
  }
  if (request.dryRun === true) return { ok: true, dryRun: true, ...summary }
  const created = await createImportedSession(ctx, plan, { signal: request.signal, attach: request.attach })
  return { ok: true, dryRun: false, ...summary, attached: created.attached }
}

/**
 * Probe whether a seeded session may name a parent.
 *
 * `planImport` strips `parentSession` because an earlier version of this plugin
 * was told the host refuses a header pointing at a session that does not exist.
 * Nobody checked whether it accepts one when the parent DOES exist, and that
 * answer decides whether an imported subagent can be a real child session or
 * only a flat sibling. Both sessions here are created in memory only: no
 * persistence handle, no workspace attach, so nothing shows up in the sidebar.
 *
 * @param ctx - host context.
 * @returns `{ parent, child }`, each `{ ok, id?, error? }`.
 */
export async function probeSubagentHeader(ctx: HostContext): Promise<{
  parent: { ok: boolean; id?: string; error?: string }
  child: { ok: boolean; id?: string; header?: unknown; error?: string }
}> {
  const sessions: any = ctx.get('sessions')
  if (sessions === undefined || typeof sessions.create !== 'function') {
    return { parent: { ok: false, error: 'no-sessions' }, child: { ok: false, error: 'no-sessions' } }
  }
  const seed = [{ type: 'turn/start', seq: 0, time: Date.now(), data: { turn: 1 } }]
  const parentId = newSessionId()
  let parent: any
  try {
    parent = sessions.create(parentId, { seed, meta: { createdAt: Date.now() } })
  } catch (error) {
    return {
      parent: { ok: false, error: error instanceof Error ? error.message : String(error) },
      child: { ok: false, error: 'skipped: the parent could not be created' },
    }
  }
  const parentSessionId = parent?.header?.id ?? parentId
  const childId = newSessionId()
  try {
    const child = sessions.create(childId, {
      seed,
      meta: {
        createdAt: Date.now(),
        parentSession: parentSessionId,
        origin: 'subagent',
        delegationDepth: 1,
      },
    })
    return {
      parent: { ok: true, id: parentSessionId },
      child: { ok: true, id: child?.header?.id ?? childId, header: child?.header ?? null },
    }
  } catch (error) {
    return {
      parent: { ok: true, id: parentSessionId },
      child: { ok: false, error: error instanceof Error ? error.message : String(error) },
    }
  }
}

/** Install the plugin. */
export function apply(ctx: HostContext, config: Partial<PluginConfig> = {}): void {
  const settings: PluginConfig = { ...DEFAULT_CONFIG, ...(config !== null && typeof config === 'object' ? config : {}) }
  const state: PluginState = { pending: new Map() }

  ctx.effect(
    () =>
      ctx.commands.register({
        name: 'export-chat',
        description: '把当前会话导出成可读文字稿（纯文本 / Markdown / HTML / ZIP）',
        input: { hint: COMMAND_HINT },
        handler: (invocation: CommandInvocation): CommandResult => {
          const parsed = parseCommand(invocation)
          if (parsed.errors.length > 0) {
            return {
              kind: 'error',
              text: `导出参数有误：${parsed.errors.join('；')}\n用法：/export-chat ${COMMAND_HINT}`,
            }
          }
          const sessionId = sessionIdOfAgent(invocation)
          if (sessionId === undefined) {
            return { kind: 'error', text: '无法确定当前会话，请在会话里重新执行。' }
          }
          putPending(state, sessionId, { options: parsed.options, save: parsed.save })
          return {
            kind: 'success',
            text: `正在导出文字稿（${FORMAT_LABELS[parsed.options.format] ?? parsed.options.format}）…`,
          }
        },
      }),
    'dsh-chat-export: command',
  )

  ctx.effect(
    () =>
      ctx.commands.register({
        name: 'import-session',
        description: '把导出的会话日志（或 Markdown 文字稿）导入成一个新会话',
        input: { hint: IMPORT_HINT },
        handler: async (invocation: CommandInvocation): Promise<CommandResult> => {
          const parsed = parseImportInput(invocation.rawInput ?? '')
          if (parsed.errors.length > 0) {
            return {
              kind: 'error',
              text: `导入参数有误：${parsed.errors.join('；')}\n用法：/import-session ${IMPORT_HINT}`,
            }
          }
          if (parsed.path === undefined) {
            return { kind: 'error', text: `用法：/import-session ${IMPORT_HINT}` }
          }
          try {
            const text = await readImportFile(ctx, parsed.path)
            const result = await runImport(ctx, {
              text,
              path: parsed.path,
              kind: parsed.kind,
              cwd: parsed.cwd,
              title: parsed.title,
              dryRun: parsed.dryRun,
            })
            const lines = [
              result.dryRun ? '试运行：没有写入任何东西。' : `已导入 ${result.eventCount} 条事件。`,
              `新会话：${result.sessionId}`,
              `标题：${result.title}`,
            ]
            if (result.dryRun) lines.push('确认无误后去掉 --dry 再执行一次即可真正导入。')
            else if (result.attached === false) {
              lines.push('注意：没能挂到任何工作区，新会话不会出现在侧边栏，只能用 session id 打开。')
            } else if (typeof result.workspace === 'string' && result.workspace !== '') {
              lines.push(`已挂到工作区：${result.workspace}`)
            }
            if (result.warnings.length > 0) lines.push('', ...result.warnings.map((warning) => `· ${warning}`))
            return { kind: 'success', text: lines.join('\n') }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            return { kind: 'error', text: `导入失败：${message}` }
          }
        },
      }),
    'dsh-chat-export: import command',
  )

  ctx.effect(
    () =>
      ctx.commands.register({
        name: 'probe-subagent',
        description: '诊断：宿主是否接受带 parentSession 的种子会话',
        handler: async (): Promise<CommandResult> => {
          const result = await probeSubagentHeader(ctx)
          const line = (label: string, entry: { ok: boolean; id?: string; error?: string }): string =>
            `${label}: ${entry.ok ? `ok (${entry.id})` : `FAILED — ${entry.error}`}`
          return {
            kind: result.child.ok ? 'success' : 'error',
            text: [line('parent', result.parent), line('child', result.child)].join('\n'),
          }
        },
      }),
    'dsh-chat-export: probe command',
  )

  const connection = ctx.get('connection')
  if (connection === undefined || connection.fetch === undefined || typeof connection.fetch.register !== 'function') {
    throw new Error('dsh-chat-export: the connection service is required to serve the export routes')
  }

  connection.fetch.register({
    path: `${API_PREFIX}.export`,
    methods: ['POST', 'GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: async (request: Request): Promise<Response> => {
      try {
        const url = new URL(request.url)
        const resolved = resolveRequest(state, url.searchParams)
        const { artifact, log } = await buildArtifact(ctx, resolved, request.signal)

        if (resolved.save !== null) {
          const saved = await saveArtifact(exportServices(ctx), resolved, artifact, log, settings, request.signal)
          return json(saved)
        }

        const headers = {
          'content-type': artifact.contentType,
          'content-disposition': contentDisposition(artifact.filename),
          'content-length': String(artifact.buffer.length),
        }
        if (request.method === 'HEAD') return new Response(null, { headers })
        return new Response(new Uint8Array(artifact.buffer), { headers })
      } catch (error) {
        return errorResponse(error)
      }
    },
  })

  connection.fetch.register({
    path: `${API_PREFIX}.pending`,
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: async (request: Request): Promise<Response> => {
      try {
        const url = new URL(request.url)
        const sessionId = requireSessionId(url.searchParams.get('sessionId'))
        const entry = state.pending.get(sessionId)
        if (entry === undefined || Date.now() - entry.at > PENDING_TTL_MS) {
          return json({ ok: true, pending: false, options: defaultOptions(), save: null })
        }
        return json({
          ok: true,
          pending: true,
          options: entry.options,
          save: entry.save,
          query: [...optionsToQuery(entry.options, entry.save ?? undefined)].map(([key, value]) => [key, value]),
        })
      } catch (error) {
        return errorResponse(error)
      }
    },
  })

  connection.fetch.register({
    path: `${API_PREFIX}.save`,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request: Request): Promise<Response> => {
      try {
        const body = await readJsonBody(request)
        const sessionId = requireSessionId(body.sessionId)
        const parsed = optionsFromQuery(searchParamsOf(body.options))
        if (parsed.errors.length > 0) throw new ExportError(400, 'invalid', parsed.errors.join('; '))
        const save = typeof body.directory === 'string' && body.directory !== '' ? body.directory : ''
        const resolved: ResolvedRequest = { sessionId, options: parsed.options, save }
        const services = exportServices(ctx)
        const log = await readSessionLog(services, sessionId, request.signal)
        if (log === undefined) {
          throw new ExportError(404, 'session-not-found', 'no stored log was found for this session')
        }
        const title = await readSessionTitle(services, sessionId, log.events, request.signal)
        const artifact = await produceExport({
          header: log.header,
          events: log.events,
          title,
          options: resolved.options,
          loadImage: (ref) => readImageBytes(services, ref, request.signal),
          loadFile: (ref) => readFileBytes(services, ref, request.signal),
        })
        const saved = await saveArtifact(services, resolved, artifact, log, settings, request.signal)
        return json(saved)
      } catch (error) {
        return errorResponse(error)
      }
    },
  })

  connection.fetch.register({
    path: `${API_PREFIX}.preview`,
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: async (request: Request): Promise<Response> => {
      try {
        const url = new URL(request.url)
        const resolved = resolveRequest(state, url.searchParams)
        // Preview the document the export would actually produce. Plain text is
        // the case that matters: it is a verbatim dump with no header, so
        // previewing it as Markdown showed a title and a fact table the export
        // would never contain. The rendered formats and the archive fall back to
        // Markdown, which is the readable stand-in for each of them.
        const plain = resolved.options.format === 'txt'
        resolved.options = { ...resolved.options, format: plain ? 'txt' : 'md', images: 'none' }
        const { artifact } = await buildArtifact(ctx, resolved, request.signal)
        const limit = Math.max(200, Number(settings.previewChars) || DEFAULT_PREVIEW_CHARS)
        const full = artifact.buffer.toString('utf8')
        const truncated = full.length > limit
        const tail = plain ? `\n\n（预览已截断，完整内容请导出）\n` : `\n\n---\n\n_（预览已截断，完整内容请导出）_\n`
        const text = truncated ? `${full.slice(0, limit)}${tail}` : full
        const headers = {
          'content-type': plain ? 'text/plain; charset=utf-8' : 'text/markdown; charset=utf-8',
          'content-length': String(Buffer.byteLength(text)),
          'x-dsh-chat-export-truncated': truncated ? '1' : '0',
        }
        if (request.method === 'HEAD') return new Response(null, { headers })
        return new Response(text, { headers })
      } catch (error) {
        return errorResponse(error)
      }
    },
  })

  connection.fetch.register({
    path: `${API_PREFIX}.import`,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request: Request): Promise<Response> => {
      try {
        const body = await readJsonBody(request)
        const path = typeof body.path === 'string' && body.path !== '' ? body.path : undefined
        let text = typeof body.text === 'string' ? body.text : undefined
        if (text === undefined && path === undefined) {
          throw new ImportError('invalid', '请求体需要 text（文件内容）或 path（文件路径）之一')
        }
        if (text === undefined && path !== undefined) text = await readImportFile(ctx, path, request.signal)
        const result = await runImport(ctx, {
          text,
          path,
          kind: body.kind === 'markdown' || body.kind === 'log' ? body.kind : undefined,
          cwd: typeof body.cwd === 'string' && body.cwd !== '' ? body.cwd : undefined,
          title: typeof body.title === 'string' && body.title !== '' ? body.title : undefined,
          dryRun: body.dryRun === true,
          attach: body.attach !== false,
          signal: request.signal,
        })
        return json(result)
      } catch (error) {
        return errorResponse(error)
      }
    },
  })

  connection.fetch.register({
    path: `${API_PREFIX}.compose`,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request: Request): Promise<Response> => {
      try {
        const body = await readJsonBody(request)
        const result = await runCompose(ctx, {
          messages: body.messages,
          title: typeof body.title === 'string' && body.title !== '' ? body.title : undefined,
          cwd: typeof body.cwd === 'string' && body.cwd !== '' ? body.cwd : undefined,
          dryRun: body.dryRun === true,
          signal: request.signal,
        })
        return json(result)
      } catch (error) {
        return errorResponse(error)
      }
    },
  })

  connection.fetch.register({
    path: `${API_PREFIX}.workspaces`,
    methods: ['GET'],
    fetch: async (): Promise<Response> => {
      try {
        return json(listWorkspaces(ctx))
      } catch (error) {
        return errorResponse(error)
      }
    },
  })

  connection.fetch.register({
    path: `${API_PREFIX}.import-zip`,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request: Request): Promise<Response> => {
      try {
        const body = await readJsonBody(request)
        const zip = typeof body.zip === 'string' ? Buffer.from(body.zip, 'base64') : Buffer.alloc(0)
        if (zip.length === 0) throw new ImportError('invalid', '请求体缺少 zip（base64）')
        const result = await runImportZip(ctx, {
          zip,
          cwd: typeof body.cwd === 'string' && body.cwd !== '' ? body.cwd : undefined,
          title: typeof body.title === 'string' && body.title !== '' ? body.title : undefined,
          // A DeepSeek export holds many conversations; this names which one.
          sessionId: typeof body.session === 'string' && body.session !== '' ? body.session : undefined,
          limit: Number.isInteger(body.limit) ? body.limit : undefined,
          dryRun: body.dryRun === true,
          attach: body.attach !== false,
          signal: request.signal,
        })
        return json(result)
      } catch (error) {
        return errorResponse(error)
      }
    },
  })

  ctx.effect(() => () => state.pending.clear(), 'dsh-chat-export: pending requests')
}

/** Turn a thrown value into a response without leaking a stack to the browser. */
function errorResponse(error: unknown): Response {
  if (error instanceof ExportError) return fail(error.status, error.code, error.message)
  if (error instanceof ImportError) return fail(error.status, error.code, error.message)
  const message = error instanceof Error ? error.message : String(error)
  // A sandbox refusal is a policy answer, not a plugin crash: the caller asked
  // for a path the session's own mode does not cover, and the message says which
  // mode applied and what to do instead.
  if (error instanceof Error && error.name === 'ExportSandboxDenied') return fail(403, 'sandbox-denied', message)
  return fail(500, 'internal', message)
}

/** Build query parameters from an options object sent by the browser. */
function searchParamsOf(options: unknown): URLSearchParams {
  const params = new URLSearchParams()
  if (options === null || typeof options !== 'object') return params
  for (const [key, value] of Object.entries(options)) params.set(key, String(value))
  return params
}

/**
 * The session id behind one command invocation.
 *
 * The invocation exposes the receiving agent, whose session id names the log to
 * export. Both spellings are accepted because the store and the persistence
 * directories disagree about the `session-` prefix.
 */
function sessionIdOfAgent(invocation: CommandInvocation | undefined): string | undefined {
  const agent = invocation?.agent
  const candidates = [agent?.session?.id, agent?.sessionId, agent?.id]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '') return candidate
  }
  return undefined
}

export { dataUri }
