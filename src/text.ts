// dsh-chat-export - transcript model to plain text.
//
// A `.txt` from this plugin is a verbatim content dump: only the text the model
// saw and produced, in log order, with nothing of the plugin's own added. No
// title, no session metadata, no turn headings, no role labels, no indentation,
// no bracket markers - those are reading aids for the rendered formats, and a
// plain-text export that carries them is no longer what the model saw. That is
// the point of the format: it can be diffed against a model context, quoted
// into another one, or grepped without stripping scaffolding first.
//
// Message bodies are reproduced byte for byte, Markdown markers and all.
// Stripping them would mean rewriting the conversation, and a transcript that
// silently edits what was said is worse than one with a few asterisks in it.
//
// Two consequences are deliberate rather than oversights:
//
//   - Such a document has no structure of its own, so nothing here is
//     recoverable by a reader: use Markdown or HTML to read a session, and
//     plain text to take it somewhere else.
//   - A tool result longer than `--limit` is shortened when the transcript is
//     built, so a truly complete dump needs `--limit=0`. The renderer cannot
//     restore what it was never given, and it will not pretend otherwise with a
//     marker, because a marker is exactly the kind of addition this format
//     refuses.

import type { MessagePart, ToolEntry, Transcript, TranscriptEntry } from './types.js'

/** One blank line between entries. The only thing this format adds. */
const SEPARATOR = '\n\n'

/**
 * Drop the newlines at a block's edges.
 *
 * Blank lines are how entries are separated, so trailing ones would run together
 * with the separator into a gap that says nothing. Whitespace at a boundary is
 * separation rather than content; whitespace inside a body is left untouched.
 *
 * @param text - one entry's raw text.
 * @returns the same text without leading or trailing newlines.
 */
function trimEdges(text: string): string {
  return text.replace(/^\n+/u, '').replace(/\n+$/u, '')
}

/**
 * The text of a message's content blocks, in their original order.
 *
 * Reasoning is a content block rather than an event, so it belongs in the same
 * run as the prose. Attachments contribute nothing: a `.txt` has no way to carry
 * an image, and naming one would be the plugin talking.
 *
 * @param parts - the message's parts, already filtered by the content switches.
 * @returns the parts joined by a single newline.
 */
function partsText(parts: readonly MessagePart[]): string {
  const pieces: string[] = []
  for (const part of parts) {
    if (part.type === 'text' || part.type === 'reasoning') pieces.push(part.text)
  }
  return pieces.join('\n')
}

/**
 * One tool call: the arguments the model emitted, then the result it received.
 *
 * Both are recorded exactly as they appear in the log - the arguments are not
 * pretty-printed and neither side is labelled. `name` is omitted on purpose: it
 * is structure rather than content, and inventing a separator to join it to the
 * arguments would be the plugin's formatting again.
 *
 * @param entry - the tool entry whose result may not have arrived yet.
 * @returns the arguments and result as one block.
 */
function toolText(entry: ToolEntry): string {
  const pieces: string[] = []
  if (entry.arguments !== '') pieces.push(entry.arguments)
  const result = entry.result
  if (result !== null && result.text !== '') pieces.push(result.text)
  return pieces.join('\n')
}

/**
 * The content one entry contributes, or an empty string for entries that carry
 * none of the model's text.
 *
 * Turns and notes are left out: a turn boundary and a "this turn was retried"
 * remark describe the log, not the conversation, and neither is visible to the
 * model.
 *
 * Tool traffic is the one switch the transcript builder leaves for the renderer
 * - the other content switches filter at build time - so it is decided here.
 *
 * @param entry - one transcript entry.
 * @param showTools - whether the export asked for tool calls and results.
 * @returns that entry's verbatim text.
 */
function entryText(entry: TranscriptEntry, showTools: boolean): string {
  if (entry.kind === 'system') return entry.text
  if (entry.kind === 'user') return partsText(entry.parts)
  if (entry.kind === 'assistant') return partsText(entry.parts)
  if (entry.kind === 'tool') return showTools ? toolText(entry) : ''
  return ''
}

/**
 * Render a transcript as plain text.
 *
 * @param transcript - the model returned by `buildTranscript`.
 * @returns the entries separated by blank lines, ending in one newline, or an
 *   empty string when the session holds nothing to dump.
 */
export function renderText(transcript: Transcript): string {
  const showTools = transcript.meta.options.tools === true
  const blocks: string[] = []
  for (const entry of transcript.entries) {
    const text = trimEdges(entryText(entry, showTools))
    if (text !== '') blocks.push(text)
  }
  return blocks.length === 0 ? '' : `${blocks.join(SEPARATOR)}\n`
}
