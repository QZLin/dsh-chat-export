// dsh-chat-export - host-side session reading.
//
// Every service is resolved through the cordis context at call time rather than
// imported from the SDK, so the plugin loads on any profile and degrades to a
// clear HTTP error when a service is missing instead of failing at import.
//
// The read chain is deliberately layered. `sessionPersistence` is the same
// primitive the official log exporter uses: it owns multi-frame Zstandard
// framing, format migration, and torn-tail recovery, and it works for a cold or
// archived session that is not open in any UI. `sessionQuery` is the fallback
// when a deployment mounts the query engine but not the raw persistence handle,
// and `readSurface` can at least answer for the current model context.
//
// The last resort reads the artifact off the filesystem with this plugin's own
// frame walker. It exists because the service chain is the official one, so
// when the harness breaks its own reader every first-party export breaks too:
// on 0.1.7-rc.2 two sessions whose v3 log was sealed and whose v4 log was then
// appended to reject `sessionPersistence.open`, and the official
// session-log-export returns 500 on exactly the same sessions. Walking frames
// directly still yields the complete log, and doing so is not a divergence from
// the official behaviour - it is the only thing that still answers at all.

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { decodeSessionArtifact } from './zstd.js'
import type {
  AttachmentRef,
  ExportServices,
  FsTarget,
  HostContext,
  SessionEvent,
  SessionHeader,
  SessionLog,
} from './types.js'

/** Media type to archive extension for the raster types the store accepts. */
const MEDIA_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/** Cap on one generic file attachment pulled into a bundle. */
export const MAX_FILE_ATTACHMENT_BYTES = 8 * 1024 * 1024

/** Options that narrow a direct artifact read. */
export interface ReadOptions {
  /** Overrides the sessions root, so the whole chain is testable. */
  root?: string
}

/** One failed reader attempt, kept so the final error can say what happened. */
interface ReadAttempt {
  message: string
  missing: boolean
}

/** The services one export needs, or `undefined` for each that is missing. */
export function exportServices(ctx: HostContext): ExportServices {
  return {
    persistence: ctx.get('sessionPersistence'),
    query: ctx.get('sessionQuery'),
    attachments: ctx.get('attachments'),
    fs: ctx.get('fs'),
    sessions: ctx.get('sessions'),
    sandboxPolicy: ctx.get('sandboxPolicy'),
  }
}

/**
 * The newest session generation present in a directory.
 *
 * A directory can hold several generations at once after a format upgrade
 * (`session.v3.jsonl.zstd` beside `session.v4.jsonl.zstd`). The newest is the
 * one carrying every event - the older files are pre-migration snapshots - so
 * this returns the highest `vN` it can find.
 *
 * @param dir - one session directory.
 * @returns its newest artifact path, or undefined when none is present.
 */
export function newestGeneration(dir: string): string | undefined {
  let best: string | undefined
  let bestVersion = -1
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const match = /^session\.v(\d+)\.jsonl\.zstd$/u.exec(entry.name)
    if (match === null) continue
    const version = Number(match[1])
    if (version > bestVersion) {
      bestVersion = version
      best = entry.name
    }
  }
  return best === undefined ? undefined : join(dir, best)
}

/**
 * The DeepSeek Harness home, mirroring the harness's own resolution.
 *
 * `DSH_HOME` wins when set (a `~` prefix is expanded), and `~/.dsh` is the
 * default. The sessions root is derived from it exactly as
 * `dshHomePath('sessions')` derives it, so a machine that relocates its home
 * gets the artifact fallback in the right place too.
 *
 * @param env - the environment to read (defaults to `process.env`; injectable
 *   so callers and tests do not have to mutate the real environment).
 * @returns the resolved absolute home path.
 */
export function dshHome(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.DSH_HOME
  // A literal "undefined" or "null" string is treated as unset: shells and
  // wrappers set those by accident, and following them would hide every session
  // behind a nonexistent directory.
  const usable = fromEnv !== undefined && !/^(?:undefined|null)$/iu.test(fromEnv.trim()) && fromEnv.trim().length > 0
  const configured = usable ? fromEnv : join(homedir(), '.dsh')
  if (configured === '~') return homedir()
  if (configured.startsWith('~/') || configured.startsWith('~\\')) return join(homedir(), configured.slice(2))
  return resolve(configured)
}

/** Extension for one image media type. */
export function mediaExtension(mediaType: string | undefined): string {
  return mediaType === undefined ? 'bin' : (MEDIA_EXTENSIONS[mediaType] ?? 'bin')
}

