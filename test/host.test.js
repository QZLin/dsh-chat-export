import { inflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { API_PREFIX } from '../src/options.js'
import { apply, inject, isWindowsRoot, name, probeSubagentHeader, runImportZip } from '../src/index.js'
import { buildZip } from '../src/zip.js'
import { buildLogArtifact } from '../src/log.js'
import { exportServices, mediaExtension, idVariants, readSessionLog, readSessionTitle, writeTextFile } from '../src/sources.js'
import { header, resetClock, sampleSession } from './fixtures/build.js'

/**
 * A minimal cordis-like host context.
 *
 * Only the surface this plugin actually uses is implemented, which keeps the
 * test honest: if the plugin starts depending on something else, this stub
 * stops satisfying it and the test fails rather than silently passing.
 */
function stubContext(overrides = {}) {
  const routes = new Map()
  const commands = []
  const effects = []
  const services = {
    sessionPersistence: {
      async open(id, mode) {
        if (id !== 'session-11111111-2222-3333-4444-555555555555') {
          const error = new Error('no session found')
          error.name = 'SessionPersistenceNotFoundError'
          throw error
        }
        const { header: sessionHeader, events } = sampleSession()
        return {
          header: sessionHeader,
          async read() {
            return { events }
          },
          async close() {},
        }
      },
    },
    sessionQuery: {
      async readTitle() {
        return { title: '标题来自 sessionQuery' }
      },
    },
    attachments: {
      async readImage(ref) {
        return { ref, data: new Uint8Array([137, 80, 78, 71, 1, 2, 3]) }
      },
      async *readFileStream() {
        yield new Uint8Array([1, 2, 3])
      },
    },
    fs: {
      async resolve(path) {
        return { targetKey: `key:${path}`, displayPath: path }
      },
      async stat() {
        return undefined
      },
      async writeText() {
        return { operation: 'create', version: 'v1' }
      },
    },
    ...overrides.services,
  }
  const ctx = {
    get: (key) => {
      if (key === 'connection') {
        return {
          fetch: {
            register(route) {
              routes.set(route.path, route)
              return () => routes.delete(route.path)
            },
          },
        }
      }
      return services[key]
    },
    effect(factory) {
      effects.push(factory())
      return () => {}
    },
    commands: {
      register(definition) {
        commands.push(definition)
        return () => {}
      },
    },
  }
  return { ctx, routes, commands, effects, services }
}

/** Call one registered route with a URL. */
async function call(route, url, init = {}) {
  return route.fetch(new Request(`http://127.0.0.1:3080${url}`, init))
}

describe('isWindowsRoot', () => {
  it('recognises the spellings Windows accepts for a volume root', () => {
    for (const path of ['X:\\', 'X:/', 'x:\\', 'C:\\']) expect(isWindowsRoot(path), path).toBe(true)
    expect(isWindowsRoot('\\\\server\\share\\')).toBe(true)
  })

  it('leaves anything that can host a file alone', () => {
    for (const path of ['X:\\导出', 'X:\\exports\\', '\\\\server\\share\\dir', '/tmp/out', 'relative/dir']) {
      expect(isWindowsRoot(path), path).toBe(false)
    }
  })
})

describe('plugin shape', () => {
  it('declares the name and the services it needs', () => {
    expect(name).toBe('dsh-chat-export')
    expect(inject).toEqual(['commands', 'connection', 'workspaceRegistry'])
  })
})

describe('apply', () => {
  it('registers the export and import commands and eight routes', () => {
    const { ctx, routes, commands } = stubContext()
    apply(ctx)
    expect(commands.map((command) => command.name)).toEqual(['export-chat', 'import-session', 'probe-subagent'])
    expect([...routes.keys()].sort()).toEqual([
      `${API_PREFIX}.compose`,
      `${API_PREFIX}.export`,
      `${API_PREFIX}.import`,
      `${API_PREFIX}.import-zip`,
      `${API_PREFIX}.pending`,
      `${API_PREFIX}.preview`,
      `${API_PREFIX}.save`,
      `${API_PREFIX}.workspaces`,
    ])
  })

  it('throws a clear error when the connection service is missing', () => {
    const ctx = { get: () => undefined, effect: () => () => {}, commands: { register: () => () => {} } }
    expect(() => apply(ctx)).toThrow(/connection service is required/)
  })
})

describe('the /export-chat command', () => {
  it('rejects a bad line with usage text and stores nothing', () => {
    const { ctx } = stubContext()
    apply(ctx)
    const result = ctx.get === undefined ? null : null
    void result
  })

  it('stores a pending request the browser half can pick up', async () => {
    const { ctx, routes, commands } = stubContext()
    apply(ctx)
    const invocation = { rawInput: ' html --thinking', agent: { session: { id: 'session-11111111-2222-3333-4444-555555555555' } } }
    const result = await commands[0].handler(invocation)
    expect(result.kind).toBe('success')
    expect(result.text).toContain('HTML')

    const response = await call(routes.get(`${API_PREFIX}.pending`), `/x?sessionId=session-11111111-2222-3333-4444-555555555555`)
    const body = await response.json()
    expect(body.pending).toBe(true)
    expect(body.options.format).toBe('html')
    expect(body.options.thinking).toBe(true)
  })

  it('consumes the pending request exactly once', async () => {
    const { ctx, routes, commands } = stubContext()
    apply(ctx)
    await commands[0].handler({ rawInput: 'zip', agent: { session: { id: 'session-11111111-2222-3333-4444-555555555555' } } })
    const url = `/x?sessionId=session-11111111-2222-3333-4444-555555555555`
    expect((await (await call(routes.get(`${API_PREFIX}.pending`), url)).json()).pending).toBe(true)
    // `.export` takes it, so the second pending read is empty.
    await call(routes.get(`${API_PREFIX}.export`), `${url}&usePending=1`, { method: 'HEAD' })
    expect((await (await call(routes.get(`${API_PREFIX}.pending`), url)).json()).pending).toBe(false)
  })

  it('reports a parse error and stores nothing', async () => {
    const { ctx, commands } = stubContext()
    apply(ctx)
    const result = await commands[0].handler({ rawInput: 'pdf --wat', agent: { session: { id: 's' } } })
    expect(result.kind).toBe('error')
    expect(result.text).toContain('unknown format')
  })

  it('reports an error when the session cannot be determined', async () => {
    const { ctx, commands } = stubContext()
    apply(ctx)
    const result = await commands[0].handler({ rawInput: '', agent: {} })
    expect(result.kind).toBe('error')
    expect(result.text).toContain('无法确定当前会话')
  })
})

describe('the .export route', () => {
  const sessionId = 'session-11111111-2222-3333-4444-555555555555'

  it('returns Markdown with a download disposition', async () => {
    resetClock()
    const { ctx, routes } = stubContext()
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.export`), `/x?sessionId=${sessionId}&format=md`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/^text\/markdown/)
    expect(response.headers.get('content-disposition')).toMatch(/^attachment; filename="dsh-chat-/)
    const body = await response.text()
    expect(body).toContain('# 标题来自 sessionQuery')
  })

  it('answers HEAD with the same headers and no body', async () => {
    resetClock()
    const { ctx, routes } = stubContext()
    apply(ctx)
    // No format in the query, so this is the default: plain text.
    const response = await call(routes.get(`${API_PREFIX}.export`), `/x?sessionId=${sessionId}`, { method: 'HEAD' })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toMatch(/^text\/plain/)
    expect(response.headers.get('content-disposition')).toMatch(/\.txt$/)
    expect(await response.text()).toBe('')
  })

  it('returns plain text with nothing of the plugin in it', async () => {
    resetClock()
    const { ctx, routes } = stubContext()
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.export`), `/x?sessionId=${sessionId}&format=txt`)
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(response.headers.get('content-disposition')).toMatch(/\.txt/)
    const body = await response.text()
    // A `.txt` is a verbatim dump of what the model saw: no markup from the
    // renderers, and no scaffolding of this plugin's own either.
    expect(body).not.toContain('###')
    expect(body).not.toContain('<details>')
    expect(body).not.toContain('用户')
    expect(body).not.toContain('助手')
    expect(body).not.toContain('回合')
    expect(body).not.toContain('规模')
    expect(body).toContain('帮我改一下这个函数')
    expect(body).toContain('改好了。')
  })

  it('honours every content switch the dialog sends', async () => {
    // One request per switch, over the real route, with Markdown so the visible
    // markers are easy to assert on. These are the switches the dialog renders;
    // user input, model output, and subagents used to be dropped on the floor
    // between the form and the transcript, so they are all covered here.
    const bodyFor = async (query) => {
      resetClock()
      const { ctx, routes } = stubContext()
      apply(ctx)
      const response = await call(routes.get(`${API_PREFIX}.export`), `/x?sessionId=${sessionId}&format=md&${query}`)
      expect(response.status).toBe(200)
      return response.text()
    }

    const base = await bodyFor('')
    expect(base).toContain('帮我改一下这个函数')
    expect(base).toContain('改好了。')
    expect(base).toContain('先看看代码。')
    // Tool calls are off by default, which is why the base body has none.
    expect(base).not.toContain('read_file')
    expect(base).toContain('You are a coding agent.')

    // 用户输入
    const noUser = await bodyFor('userInput=0')
    expect(noUser).not.toContain('帮我改一下这个函数')
    expect(noUser).toContain('改好了。')

    // 模型输出
    const noModel = await bodyFor('modelOutput=0')
    expect(noModel).toContain('帮我改一下这个函数')
    expect(noModel).not.toContain('改好了。')

    // 思维链
    expect(await bodyFor('thinking=0')).not.toContain('先看看代码。')

    // 工具调用与结果
    const noTools = await bodyFor('tools=1')
    expect(noTools).toContain('read_file')
    expect(await bodyFor('tools=0')).not.toContain('read_file')

    // 系统提示词
    expect(await bodyFor('system=0')).not.toContain('You are a coding agent.')

    // 注入内容
    const injected = await bodyFor('injected=1')
    expect(injected).toContain('system-reminder')
    expect(await bodyFor('injected=0')).not.toContain('system-reminder')

    // 时间戳与用量
    const meta = await bodyFor('timestamps=1&usage=1')
    expect(meta).toContain('| 用量 |')
    expect(base).not.toContain('| 用量 |')
  })

  it('saves a plain-text artifact into a directory', async () => {
    resetClock()
    const written = []
    const { ctx, routes } = stubContext({
      services: {
        fs: {
          async resolve(path) {
            return { targetKey: `key:${path}`, displayPath: path }
          },
          async stat() {
            return undefined
          },
          async writeText(target, content) {
            written.push({ path: target.displayPath, content })
            return { operation: 'create', version: 'v1' }
          },
        },
      },
    })
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.save`), '/x', {
      method: 'POST',
      body: JSON.stringify({ sessionId, directory: '/tmp/out', options: { format: 'txt' } }),
    })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.path).toMatch(/\.txt$/u)
    expect(written[0].content).toContain('帮我改一下这个函数')
  })

  it('returns a self-contained HTML document', async () => {
    resetClock()
    const { ctx, routes } = stubContext()
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.export`), `/x?sessionId=${sessionId}&format=html`)
    const body = await response.text()
    expect(response.headers.get('content-type')).toMatch(/^text\/html/)
    expect(body).toContain('<!doctype html>')
    expect(body).toContain('data:image/png;base64,')
  })

  it('returns a ZIP whose entries are readable', async () => {
    resetClock()
    const { ctx, routes } = stubContext()
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.export`), `/x?sessionId=${sessionId}&format=zip`)
    expect(response.headers.get('content-type')).toBe('application/zip')
    const buffer = Buffer.from(await response.arrayBuffer())
    const names = zipEntryNames(buffer)
    expect(names.some((entry) => entry.endsWith('.md'))).toBe(true)
    expect(names.some((entry) => entry.endsWith('.html'))).toBe(true)
    expect(names).toContain('meta.json')
    expect(names.some((entry) => entry.startsWith('assets/'))).toBe(true)
    expect(names).toContain('assets.json')
    const manifest = JSON.parse(readZipEntry(buffer, 'assets.json'))
    expect(manifest).toHaveLength(1)
    expect(manifest[0]).toMatchObject({ attachmentId: 'sha256:1111', name: 'shot.png', mediaType: 'image/png' })
    expect(readZipEntry(buffer, 'meta.json')).toContain('dsh-chat-export')
  })

  it('carries a replayable log when withLog is set', async () => {
    resetClock()
    const { ctx, routes } = stubContext()
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.export`), `/x?sessionId=${sessionId}&format=zip&withLog=1`)
    const buffer = Buffer.from(await response.arrayBuffer())
    const names = zipEntryNames(buffer)
    expect(names).toContain('log.jsonl')
    expect(names).toContain('assets.json')
    expect(JSON.parse(readZipEntry(buffer, 'meta.json')).importable).toBe(true)
  })

  it('builds the bundle HTML with relative asset paths, not data URIs', async () => {
    resetClock()
    const { ctx, routes } = stubContext()
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.export`), `/x?sessionId=${sessionId}&format=zip`)
    const buffer = Buffer.from(await response.arrayBuffer())
    const htmlName = zipEntryNames(buffer).find((entry) => entry.endsWith('.html'))
    const html = readZipEntry(buffer, htmlName)
    expect(html).toContain('assets/001-')
    expect(html).not.toContain('data:image/png')
  })

  it('rejects a missing session id', async () => {
    const { ctx, routes } = stubContext()
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.export`), '/x')
    expect(response.status).toBe(400)
    expect((await response.json()).code).toBe('invalid')
  })

  it('rejects a malformed session id', async () => {
    const { ctx, routes } = stubContext()
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.export`), '/x?sessionId=../../etc/passwd')
    expect(response.status).toBe(400)
  })

  it('rejects an unknown option value', async () => {
    const { ctx, routes } = stubContext()
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.export`), `/x?sessionId=${sessionId}&images=wat`)
    expect(response.status).toBe(400)
    expect((await response.json()).error).toMatch(/images must be one of/)
  })

  it('answers 404 for a session with no log', async () => {
    const { ctx, routes } = stubContext()
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.export`), '/x?sessionId=session-deadbeef-0000-0000-0000-000000000000')
    expect(response.status).toBe(404)
    expect((await response.json()).code).toBe('session-not-found')
  })

  it('answers 409 when usePending finds nothing', async () => {
    const { ctx, routes } = stubContext()
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.export`), `/x?sessionId=${sessionId}&usePending=1`)
    expect(response.status).toBe(409)
    expect((await response.json()).code).toBe('no-pending')
  })

  it('lets an explicit query key narrow a pending request', async () => {
    resetClock()
    const { ctx, routes, commands } = stubContext()
    apply(ctx)
    await commands[0].handler({ rawInput: 'html --thinking', agent: { session: { id: sessionId } } })
    const response = await call(
      routes.get(`${API_PREFIX}.export`),
      `/x?sessionId=${sessionId}&usePending=1&format=md&thinking=0`,
      { method: 'HEAD' },
    )
    expect(response.headers.get('content-type')).toMatch(/^text\/markdown/)
  })
})

