/**
 * Stream cards for DeepSeek Harness.
 *
 * A Session in stream mode treats every new human message as an independent
 * card: at the first step of each turn, every earlier card is replaced on the
 * model-visible surface by one short boundary note, so the model answers the
 * new message with a fresh context. Nothing is deleted. The human transcript
 * still shows every card, the Session log keeps them all, and `/keep` saves a
 * card worth keeping as a Markdown note in a vault directory.
 *
 * Sessions are in default mode unless `/stream on` (or `defaultOn`) says
 * otherwise, so long-running project Sessions keep their full history.
 *
 * Commands:
 * - `/stream [on|off]` switches stream mode for this Session, or shows it.
 * - `/cards` lists the recent cards of this Session.
 * - `/keep [n]` saves card `n` (1 = newest; default: newest answered card).
 *
 * @module dsh-stream-cards
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { CommandDefinitionId, CommandResult } from '@deepseek-ai/dsh-commands'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import type { Session, SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { z as zod } from 'zod'
import type { ZodType } from 'zod'
import {
  BOUNDARY_SOURCE,
  KEEP_RECORD,
  MODE_RECORD,
  applyEvent,
  cardFileName,
  initState,
  listCards,
  pickCard,
  renderCardMarkdown,
  type Card,
  type StreamState,
} from './cards.ts'

export * from './cards.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'stream-cards': { kind: 'stream-cards' } & ContextFormed
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:dsh-stream-cards/mode': { on: boolean }
    'plugin:dsh-stream-cards/kept': { cardSeq: number; file: string }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    streamCards: StreamCards
  }
}

/** Deployment configuration, set from `cordis.yml`. */
export interface StreamCardsConfig {
  /** Whether Sessions without an explicit `/stream` choice start in stream mode. */
  defaultOn: boolean
  /** Directory where `/keep` writes Markdown notes; `~` expands to the home directory. */
  vaultDir: string
  /** Model-only note that replaces earlier cards at each new card. */
  boundaryText: string
  /** How many recent cards each Session remembers for `/cards` and `/keep`. */
  maxCards: number
  /** How many cards `/cards` lists. */
  listLimit: number
}

const DEFAULT_BOUNDARY = [
  '<system-reminder>',
  'Stream mode: each user message in this session is an independent card.',
  'Earlier cards are hidden from you on purpose. Answer only the message that follows,',
  'without assuming any earlier context.',
  '</system-reminder>',
].join('\n')

const NAME = 'dsh-stream-cards'

const cardSchema: ZodType<Card> = zod.object({
  seq: zod.number(),
  turn: zod.number(),
  time: zod.number(),
  prompt: zod.string(),
  reply: zod.string(),
})

const stateSchema: ZodType<StreamState> = zod.object({
  on: zod.boolean().nullable(),
  cards: zod.array(cardSchema),
  boundarySeq: zod.number().nullable(),
  kept: zod.array(zod.number()),
  openTurn: zod.number().nullable(),
})

const DEFAULTS: StreamCardsConfig = {
  defaultOn: false,
  vaultDir: '~/dsh-stream-vault',
  boundaryText: DEFAULT_BOUNDARY,
  maxCards: 200,
  listLimit: 10,
}

/**
 * Fill defaults and validate configuration. Unknown keys and wrong types fail
 * the plugin load instead of being ignored.
 * @param config - raw `config` from `cordis.yml`.
 * @returns the complete configuration.
 */
export function resolveConfig(config: Partial<StreamCardsConfig>): StreamCardsConfig {
  const unknown = Object.keys(config).filter(key => !Object.hasOwn(DEFAULTS, key))
  if (unknown.length > 0) {
    throw new Error(`${NAME}: unknown config key(s) ${unknown.join(', ')}; expected ${Object.keys(DEFAULTS).join(', ')}`)
  }
  const resolved = { ...DEFAULTS, ...config }
  if (typeof resolved.defaultOn !== 'boolean') throw new Error(`${NAME}: defaultOn must be a boolean`)
  for (const key of ['vaultDir', 'boundaryText'] as const) {
    if (typeof resolved[key] !== 'string' || resolved[key].trim() === '') throw new Error(`${NAME}: ${key} must be a non-empty string`)
  }
  for (const key of ['maxCards', 'listLimit'] as const) {
    if (!Number.isInteger(resolved[key]) || resolved[key] < 1) throw new Error(`${NAME}: ${key} must be a positive integer`)
  }
  return resolved
}