/** `session-<uuid>` and `<uuid>` are two spellings of the same session id. */
export function idVariants(sessionId: string): string[] {
  const value = String(sessionId)
  const out = [value]
  if (value.startsWith('session-')) out.push(value.slice('session-'.length))
  else out.push(`session-${value}`)
  return out
}

/**
 * Read one session's complete raw log.
 *
 * @param services - the resolved service bundle.
 * @param sessionId - the session to read.
 * @param signal - optional cancellation.
 * @param readOptions - `{ root }` overrides the sessions root for the last-resort
 *   artifact read, so the whole chain is testable against a fixture directory.
 * @returns `{ header, events, source }`, or `undefined` when the id is unknown.
 */
export async function readSessionLog(
  services: ExportServices,
  sessionId: string,
  signal?: AbortSignal,
  readOptions: ReadOptions = {},
): Promise<SessionLog | undefined> {
  const options: { signal?: AbortSignal } = signal === undefined ? {} : { signal }
  const attempts: ReadAttempt[] = []

  if (services.persistence !== undefined && typeof services.persistence.open === 'function') {
    for (const variant of idVariants(sessionId)) {
      try {
        const handle = await services.persistence.open(variant, 'read', options)
        try {
          const { events } = await handle.read(0, undefined, options)
          if (Array.isArray(events)) return { header: handle.header, events, source: 'persistence' }
        } finally {
          await handle.close()
        }
      } catch (error) {
        attempts.push({ message: errorMessage(error), missing: isMissing(error) })
      }
    }
  }

  if (services.query !== undefined && typeof services.query.readSession === 'function') {
    for (const variant of idVariants(sessionId)) {
      try {
        const snapshot = await services.query.readSession(variant)
        if (snapshot !== undefined && Array.isArray(snapshot.events)) {
          return { header: snapshot.session, events: snapshot.events, source: 'sessionQuery' }
        }
      } catch (error) {
        attempts.push({ message: errorMessage(error), missing: isMissing(error) })
      }
    }
  }

  if (services.query !== undefined && typeof services.query.readSurface === 'function') {
    for (const variant of idVariants(sessionId)) {
      try {
        const snapshot = await services.query.readSurface(variant)
        if (snapshot !== undefined && Array.isArray(snapshot.events)) {
          return { header: snapshot.session, events: snapshot.events, source: 'surface' }
        }
      } catch (error) {
        attempts.push({ message: errorMessage(error), missing: isMissing(error) })
      }
    }
  }

  // Last resort: walk the frames of the artifact on disk.
  const direct = readArtifactDirectly(sessionId, signal, readOptions.root === undefined ? {} : { root: readOptions.root })
  if (direct !== undefined) return direct

  if (attempts.length === 0) return undefined
  // A real absence is not an error: persistence signals it with a dedicated
  // error type, and the query engine words it differently. Anything else is a
  // genuine failure and must not be reported to the user as "no such session".
  if (attempts.every((attempt) => attempt.missing)) return undefined
  // Every attempt is reported, not just the last one: the final message is
  // usually the fallback's, which is the least informative of the lot and hides
  // why the primary reader actually failed.
  throw new Error(`could not read the session log: ${attempts.map((attempt) => attempt.message).join(' | ')}`)
}

/**
 * Read the session artifact straight off the filesystem.
 *
 * This bypasses the harness services entirely, which is deliberate: when the
 * official reader rejects a log, every first-party export rejects it too, and
 * the artifact is still perfectly readable. The frame walker handles the
 * multi-frame Zstandard framing and an incomplete final frame (a live session
 * written while it is exported legitimately ends mid-frame), so only complete
 * frames are returned - the same prefix persistence would serve.
 *
 * @param sessionId - the session to read.
 * @param signal - optional cancellation.
 * @param options - `{ root }` overrides the sessions root (for tests).
 * @returns `{ header, events, source }`, or undefined when no artifact is found.
 */
export function readArtifactDirectly(
  sessionId: string,
  signal?: AbortSignal,
  options: ReadOptions = {},
): SessionLog | undefined {
  signal?.throwIfAborted()
  const root = options.root ?? join(dshHome(), 'sessions')
  if (!existsSync(root)) return undefined
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    for (const variant of idVariants(sessionId)) {
      const dir = join(root, project.name, variant)
      if (!existsSync(dir)) continue
      const newest = newestGeneration(dir)
      if (newest === undefined) continue
      try {
        const rows = decodeSessionArtifact(readFileSync(newest))
          .split('\n')
          .filter((line) => line !== '')
          .map((line) => JSON.parse(line) as SessionHeader | SessionEvent)
        return { header: rows[0] as SessionHeader, events: rows.slice(1) as SessionEvent[], source: 'artifact' }
      } catch (error) {
        throw new Error(`could not read the session log: artifact ${newest} (${errorMessage(error)})`)
      }
    }
  }
  return undefined
}

