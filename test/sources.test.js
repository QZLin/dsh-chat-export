import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { zstdCompressSync, constants } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { dshHome, newestGeneration, readArtifactDirectly, sessionSandboxMode, writeTextFile } from '../src/sources.js'

/**
 * `resolve` is what `dshHome` does to an explicit path, and on Windows that
 * turns `/tmp/custom-dsh` into `C:\tmp\custom-dsh`. Comparing against the same
 * call keeps these assertions about the resolution rule rather than the host's
 * path flavour.
 */
const POSIX_TMP = resolve('/tmp/custom-dsh')

/** One checksummed Zstandard frame, the way persistence writes them. */
function frame(line) {
  return zstdCompressSync(Buffer.from(`${line}\n`, 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
}

/** A session directory holding the given generations. */
function sessionDir(lines, versions) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-chat-export-artifact-'))
  // One project-key directory, the way the real layout nests it:
  // <sessions>/<escaped cwd>/<sessionId>/
  const project = join(root, '--tmp-Project--')
  const dir = join(project, 'session-11111111-2222-3333-4444-555555555555')
  mkdirSync(dir, { recursive: true })
  const header = { type: 'session', version: 3, id: 'session-11111111-2222-3333-4444-555555555555', cwd: '/tmp/x' }
  const events = Array.from({ length: lines }, (_value, index) => ({ type: 'x', seq: index, time: 1, data: { index } }))
  for (const version of versions) {
    const batches = [[header], ...events.map((event) => [event])]
    writeFileSync(
      join(dir, `session.v${version}.jsonl.zstd`),
      Buffer.concat(batches.map((batch) => frame(batch.map((line) => JSON.stringify(line)).join('\n')))),
    )
  }
  return { root, dir }
}

describe('newestGeneration', () => {
  it('picks the highest generation when several are present', () => {
    const { dir } = sessionDir(2, [3, 4])
    expect(newestGeneration(dir)).toBe(join(dir, 'session.v4.jsonl.zstd'))
  })

  it('picks a double-digit generation over a single-digit one', () => {
    const { dir } = sessionDir(1, [4, 10])
    expect(newestGeneration(dir)).toBe(join(dir, 'session.v10.jsonl.zstd'))
  })

  it('returns undefined when no session artifact is present', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-chat-export-empty-'))
    expect(newestGeneration(dir)).toBeUndefined()
  })
})

describe('readArtifactDirectly', () => {
  it('reads the newest generation, not the oldest', () => {
    const { root } = sessionDir(3, [3, 4])
    try {
      const read = readArtifactDirectly('session-11111111-2222-3333-4444-555555555555', undefined, { root })
      expect(read).toBeDefined()
      expect(read.source).toBe('artifact')
      expect(read.events).toHaveLength(3)
      expect(read.header.id).toBe('session-11111111-2222-3333-4444-555555555555')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('accepts the bare-uuid spelling too', () => {
    const { root } = sessionDir(1, [4])
    try {
      expect(readArtifactDirectly('11111111-2222-3333-4444-555555555555', undefined, { root })?.events).toHaveLength(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('returns undefined for a session that is not on disk', () => {
    expect(readArtifactDirectly('session-00000000-0000-0000-0000-000000000000')).toBeUndefined()
  })
})

describe('sessionSandboxMode', () => {
  it('returns the last recorded mode, as the policy projection folds it', () => {
    const events = [
      { type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
      { type: 'turn/start', data: {} },
      { type: 'sandbox/mode', data: { mode: 'workspace-write' } },
    ]
    expect(sessionSandboxMode(events)).toBe('workspace-write')
  })

  it('returns undefined when the session never switched', () => {
    expect(sessionSandboxMode([{ type: 'turn/start', data: {} }])).toBeUndefined()
    expect(sessionSandboxMode([])).toBeUndefined()
  })

  it('ignores a mode string outside the vocabulary', () => {
    // A corrupt log must not become an arbitrary mode handed to the writer.
    expect(sessionSandboxMode([{ type: 'sandbox/mode', data: { mode: 'yolo' } }])).toBeUndefined()
    expect(sessionSandboxMode([{ type: 'sandbox/mode', data: { mode: 7 } }])).toBeUndefined()
  })
})

describe('writeTextFile', () => {
  const fs = () => ({
    async resolve(path) {
      return { targetKey: path, displayPath: path }
    },
    async stat() {
      return undefined
    },
    async writeText() {
      return { operation: 'create' }
    },
  })

  it('carries the session and its recorded mode into the policy request', async () => {
    const requests = []
    const session = { id: 'abc' }
    const services = {
      fs: fs(),
      sessions: { get: (id) => (id === 'abc' || id === 'session-abc' ? session : undefined) },
      sandboxPolicy: {
        resolve(request) {
          requests.push(request)
          return { mode: request.mode }
        },
      },
    }
    await writeTextFile(services, '/tmp/out/x.txt', 'body', undefined, { sessionId: 'abc', mode: 'danger-full-access' })
    expect(requests).toEqual([{ session, mode: 'danger-full-access' }])
  })

  it('omits a session it cannot find rather than inventing one', async () => {
    const requests = []
    const services = {
      fs: fs(),
      sessions: { get: () => undefined },
      sandboxPolicy: {
        resolve(request) {
          requests.push(request)
          return undefined
        },
      },
    }
    await writeTextFile(services, '/tmp/out/x.txt', 'body')
    expect(requests).toEqual([{}])
  })

  it('turns a sandbox refusal into an explanation that names the mode', async () => {
    const services = {
      fs: {
        ...fs(),
        async writeText() {
          throw new Error('cannot write "X:\\x.txt": file access denied under workspace-write mode')
        },
      },
    }
    const failure = await writeTextFile(services, 'X:\\x.txt', 'body').catch((error) => error)
    expect(failure.name).toBe('ExportSandboxDenied')
    expect(failure.message).toContain('workspace-write')
    // The cause stays attached so nothing is lost.
    expect(failure.cause).toBeInstanceOf(Error)
  })

  it('passes a non-sandbox failure through unchanged', async () => {
    const services = {
      fs: {
        ...fs(),
        async writeText() {
          throw new Error('disk on fire')
        },
      },
    }
    const failure = await writeTextFile(services, '/tmp/x.txt', 'body').catch((error) => error)
    expect(failure.message).toBe('disk on fire')
    expect(failure.name).toBe('Error')
  })
})

describe('dshHome', () => {
  const home = join(homedir(), '.dsh')

  it('falls back to ~/.dsh for every unusable spelling', () => {
    for (const value of [undefined, '', '   ', 'undefined', 'null', 'UNDEFINED', 'Null']) {
      expect(dshHome({ DSH_HOME: value }), String(value)).toBe(home)
    }
  })

  it('honours an explicit home', () => {
    expect(dshHome({ DSH_HOME: '/tmp/custom-dsh' })).toBe(POSIX_TMP)
  })

  it('expands a tilde prefix', () => {
    expect(dshHome({ DSH_HOME: '~/alt-dsh' })).toBe(join(homedir(), 'alt-dsh'))
    expect(dshHome({ DSH_HOME: '~' })).toBe(homedir())
  })

  it('makes sessions a child of the resolved home', () => {
    expect(join(dshHome({ DSH_HOME: '/tmp/custom-dsh' }), 'sessions')).toBe(join(POSIX_TMP, 'sessions'))
  })

  it('reads the real environment when none is injected', () => {
    expect(dshHome()).toBe(join(dshHome(process.env)))
  })
})