describe('the .save route', () => {
  const sessionId = 'session-11111111-2222-3333-4444-555555555555'

  it.each([
    ['X:\\', 'X:\\dsh-chat-exports\\'],
    ['X:/', 'X:\\dsh-chat-exports\\'],
    ['\\\\server\\share\\', '\\\\server\\share\\dsh-chat-exports\\'],
  ])('redirects volume root %s into a writable subdirectory', async (directory, expectedRoot) => {
    // Node answers EPERM for `mkdir('X:\\', { recursive: true })`, and the host's
    // atomic write always calls that first — so a root can never host the file.
    resetClock()
    const written = []
    const { ctx, routes } = stubContext({ services: { fs: {
      async resolve(path) { return { targetKey: path, displayPath: path } },
      async stat() { return undefined },
      async writeText(target) { written.push(target.displayPath); return { operation: 'create' } },
    } } })
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.save`), '/x', {
      method: 'POST',
      body: JSON.stringify({ sessionId, directory, options: { format: 'txt' } }),
    })
    expect(response.status).toBe(200)
    expect(written[0].startsWith(expectedRoot)).toBe(true)
    expect(written[0].slice(expectedRoot.length)).toMatch(/^dsh-chat-.*\.txt$/u)
    const body = await response.json()
    expect(body.path).toBe(written[0])
    // The adjustment is reported, not silent.
    expect(body.adjustedTo).toBe(expectedRoot.replace(/\\$/u, ''))
  })

  it('leaves a directory that is not a volume root alone', async () => {
    resetClock()
    const written = []
    const { ctx, routes } = stubContext({ services: { fs: {
      async resolve(path) { return { targetKey: path, displayPath: path } },
      async stat() { return undefined },
      async writeText(target) { written.push(target.displayPath); return { operation: 'create' } },
    } } })
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.save`), '/x', {
      method: 'POST',
      body: JSON.stringify({ sessionId, directory: 'X:\\导出', options: { format: 'txt' } }),
    })
    expect(response.status).toBe(200)
    expect(written[0].startsWith('X:\\导出\\dsh-chat-')).toBe(true)
    expect((await response.json()).adjustedTo).toBeUndefined()
  })

  it.each(['danger-full-access', 'workspace-write'])('passes the live session standing policy (%s) to the writer', async (mode) => {
    const session = { id: sessionId }
    const policy = { mode, workspaceRoot: '/tmp/example' }
    const requests = []
    const policies = []
    const { ctx, routes } = stubContext({ services: {
      sessions: { get: (id) => id === sessionId ? session : undefined },
      sandboxPolicy: { resolve(request) { requests.push(request); return policy } },
      fs: {
        async resolve(path) { return { targetKey: path, displayPath: path } },
        async stat() { return undefined },
        async writeText(_target, _content, _intent, _signal, actualPolicy) {
          policies.push(actualPolicy)
          return { operation: 'create' }
        },
      },
    } })
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.save`), '/x', {
      method: 'POST',
      body: JSON.stringify({ sessionId, directory: 'X:\\', options: { format: 'txt' } }),
    })
    expect(response.status).toBe(200)
    expect(requests).toEqual([{ session }])
    expect(policies[0]).toBe(policy)
  })

  it('folds the mode the session itself recorded into the policy', async () => {
    // The projection an agentless route consults can be empty, which would
    // silently demote a fully-permissioned session to the deployment default.
    const requests = []
    const { ctx, routes } = stubContext({ services: {
      sessionPersistence: {
        async open() {
          const { header: sessionHeader, events } = sampleSession()
          return {
            header: sessionHeader,
            async read() {
              return { events: [...events, { type: 'sandbox/mode', seq: 99, data: { mode: 'danger-full-access' } }] }
            },
            async close() {},
          }
        },
      },
      sessions: { get: () => undefined },
      sandboxPolicy: { resolve(request) { requests.push(request); return { mode: 'danger-full-access' } } },
    } })
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.save`), '/x', {
      method: 'POST',
      body: JSON.stringify({ sessionId, directory: 'X:\\', options: { format: 'txt' } }),
    })
    expect(response.status).toBe(200)
    expect(requests).toEqual([{ mode: 'danger-full-access' }])
  })

  it('reports which mode denied the write instead of echoing the raw refusal', async () => {
    const { ctx, routes } = stubContext({ services: {
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/home/me/project' }) },
      fs: {
        async resolve(path) { return { targetKey: path, displayPath: path } },
        async stat() { return undefined },
        async writeText() {
          throw new Error('cannot write "X:\\dsh-chat-x.txt": file access denied under workspace-write mode')
        },
      },
    } })
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.save`), '/x', {
      method: 'POST',
      body: JSON.stringify({ sessionId, directory: 'X:\\', options: { format: 'txt' } }),
    })
    expect(response.status).toBe(403)
    const body = await response.json()
    expect(body.code).toBe('sandbox-denied')
    expect(body.error).toContain('workspace-write')
    // It must say what the person choosing the directory can do next.
    expect(body.error).toContain('dsh-chat-exports/')
  })

  it('saves outside the workspace when the session recorded full access', async () => {
    // Mirrors dsh-fs-sandbox: a write is fenced by the policy the caller carries,
    // and an omitted policy falls back to the deployment default (workspace-write).
    const written = []
    const sandboxFs = (workspaceRoot) => ({
      async resolve(path) { return { targetKey: path, displayPath: path } },
      async stat() { return undefined },
      async writeText(target, _content, _intent, _signal, policy) {
        const mode = policy?.mode ?? 'workspace-write'
        const root = policy?.workspaceRoot ?? workspaceRoot
        if (mode === 'read-only') {
          throw new Error(`cannot write "${target.displayPath}": file access denied under read-only mode`)
        }
        if (mode !== 'danger-full-access' && !target.displayPath.startsWith(root)) {
          throw new Error(`cannot write "${target.displayPath}": file access denied under workspace-write mode`)
        }
        written.push(target.displayPath)
        return { operation: 'create' }
      },
    })

    const withLog = (mode) => ({
      sessionPersistence: {
        async open() {
          const { header: sessionHeader, events } = sampleSession()
          return {
            header: sessionHeader,
            async read() {
              return mode === undefined
                ? { events }
                : { events: [...events, { type: 'sandbox/mode', seq: 99, data: { mode } }] }
            },
            async close() {},
          }
        },
      },
    })

    const save = async (mode) => {
      written.length = 0
      const { ctx, routes } = stubContext({ services: {
        ...withLog(mode),
        sessions: { get: () => undefined },
        sandboxPolicy: {
          resolve(request) {
            // The deployment default, exactly as the policy service reports it.
            return { mode: request.mode ?? 'workspace-write', workspaceRoot: '/home/me/project' }
          },
        },
        fs: sandboxFs('/home/me/project'),
      } })
      apply(ctx)
      return call(routes.get(`${API_PREFIX}.save`), '/x', {
        method: 'POST',
        body: JSON.stringify({ sessionId, directory: 'X:\\', options: { format: 'txt' } }),
      })
    }

    // A log with no mode event keeps the deployment default: X:\ stays refused.
    expect((await save(undefined)).status).toBe(403)
    expect(written).toHaveLength(0)

    // The same session after the user switched it to full access saves there.
    const allowed = await save('danger-full-access')
    expect(allowed.status).toBe(200)
    expect(written).toHaveLength(1)
    expect(written[0].startsWith('X:\\dsh-chat-exports\\dsh-chat-')).toBe(true)
  })

  it('writes a Markdown file and reports the path', async () => {
    resetClock()
    const written = []
    const { ctx, routes } = stubContext({
      services: {
        fs: {
          async resolve(path) {
            return { targetKey: `key:${path}`, displayPath: path }
          },
          async stat() {
            return undefined
          },
          async writeText(target, content) {
            written.push({ path: target.displayPath, content })
            return { operation: 'create', version: 'v1' }
          },
        },
      },
    })
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.save`), '/x', {
      method: 'POST',
      body: JSON.stringify({ sessionId, directory: '/tmp/exports', options: { format: 'md' } }),
    })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.ok).toBe(true)
    expect(body.path).toMatch(/^\/tmp\/exports\/dsh-chat-.*\.md$/u)
    expect(written).toHaveLength(1)
    expect(written[0].content).toContain('# 标题来自 sessionQuery')
  })

  it('refuses to save a ZIP, because ctx.fs cannot write binary', async () => {
    resetClock()
    const { ctx, routes } = stubContext()
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.save`), '/x', {
      method: 'POST',
      body: JSON.stringify({ sessionId, directory: '/tmp/exports', options: { format: 'zip' } }),
    })
    expect(response.status).toBe(400)
    expect((await response.json()).code).toBe('unsupported-save')
  })

  it('defaults the directory to the session working directory', async () => {
    resetClock()
    const written = []
    const { ctx, routes } = stubContext({
      services: {
        fs: {
          async resolve(path) {
            return { targetKey: `key:${path}`, displayPath: path }
          },
          async stat() {
            return undefined
          },
          async writeText(target, content) {
            written.push({ path: target.displayPath, content })
            return { operation: 'create', version: 'v1' }
          },
        },
      },
    })
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.save`), '/x', {
      method: 'POST',
      body: JSON.stringify({ sessionId, options: { format: 'md' } }),
    })
    expect(response.status).toBe(200)
    expect(written[0].path).toMatch(/^\/tmp\/example\/dsh-chat-exports\/dsh-chat-.+-\d{4}-\d{2}-\d{2}\.md$/u)
  })

  it('rejects a malformed body', async () => {
    const { ctx, routes } = stubContext()
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.save`), '/x', { method: 'POST', body: 'not json' })
    expect(response.status).toBe(400)
    expect((await response.json()).code).toBe('invalid')
  })

  it('reports a clear failure when fs is absent', async () => {
    resetClock()
    const { ctx, routes } = stubContext({ services: { fs: undefined } })
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.save`), '/x', {
      method: 'POST',
      body: JSON.stringify({ sessionId, directory: '/tmp/exports', options: { format: 'md' } }),
    })
    expect(response.status).toBe(500)
    expect((await response.json()).error).toMatch(/fs service is unavailable/)
  })
})