/** Message text of an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether one read failure means "this session does not exist".
 * @param error - the thrown value.
 * @returns true for an absence, false for a real failure.
 */
function isMissing(error: unknown): boolean {
  const name = error instanceof Error ? error.name : ''
  if (/not.?found/iu.test(name)) return true
  return /not.?found|no such|missing|does not exist|unknown session|no session/iu.test(errorMessage(error))
}

/**
 * Fold the session title.
 *
 * `sessionQuery.readTitle` is the authoritative fold when the query engine is
 * mounted; otherwise the last `session/title` event in the log is used, which
 * is what the host folds anyway.
 *
 * @param services - the resolved service bundle.
 * @param sessionId - the session whose title is wanted.
 * @param events - the log already read, used as the fallback source.
 * @param signal - optional cancellation.
 * @returns the title, or an empty string when the session has none yet.
 */
export async function readSessionTitle(
  services: ExportServices,
  sessionId: string,
  events: readonly SessionEvent[],
  signal?: AbortSignal,
): Promise<string> {
  if (services.query !== undefined && typeof services.query.readTitle === 'function') {
    for (const variant of idVariants(sessionId)) {
      try {
        const snapshot = await services.query.readTitle(variant, signal)
        if (snapshot !== undefined && typeof snapshot.title === 'string' && snapshot.title !== '') return snapshot.title
      } catch {
        // fall through to the log fold
      }
    }
  }
  let title = ''
  for (const event of events) {
    if (event.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title !== '') {
      title = event.data.title
    }
  }
  return title
}

/**
 * Read the stored bytes of one image attachment.
 * @param services - the resolved service bundle.
 * @param ref - the durable image reference from the log.
 * @param signal - optional cancellation.
 * @returns the bytes, or `undefined` when they cannot be read.
 */
export async function readImageBytes(
  services: ExportServices,
  ref: AttachmentRef,
  signal?: AbortSignal,
): Promise<Buffer | undefined> {
  const store = services.attachments
  if (store === undefined || typeof store.readImage !== 'function') return undefined
  try {
    const stored = await store.readImage(ref, signal)
    if (stored === undefined || stored.data === undefined) return undefined
    return Buffer.from(stored.data)
  } catch {
    return undefined
  }
}

/**
 * Read the bytes of one generic file attachment, up to a size cap.
 * @param services - the resolved service bundle.
 * @param ref - the durable file reference from the log.
 * @param signal - optional cancellation.
 * @returns the bytes, or `undefined` when unreadable or over the cap.
 */
export async function readFileBytes(
  services: ExportServices,
  ref: AttachmentRef,
  signal?: AbortSignal,
): Promise<Buffer | undefined> {
  const store = services.attachments
  if (store === undefined || typeof store.readFileStream !== 'function') return undefined
  if (typeof ref.bytes === 'number' && ref.bytes > MAX_FILE_ATTACHMENT_BYTES) return undefined
  try {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of store.readFileStream(ref, signal)) {
      const buffer = Buffer.from(chunk)
      total += buffer.length
      if (total > MAX_FILE_ATTACHMENT_BYTES) return undefined
      chunks.push(buffer)
    }
    return Buffer.concat(chunks)
  } catch {
    return undefined
  }
}

/**
 * The session's own last `sandbox/mode` event, or `undefined` when it never switched.
 *
 * The policy service folds exactly this event into the projection it reads
 * (`effective = projection state ?? the deployment default`). Folding it here
 * as well costs nothing and survives the case that matters for an export: an
 * agentless HTTP route is not an agent call, so the projection it consults may
 * not have been hydrated yet and the fold would silently fall back to the
 * deployment default (`workspace-write`), denying a path the session's own
 * standing mode would allow.
 *
 * @param events - the session's raw events, in order.
 * @returns the last recorded mode, if the session ever recorded one.
 */
export function sessionSandboxMode(events: readonly SessionEvent[]): string | undefined {
  const modes = ['read-only', 'workspace-write', 'danger-full-access']
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type !== 'sandbox/mode') continue
    const mode = event.data?.mode
    return typeof mode === 'string' && modes.includes(mode) ? mode : undefined
  }
  return undefined
}

/** Where a save goes, and the session whose standing permissions govern it. */
export interface SaveContext {
  /** The session being exported; its cwd and policy apply. */
  sessionId?: string
  /** The session's own recorded sandbox mode, from {@link sessionSandboxMode}. */
  mode?: string
}