/** Expand a leading `~` and resolve to an absolute path. */
export function resolveVaultDir(dir: string): string {
  if (dir === '~') return homedir()
  if (dir.startsWith('~/') || dir.startsWith('~\\')) return join(homedir(), dir.slice(2))
  return resolve(dir)
}

/** `ctx.streamCards`: stream-mode state, the context boundary, and the three commands. */
export class StreamCards extends Service {
  static inject = ['sessionProjections', 'agents']

  private readonly config: StreamCardsConfig
  private handle: ProjectionHandle<StreamState> | undefined

  constructor(ctx: Context, config: Partial<StreamCardsConfig> = {}) {
    super(ctx, 'streamCards')
    this.config = resolveConfig(config)
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    const maxCards = this.config.maxCards
    this.handle = await ctx.sessionProjections.register({
      key: NAME,
      stateVersion: 1,
      stateSchema,
      init: () => initState(),
      apply: (state, event) => applyEvent(state, event, maxCards),
    })

    // Runs before the default handler, so the runtime-context snapshot the
    // loop projects in `next()` already sees the hidden surface and is
    // re-sent with the new card.
    ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next): Promise<PreStepDecision> => {
      if (!signal.aborted) {
        try {
          this.hideEarlierCards(agent, messages, step)
        } catch (error: unknown) {
          ctx.logger.warn(`${NAME}: could not hide earlier cards; this card keeps full context: %o`, error)
        }
      }
      return next()
    })

    ctx.inject(['commands'], (commandCtx) => {
      commandCtx.commands.register({
        definitionId: `${NAME}/stream` as CommandDefinitionId,
        name: 'stream',
        description: 'Answer each message as an independent card (on/off)',
        input: { hint: '[on|off]' },
        handler: ({ agent, rawInput }) => this.streamCommand(agent, rawInput.trim()),
      })
      commandCtx.commands.register({
        definitionId: `${NAME}/cards` as CommandDefinitionId,
        name: 'cards',
        description: 'List recent cards in this session',
        handler: ({ agent }) => ({
          kind: 'success',
          text: listCards(this.state(agent.session).cards, this.state(agent.session).kept, this.config.listLimit),
        }),
      })
      commandCtx.commands.register({
        definitionId: `${NAME}/keep` as CommandDefinitionId,
        name: 'keep',
        description: 'Save a card as a Markdown note (1 = newest)',
        input: { hint: '[n]' },
        handler: ({ agent, rawInput }) => this.keepCommand(agent, rawInput.trim()),
      })
    })
  }

  /**
   * Projected stream state of a Session.
   * @param session - the Session to read.
   * @returns its current state.
   */
  state(session: Session): StreamState {
    if (this.handle === undefined) throw new Error(`${NAME} is not ready; await plugin activation first`)
    return this.handle.stateOf(session)
  }

  /**
   * Whether a Session currently answers in stream mode.
   * @param session - the Session to read.
   * @returns the explicit choice, or the configured default.
   */
  isOn(session: Session): boolean {
    return this.state(session).on ?? this.config.defaultOn
  }

  /**
   * Switch stream mode for a Session. The choice is logged, so it survives
   * reloads and forks; it takes effect at the next new message.
   * @param session - the Session to switch.
   * @param on - whether stream mode should be on.
   * @returns whether anything changed.
   */
  setMode(session: Session, on: boolean): boolean {
    if (this.isOn(session) === on && this.state(session).on !== null) return false
    appendPluginRecord(session, MODE_RECORD, { on })
    return true
  }

  /**
   * Save one card to the vault and log that it was kept.
   * @param session - the Session holding the card.
   * @param card - the card to save.
   * @returns the absolute path written.
   */
  async keep(session: Session, card: Card): Promise<string> {
    const dir = resolveVaultDir(this.config.vaultDir)
    await mkdir(dir, { recursive: true })
    const body = renderCardMarkdown(card, String(session.id))
    const base = cardFileName(card).replace(/\.md$/, '')
    let path = ''
    for (let attempt = 1; ; attempt++) {
      path = join(dir, attempt === 1 ? `${base}.md` : `${base}-${attempt}.md`)
      try {
        await writeFile(path, body, { encoding: 'utf8', flag: 'wx' })
        break
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 100) throw error
      }
    }
    appendPluginRecord(session, KEEP_RECORD, { cardSeq: card.seq, file: path })
    return path
  }

  /**
   * Replace every earlier surface node after the system prompt with one
   * model-only boundary note. Only the first step of a turn that a human
   * message opened qualifies; tool-loop steps and automatic turns keep their
   * context.
   */
  private hideEarlierCards(agent: Agent, messages: readonly UserMessage[], step: number): void {
    if (step !== 1) return
    if (!messages.some(message => message.source.kind === 'user')) return
    const session = agent.session
    if (!this.isOn(session)) return
    const surface = session.surface
    const nodes = surface.nodes
    const systemSeqs = new Set(surface.systemNodes.map(node => node.seq))
    const first = nodes[0]
    const start = first !== undefined && systemSeqs.has(first) ? 1 : 0
    const hidden = nodes.slice(start)
    const startSeq = hidden[0]
    const endSeq = hidden.at(-1)
    if (startSeq === undefined || endSeq === undefined) return
    // Nothing new since the last boundary: do not stack another one.
    if (hidden.length === 1 && startSeq === this.state(session).boundarySeq) return
    const boundary = createUserMessage({
      content: [{ type: 'text', text: this.config.boundaryText }],
      source: { kind: BOUNDARY_SOURCE, form: 'notice', summary: 'Earlier cards hidden (stream mode)' },
    })
    session.append('user/message', boundary, {
      surfaceOp: { op: 'replace', startSeq, endSeq },
      sourceEventSeqs: [...hidden] as SessionSeq[],
    })
  }

  private streamCommand(agent: Agent, arg: string): CommandResult {
    const session = agent.session
    if (arg === '') {
      return {
        kind: 'success',
        text: this.isOn(session)
          ? 'Stream mode is ON: every new message is an independent card. Use /stream off to keep context.'
          : 'Stream mode is OFF: this session keeps its full history. Use /stream on for independent cards.',
      }
    }
    if (arg !== 'on' && arg !== 'off') return { kind: 'error', text: 'Usage: /stream [on|off]' }
    const on = arg === 'on'
    const changed = this.setMode(session, on)
    if (on) {
      return {
        kind: 'success',
        text: changed
          ? 'Stream mode ON. From your next message, each message is answered as an independent card. /keep saves one.'
          : 'Stream mode is already on.',
      }
    }
    return {
      kind: 'success',
      text: changed
        ? 'Stream mode OFF. The latest card stays in context, so you can keep talking about it as a normal thread.'
        : 'Stream mode is already off.',
    }
  }

  private async keepCommand(agent: Agent, arg: string): Promise<CommandResult> {
    let position: number | undefined
    if (arg !== '') {
      position = Number(arg)
      if (!Number.isInteger(position) || position < 1) return { kind: 'error', text: 'Usage: /keep [n]  (n = 1 for the newest card, see /cards)' }
    }
    const state = this.state(agent.session)
    const card = pickCard(state.cards, position)
    if (card === undefined) {
      return {
        kind: 'error',
        text: position === undefined ? 'No answered card to keep yet.' : `No card #${position}. See /cards.`,
      }
    }
    const path = await this.keep(agent.session, card)
    return { kind: 'success', text: `Kept → ${path}` }
  }
}

export default StreamCards
