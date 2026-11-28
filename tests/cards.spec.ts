import { describe, expect, it } from 'vitest'
import {
  KEEP_RECORD,
  MODE_RECORD,
  applyEvent,
  cardFileName,
  contentText,
  initState,
  listCards,
  pickCard,
  renderCardMarkdown,
  slugOf,
  type FoldEvent,
  type StreamState,
} from '../src/cards.ts'

let seq = 0
function ev(type: string, data: unknown, extra: Partial<FoldEvent> = {}): FoldEvent {
  return { type, seq: seq++, time: Date.UTC(2026, 10, 28, 9, 5), data, ...extra }
}
const user = (text: string) => ev('user/message', { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = (text: string) => ev('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'thinking', text: 'hmm' }, { type: 'text', text }] } })

function fold(events: FoldEvent[], max = 200): StreamState {
  return events.reduce((state, event) => applyEvent(state, event, max), initState())
}

describe('applyEvent', () => {
  it('builds one card per human turn and collects assistant text only', () => {
    seq = 0
    const state = fold([
      ev('turn/start', { turn: 1 }), user('Q1'), assistant('A1'), ev('turn/end', { turn: 1 }),
      ev('turn/start', { turn: 2 }), user('Q2'), assistant('A2 part 1'), assistant('A2 part 2'), ev('turn/end', { turn: 2 }),
    ])
    expect(state.cards.map(card => [card.prompt, card.reply])).toEqual([
      ['Q1', 'A1'],
      ['Q2', 'A2 part 1\n\nA2 part 2'],
    ])
    expect(state.openTurn).toBeNull()
  })

  it('merges steering typed during the same turn into that card', () => {
    seq = 0
    const state = fold([ev('turn/start', { turn: 1 }), user('first'), user('also this'), assistant('ok')])
    expect(state.cards).toHaveLength(1)
    expect(state.cards[0]?.prompt).toBe('first\n\nalso this')
  })

  it('ignores non-human user messages and records boundaries', () => {
    seq = 0
    const boundary = ev('user/message', { content: [{ type: 'text', text: 'x' }], source: { kind: 'stream-cards' } })
    const runtime = ev('user/message', { content: [{ type: 'text', text: 'ctx' }], source: { kind: 'runtime-context' } })
    const state = fold([runtime, boundary])
    expect(state.cards).toHaveLength(0)
    expect(state.boundarySeq).toBe(boundary.seq)
  })

  it('reads mode and keep records only when ignorable, and returns the same reference otherwise', () => {
    seq = 0
    const before = initState()
    expect(applyEvent(before, ev('step/start', {}), 10)).toBe(before)
    expect(applyEvent(before, ev(MODE_RECORD, { on: true }), 10)).toBe(before)
    const on = applyEvent(before, ev(MODE_RECORD, { on: true }, { ignorable: true }), 10)
    expect(on.on).toBe(true)
    const kept = applyEvent(on, ev(KEEP_RECORD, { cardSeq: 7, file: '/x.md' }, { ignorable: true }), 10)
    expect(kept.kept).toEqual([7])
    expect(applyEvent(kept, ev(KEEP_RECORD, { cardSeq: 7, file: '/x.md' }, { ignorable: true }), 10)).toBe(kept)
  })

  it('keeps only the newest maxCards cards', () => {
    seq = 0
    const events: FoldEvent[] = []
    for (let turn = 1; turn <= 5; turn++) events.push(ev('turn/start', { turn }), user(`Q${turn}`), ev('turn/end', { turn }))
    expect(fold(events, 3).cards.map(card => card.prompt)).toEqual(['Q3', 'Q4', 'Q5'])
  })
})

describe('helpers', () => {
  it('renders attachments as placeholders', () => {
    expect(contentText([{ type: 'text', text: 'see' }, { type: 'image' }, { type: 'file', name: 'a.pdf' }])).toBe('see\n[image]\n[file: a.pdf]')
  })

  it('picks the newest answered card by default and counts positions from the newest', () => {
    const cards = [
      { seq: 1, turn: 1, time: 0, prompt: 'a', reply: 'A' },
      { seq: 2, turn: 2, time: 0, prompt: 'b', reply: 'B' },
      { seq: 3, turn: 3, time: 0, prompt: 'c', reply: '' },
    ]
    expect(pickCard(cards, undefined)?.prompt).toBe('b')
    expect(pickCard(cards, 1)?.prompt).toBe('c')
    expect(pickCard(cards, 3)?.prompt).toBe('a')
    expect(pickCard(cards, 4)).toBeUndefined()
    expect(pickCard(cards, 0)).toBeUndefined()
  })

  it('makes Windows-safe slugs and keeps CJK', () => {
    expect(slugOf('為什麼我的硬碟不是 256+256+512???')).toBe('為什麼我的硬碟不是-256+256+512')
    expect(slugOf('a/b\\c:d*e?f"g<h>i|j')).toBe('a-b-c-d-e-f-g-h-i-j')
    expect(slugOf('   ')).toBe('card')
  })

  it('renders a note with front matter and a file name with the local date', () => {
    const card = { seq: 5, turn: 2, time: new Date(2026, 10, 28, 17, 5).getTime(), prompt: 'Why?\nmore', reply: 'Because.' }
    expect(cardFileName(card)).toBe('2026-11-28_1705_Why.md')
    const md = renderCardMarkdown(card, 'sess-1')
    expect(md).toContain('source: dsh-stream-cards')
    expect(md).toContain('session: "sess-1"')
    expect(md).toContain('# Why?')
    expect(md).toContain('## Q\n\nWhy?\nmore')
    expect(md).toContain('## A\n\nBecause.')
  })

  it('lists cards newest first and marks kept ones', () => {
    const cards = [
      { seq: 1, turn: 1, time: new Date(2026, 10, 28, 9, 0).getTime(), prompt: 'old', reply: 'x' },
      { seq: 2, turn: 2, time: new Date(2026, 10, 28, 9, 30).getTime(), prompt: 'new', reply: 'y' },
    ]
    expect(listCards(cards, [1], 10)).toBe('1. [2026-11-28 09:30] new\n2. [2026-11-28 09:00] old ★')
    expect(listCards([], [], 10)).toBe('No cards yet.')
  })
})