/**
 * Write one text artifact into a chosen directory through `ctx.fs`.
 *
 * `ctx.fs` is the sanctioned, sandbox-aware writer: it refuses paths outside
 * the execution world's allowed roots unless the caller carries a wider
 * policy, which is exactly the behaviour a plugin should not route around.
 * It also has no binary write, which is why only the text formats can be saved.
 *
 * @param services - the resolved service bundle.
 * @param path - absolute target path.
 * @param content - UTF-8 text.
 * @param signal - optional cancellation.
 * @param save - the exporting session and its own recorded mode.
 * @returns `{ path, operation }` after a successful write.
 */
export async function writeTextFile(
  services: ExportServices,
  path: string,
  content: string,
  signal?: AbortSignal,
  save: SaveContext = {},
): Promise<{ path: string; operation: string }> {
  const fs = services.fs
  if (fs === undefined || typeof fs.resolve !== 'function' || typeof fs.writeText !== 'function') {
    throw new Error('the fs service is unavailable, so saving to a directory is not possible')
  }
  const target: FsTarget = await fs.resolve(path, { signal })
  const existing = typeof fs.stat === 'function' ? await fs.stat(target, signal) : undefined
  const intent = existing === undefined ? { kind: 'createIfAbsent' } : { kind: 'replaceIfVersion', version: existing.version }
  // HTTP routes are agentless: an omitted policy uses the deployment default,
  // not the target session's standing permissions. Resolve the exact live
  // session through the official store, and fold the mode the session itself
  // recorded so a projection that has not been hydrated cannot silently demote
  // it. Nothing here widens the policy beyond what the session already holds.
  const session = save.sessionId === undefined
    ? undefined
    : idVariants(save.sessionId).map((id) => services.sessions?.get(id)).find((value) => value !== undefined)
  const request: { session?: unknown; mode?: string } = {}
  if (session !== undefined) request.session = session
  if (save.mode !== undefined) request.mode = save.mode
  const policy = services.sandboxPolicy?.resolve(request)
  try {
    await fs.writeText(target, content, intent, signal, policy)
  } catch (error) {
    throw explainDenial(error, path, {
      mode: save.mode,
      sessionFound: session !== undefined,
      // `ctx.fs` falls back to the deployment default when the caller carries
      // nothing, so knowing whether this plugin could resolve a policy at all
      // is the difference between "the session says no" and "we could not ask".
      policyResolved: services.sandboxPolicy !== undefined && policy !== undefined,
    })
  }
  return { path: target.displayPath ?? path, operation: existing === undefined ? 'create' : 'update' }
}

/**
 * Turn a sandbox refusal into something the person who chose the directory can act on.
 *
 * The raw message names the target and the mode, which is the whole story for a
 * tool call but not for a human in a dialog: they picked this directory by hand,
 * so the useful question is *which* mode applied and *why* the save could not
 * see their session's permissions. Passing the cause through unchanged hides
 * exactly that.
 *
 * @param error - whatever the writer threw.
 * @param path - the requested target.
 * @param facts - what the plugin managed to resolve before the write.
 * @returns the original error, or a refusal that states the resolved policy.
 */
function explainDenial(
  error: unknown,
  path: string,
  facts: { mode?: string; sessionFound: boolean; policyResolved: boolean },
): unknown {
  const message = error instanceof Error ? error.message : String(error)
  const denied = /access denied under ([a-z-]+) mode/u.exec(message)
  if (denied === null) return error
  const applied = denied[1]
  const why = !facts.policyResolved
    ? '插件没能从宿主拿到 sandboxPolicy 服务，所以写入只能沿用部署默认策略。'
    : facts.mode === undefined
      ? '这个会话的日志里没有记录过 sandbox/mode 切换，因此沿用部署默认策略。'
      : facts.sessionFound
        ? `这个会话记录的模式是 ${facts.mode}，但宿主仍按 ${applied} 判定。`
        : `插件读到了会话记录的 ${facts.mode}，但没在宿主里找到它的实时会话。`
  const detail = [
    `写入被沙箱拒绝：${path}。`,
    `实际生效的策略是 ${applied}。`,
    why,
    applied === 'workspace-write'
      ? '可选做法：保存到该会话工作目录内（目录留空即 dsh-chat-exports/），或改用浏览器下载再另存到目标磁盘。'
      : '可选做法：切换该会话的权限模式后重试，或改用浏览器下载。',
  ].join('')
  const explained = new Error(detail, { cause: error })
  explained.name = 'ExportSandboxDenied'
  return explained
}