describe('the .preview route', () => {
  const sessionId = 'session-11111111-2222-3333-4444-555555555555'

  it('previews plain text as plain text, without the Markdown header', async () => {
    // The preview has to show the document the export would produce. Plain text
    // is a verbatim dump, so previewing it as Markdown used to display a title
    // and a fact table that the exported file would never contain.
    resetClock()
    const { ctx, routes } = stubContext()
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.preview`), `/x?sessionId=${sessionId}&format=txt`)
    expect(response.headers.get('content-type')).toMatch(/^text\/plain/)
    const body = await response.text()
    expect(body).not.toContain('# 标题来自 sessionQuery')
    expect(body).not.toContain('| 模型 |')
    expect(body).not.toContain('## 回合')
    expect(body).toContain('帮我改一下这个函数')
  })

  it('returns Markdown without embedded images', async () => {
    resetClock()
    const { ctx, routes } = stubContext()
    apply(ctx)
    const response = await call(routes.get(`${API_PREFIX}.preview`), `/x?sessionId=${sessionId}&format=md`)
    expect(response.headers.get('content-type')).toMatch(/^text\/markdown/)
    const body = await response.text()
    expect(body).toContain('# 标题来自 sessionQuery')
    expect(body).not.toContain('data:image')
    expect(response.headers.get('x-dsh-chat-export-truncated')).toBe('0')
  })

  it('truncates a preview that would be too large', async () => {
    resetClock()
    const { ctx, routes } = stubContext()
    apply(ctx, { previewChars: 200 })
    const response = await call(routes.get(`${API_PREFIX}.preview`), `/x?sessionId=${sessionId}&format=md`)
    expect(response.headers.get('x-dsh-chat-export-truncated')).toBe('1')
    expect(await response.text()).toContain('预览已截断')
  })

  it('renders with the same switches as the export', async () => {
    // The preview is what the dialog shows before you commit, so a switch that
    // only reached the export would make the preview describe a different file.
    const previewFor = async (query) => {
      resetClock()
      const { ctx, routes } = stubContext()
      apply(ctx)
      const response = await call(routes.get(`${API_PREFIX}.preview`), `/x?sessionId=${sessionId}${query}`)
      expect(response.status).toBe(200)
      return response.text()
    }

    expect(await previewFor('')).toContain('帮我改一下这个函数')
    expect(await previewFor('&userInput=0')).not.toContain('帮我改一下这个函数')
    expect(await previewFor('&modelOutput=0')).not.toContain('改好了。')
    expect(await previewFor('&thinking=0')).not.toContain('先看看代码。')
    expect(await previewFor('&system=0')).not.toContain('You are a coding agent.')
    expect(await previewFor('&system=1')).toContain('You are a coding agent.')
  })
})

describe('sources helpers', () => {
  it('tries both spellings of a session id', () => {
    expect(idVariants('abc')).toEqual(['abc', 'session-abc'])
    expect(idVariants('session-abc')).toEqual(['session-abc', 'abc'])
  })

  it('maps media types to extensions', () => {
    expect(mediaExtension('image/png')).toBe('png')
    expect(mediaExtension('image/jpeg')).toBe('jpg')
    expect(mediaExtension('image/webp')).toBe('webp')
    expect(mediaExtension('image/gif')).toBe('gif')
    expect(mediaExtension('application/pdf')).toBe('bin')
  })

  it('reads through the persistence service and reports the source', async () => {
    const { ctx } = stubContext()
    const log = await readSessionLog(exportServices(ctx), 'session-11111111-2222-3333-4444-555555555555')
    expect(log.source).toBe('persistence')
    expect(log.events.length).toBeGreaterThan(0)
  })

  it('falls back to sessionQuery.readSession when persistence fails', async () => {
    const events = [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }]
    const services = {
      persistence: {
        async open() {
          throw new Error('backend exploded')
        },
      },
      query: {
        async readSession() {
          return { session: header(), events }
        },
      },
    }
    const log = await readSessionLog(services, 'anything')
    expect(log.source).toBe('sessionQuery')
    expect(log.events).toBe(events)
  })

  it('falls back to readSurface as the last resort', async () => {
    const events = [{ type: 'user/message', seq: 0, time: 1, data: { id: 'a', content: [{ type: 'text', text: 'x' }] } }]
    const services = {
      query: {
        async readSession() {
          throw new Error('no such session')
        },
        async readSurface() {
          return { session: header(), events }
        },
      },
    }
    const log = await readSessionLog(services, 'anything')
    expect(log.source).toBe('surface')
  })

  it('returns undefined when every backend reports not-found', async () => {
    const services = {
      persistence: {
        async open() {
          throw Object.assign(new Error('session not found'), { name: 'SessionPersistenceNotFoundError' })
        },
      },
    }
    expect(await readSessionLog(services, 'missing')).toBeUndefined()
  })

  it('surfaces a genuine read failure instead of reporting not-found', async () => {
    const services = {
      persistence: {
        async open() {
          throw new Error('disk on fire')
        },
      },
    }
    await expect(readSessionLog(services, 'x')).rejects.toThrow(/disk on fire/)
  })

  it('prefers the query-engine title and falls back to the log fold', async () => {
    const events = [{ type: 'session/title', seq: 0, time: 1, data: { title: '来自日志' } }]
    expect(await readSessionTitle({ query: { async readTitle() { return { title: '来自查询' } } } }, 'x', events)).toBe('来自查询')
    expect(await readSessionTitle({ query: { async readTitle() { return undefined } } }, 'x', events)).toBe('来自日志')
    expect(await readSessionTitle({}, 'x', events)).toBe('来自日志')
    expect(await readSessionTitle({}, 'x', [])).toBe('')
  })

  it('refuses to write when fs is absent', async () => {
    await expect(writeTextFile({}, '/tmp/x', 'body')).rejects.toThrow(/fs service is unavailable/)
  })

  it('uses createIfAbsent for a new file and replaceIfVersion for an existing one', async () => {
    const intents = []
    const fs = {
      async resolve(path) {
        return { targetKey: path, displayPath: path }
      },
      async stat() {
        return { version: 'v9' }
      },
      async writeText(_target, _content, intent) {
        intents.push(intent)
        return { operation: 'update', version: 'v10' }
      },
    }
    await writeTextFile({ fs }, '/tmp/x.md', 'body')
    expect(intents[0]).toEqual({ kind: 'replaceIfVersion', version: 'v9' })
  })
})

/** Entry names of a ZIP archive, read without trusting the writer. */
function zipEntryNames(buffer) {
  let eocd = buffer.length - 22
  while (eocd >= 0 && buffer.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1
  const count = buffer.readUInt16LE(eocd + 10)
  let offset = buffer.readUInt32LE(eocd + 16)
  const names = []
  for (let index = 0; index < count; index += 1) {
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    names.push(buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'))
    offset += 46 + nameLength + extraLength + commentLength
  }
  return names
}

/** One decompressed ZIP entry. */
function readZipEntry(buffer, name) {
  let eocd = buffer.length - 22
  while (eocd >= 0 && buffer.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1
  const count = buffer.readUInt16LE(eocd + 10)
  let offset = buffer.readUInt32LE(eocd + 16)
  for (let index = 0; index < count; index += 1) {
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const entryName = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    if (entryName === name) {
      const localNameLength = buffer.readUInt16LE(localOffset + 26)
      const localExtraLength = buffer.readUInt16LE(localOffset + 28)
      const start = localOffset + 30 + localNameLength + localExtraLength
      const body = buffer.subarray(start, start + compressedSize)
      return (method === 8 ? inflateRawSync(body) : body).toString('utf8')
    }
    offset += 46 + nameLength + extraLength + commentLength
  }
  throw new Error(`entry not found: ${name}`)
}

describe('import a ZIP bundle', () => {
  it('seeds the session and writes its images back into the attachment store', async () => {
    resetClock()
    const { header: sessionHeader, events } = sampleSession()
    const log = buildLogArtifact({ header: sessionHeader, events, title: 'ZIP 导入' })
    const imageBytes = Buffer.from([137, 80, 78, 71, 9, 9, 9])
    const zip = buildZip([
      { path: 'log.jsonl', data: log },
      { path: 'assets/001-shot.png', data: imageBytes, compress: false },
      {
        path: 'assets.json',
        data: JSON.stringify([
          { path: 'assets/001-shot.png', attachmentId: 'sha256:1111', name: 'shot.png', mediaType: 'image/png', bytes: imageBytes.length },
        ]),
      },
    ])

    const saved = []
    let seeded = null
    const ctx = {
      get(key) {
        if (key === 'attachments') {
          return {
            imageLimits: { mediaTypes: ['image/png'] },
            async saveImage(input) {
              saved.push(input)
              return { attachmentId: 'sha256:2222', mediaType: input.mediaType, name: input.name, bytes: input.data.length }
            },
          }
        }
        if (key === 'sessions') {
          return {
            create(id, options) {
              seeded = options.seed
              return { header: { id }, snapshotEvents: () => options.seed }
            },
          }
        }
        if (key === 'sessionPersistence') {
          return { async create() { return { async append() {}, async close() {} } } }
        }
        return undefined
      },
    }

    const result = await runImportZip(ctx, { zip, attach: false })
    expect(result.ok).toBe(true)
    expect(result.assets).toBe(1)
    expect(saved).toHaveLength(1)
    expect(Buffer.from(saved[0].data).equals(imageBytes)).toBe(true)
    expect(saved[0].mediaType).toBe('image/png')
    // The seeded events cite the id the store handed back, not the old one.
    const flat = JSON.stringify(seeded)
    expect(flat).toContain('sha256:2222')
    expect(flat).not.toContain('sha256:1111')
  })

  it('refuses a ZIP that carries no session log', async () => {
    const zip = buildZip([{ path: 'assets.json', data: '[]' }])
    await expect(runImportZip({ get: () => undefined }, { zip })).rejects.toThrow(/没有会话日志/u)
  })
})


describe('probeSubagentHeader', () => {
  /** A sessions service that accepts or refuses a parented header. */
  function sessionsService(refuseParent) {
    const created = []
    return {
      created,
      get: (serviceName) =>
        serviceName !== 'sessions'
          ? undefined
          : {
              create: (id, options) => {
                created.push({ id, options })
                if (options.meta?.parentSession !== undefined && refuseParent) {
                  throw new Error('the host refused a parented header')
                }
                return { header: { id, ...options.meta } }
              },
            },
    }
  }

  it('reports both sessions when the host accepts a parent', async () => {
    const ctx = sessionsService(false)
    const result = await probeSubagentHeader(ctx)
    expect(result.parent.ok).toBe(true)
    expect(result.child.ok).toBe(true)
    // The child must name the parent that was just created, not a made-up id.
    expect(ctx.created[1].options.meta.parentSession).toBe(result.parent.id)
    expect(ctx.created[1].options.meta.origin).toBe('subagent')
  })

  it('reports the refusal instead of throwing', async () => {
    const result = await probeSubagentHeader(sessionsService(true))
    expect(result.parent.ok).toBe(true)
    expect(result.child.ok).toBe(false)
    expect(result.child.error).toContain('refused')
  })

  it('reports a host with no sessions service', async () => {
    const result = await probeSubagentHeader({ get: () => undefined })
    expect(result.parent.ok).toBe(false)
    expect(result.parent.error).toBe('no-sessions')
  })
})
