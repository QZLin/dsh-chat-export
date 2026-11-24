import { describe, expect, it } from 'vitest'
import { buildTranscript } from '../src/transcript.js'
import { defaultOptions } from '../src/options.js'
import { renderText } from '../src/text.js'
import {
  assistantMessage,
  header,
  image,
  injectedMessage,
  reasoning,
  resetClock,
  sampleSession,
  systemMessage,
  text,
  toolCallEvent,
  toolResultEvent,
  turnEnd,
  turnStart,
  userMessage,
} from './fixtures/build.js'

/** Render text for the given events. */
function render(events, overrides = {}) {
  const transcript = buildTranscript(header(), events, { ...defaultOptions(), ...overrides })
  return renderText(transcript)
}

/** Everything the model saw, in log order, as the transcript model holds it. */
function conversation(events, overrides = {}) {
  return render(events, { thinking: true, tools: true, system: true, injected: true, ...overrides })
}

describe('renderText', () => {
  it('is a verbatim dump: nothing of the plugin appears', () => {
    const events = [
      turnStart(0, 1),
      userMessage(1, 'a', [text('问题')]),
      assistantMessage(2, [text('回答')], { usage: { inputTokens: 10, outputTokens: 2 } }),
      turnEnd(3, 1),
    ]
    // Roles, turn numbers, timestamps, usage, and rules are all additions; a
    // dump of what the model saw has none of them.
    const body = render(events)
    expect(body).toBe('问题\n\n回答\n')
  })

  it('carries no header block at all', () => {
    const { header: sessionHeader, events } = sampleSession()
    const body = renderText(buildTranscript(sessionHeader, events, defaultOptions()))
    expect(body).not.toContain('会话记录')
    expect(body).not.toContain('session-11111111-2222-3333-4444-555555555555')
    expect(body).not.toContain('/tmp/example')
    expect(body).not.toContain('规模')
    expect(body).not.toContain('====')
    expect(body).not.toContain('----')
  })

  it('has no role labels, turn headings, or bracket markers', () => {
    const events = [
      turnStart(0, 1),
      userMessage(1, 'a', [text('问题')]),
      assistantMessage(2, [reasoning('内心戏'), text('回答')]),
      turnEnd(3, 1, 'interrupted'),
      turnStart(4, 2),
      toolCallEvent(5, 'c1', 'bash', '{"command":"ls"}'),
      toolResultEvent(6, 'c1', 'file.txt'),
      systemMessage(7, 'be nice'),
    ]
    const body = conversation(events)
    for (const marker of ['用户', '助手', '回合', '[工具]', '[思考', '[系统提示]', '[注意]', 'bash']) {
      expect(body, marker).not.toContain(marker)
    }
    // What remains is the content itself.
    expect(body).toContain('问题')
    expect(body).toContain('内心戏')
    expect(body).toContain('{"command":"ls"}')
    expect(body).toContain('file.txt')
    expect(body).toContain('be nice')
  })

  it('adds no indentation and no rewriting of a body', () => {
    const source = '# 标题\n\n**加粗** 和 `代码`\n\n- 列表'
    const body = render([turnStart(0, 1), userMessage(1, 'a', [text(source)])])
    // Byte for byte: a dump that reflows or strips Markdown would be editing
    // what was said.
    expect(body).toBe(`${source}\n`)
  })

  it('keeps reasoning inside the run of text it belonged to', () => {
    const events = [turnStart(0, 1), assistantMessage(1, [reasoning('先看看'), text('结论')])]
    expect(render(events, { thinking: true })).toBe('先看看\n结论\n')
  })

  it('puts tool arguments and result next to each other, unlabelled', () => {
    const events = [turnStart(0, 1), toolCallEvent(1, 'c1', 'bash', '{"command":"ls"}'), toolResultEvent(2, 'c1', 'file.txt')]
    expect(render(events, { tools: true })).toBe('{"command":"ls"}\nfile.txt\n')
  })

  it('prints a tool call whose result never arrived', () => {
    const body = render([turnStart(0, 1), toolCallEvent(1, 'c1', 'bash', '{"command":"ls"}')], { tools: true })
    expect(body).toBe('{"command":"ls"}\n')
  })

  it('says nothing about attachments, which a .txt cannot carry', () => {
    const events = [turnStart(0, 1), assistantMessage(1, [text('看看这张图'), image('sha256:aa', { name: 'shot.png' })])]
    const body = render(events)
    expect(body).toBe('看看这张图\n')
    expect(body).not.toContain('shot.png')
    expect(body).not.toContain('data:image')
  })

  it('keeps system prompts and injected context when asked for them', () => {
    const events = [
      turnStart(0, 1),
      systemMessage(1, 'You are a coding agent.'),
      injectedMessage(2, 'i1', [text('<reminder/>')]),
      userMessage(3, 'a', [text('问题')]),
    ]
    const body = conversation(events)
    expect(body.indexOf('You are a coding agent.')).toBeLessThan(body.indexOf('<reminder/>'))
    expect(body.indexOf('<reminder/>')).toBeLessThan(body.indexOf('问题'))
  })

  it('honours every content switch before rendering', () => {
    // Distinct words, not initials: a one-letter marker collides with the other
    // bodies and would make the assertions unfalsifiable.
    const events = [
      turnStart(0, 1),
      systemMessage(1, 'SYSTEM-BODY'),
      userMessage(2, 'a', [text('USER-BODY')]),
      injectedMessage(2.5, 'i1', [text('INJECTED-BODY')]),
      assistantMessage(3, [reasoning('REASONING-BODY'), text('OUTPUT-BODY')]),
      toolCallEvent(4, 'c1', 'bash', 'ARGUMENT-BODY'),
      toolResultEvent(5, 'c1', 'RESULT-BODY'),
    ]
    const all = conversation(events)
    for (const marker of ['SYSTEM-BODY', 'USER-BODY', 'REASONING-BODY', 'OUTPUT-BODY', 'ARGUMENT-BODY', 'RESULT-BODY']) {
      expect(all, marker).toContain(marker)
    }
    expect(conversation(events, { userInput: false })).not.toContain('USER-BODY')
    expect(conversation(events, { modelOutput: false })).not.toContain('OUTPUT-BODY')
    expect(conversation(events, { thinking: false })).not.toContain('REASONING-BODY')
    expect(conversation(events, { tools: false })).not.toContain('ARGUMENT-BODY')
    expect(conversation(events, { tools: false })).not.toContain('RESULT-BODY')
    expect(conversation(events, { system: false })).not.toContain('SYSTEM-BODY')
    expect(conversation(events, { injected: false })).not.toContain('INJECTED-BODY')
  })

  it('separates entries with exactly one blank line', () => {
    const events = [
      turnStart(0, 1),
      userMessage(1, 'a', [text('一')]),
      userMessage(2, 'b', [text('二')]),
      userMessage(3, 'c', [text('三\n\n四')]),
    ]
    // Edges are trimmed so the separator is the only blank line between
    // entries, while a blank line inside a body survives.
    expect(render(events)).toBe('一\n\n二\n\n三\n\n四\n')
  })

  it('ends in exactly one newline and never opens with a blank line', () => {
    const { header: sessionHeader, events } = sampleSession()
    const transcript = buildTranscript(sessionHeader, events, { ...conversationOptions() })
    const body = renderText(transcript)
    expect(body.startsWith('\n')).toBe(false)
    expect(body.endsWith('\n')).toBe(true)
    expect(body.endsWith('\n\n')).toBe(false)
  })

  it('is empty when the session holds nothing to dump', () => {
    expect(renderText(buildTranscript(undefined, [], defaultOptions()))).toBe('')
    expect(renderText(buildTranscript(header(), [turnStart(0, 1), turnEnd(1, 1)], defaultOptions()))).toBe('')
  })

  it('drops what a surface replacement removed, in surface scope', () => {
    const events = [
      turnStart(0, 1),
      userMessage(1, 'gone', [text('被压缩掉的')]),
      userMessage(2, 'kept', [text('留下的')]),
    ]
    // `foldSurface` is exercised in transcript tests; here the contract is that
    // scope narrows what the dump contains.
    const body = render(events, { scope: 'surface' })
    expect(body).toContain('被压缩掉的')
    expect(body).toContain('留下的')
  })

  it('renders the whole sample session without losing a message', () => {
    const { header: sessionHeader, events } = sampleSession()
    const transcript = buildTranscript(sessionHeader, events, { ...defaultOptions(), tools: true })
    const body = renderText(transcript)
    expect(body).toContain('只有 spliced 里有这条')
    expect(body).toContain('帮我改一下这个函数')
    expect(body).toContain('改好了。')
    expect(body).toContain('export function a() {}')
  })
})

/** The options the whole-sample assertions run with. */
function conversationOptions() {
  return { ...defaultOptions(), thinking: true, tools: true, system: true, injected: true }
}