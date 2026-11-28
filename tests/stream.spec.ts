/**
 * Full-loop integration: a scripted mock model drives the real agent loop,
 * Session log, projections, and command registry with the stream-cards
 * plugin mounted. Only the model is mocked.
 */
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, type GenerateOptions, type Message } from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { brandString } from '@deepseek-ai/dsh-brand'
import { MockAdapter, textResponse, toolCallResponse } from '../../../packages/core/agent-loop/tests/mock-adapter.ts'
import StreamCards, { resolveConfig, type StreamCardsConfig } from '../src/index.ts'

const contexts: Context[] = []
const dirs: string[] = []

afterEach(async () => {
  await Promise.allSettled(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.allSettled(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function harness(adapter: MockAdapter, config: Record<string, unknown> = {}): Promise<{ ctx: Context; vault: string }> {
  const vault = await mkdtemp(join(tmpdir(), 'stream-vault-'))
  dirs.push(vault)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(StreamCards, { vaultDir: vault, ...config } as Partial<StreamCardsConfig>)
  ctx.llm.registerAdapter(['mock'], adapter)
  ctx.systemPrompt.section({ name: 'test:base', order: 0, text: () => 'You are a test assistant.' })
  ctx.tools.register(defineContentToolFixture({
    name: 'lookup',
    description: 'test tool',
    parameters: {},
    execute: () => Promise.resolve([{ type: 'text', text: 'looked up' }]),
  }))
  return { ctx, vault }
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

async function say(ctx: Context, agent: Agent, text: string): Promise<void> {
  const idle = waitForIdle(ctx, agent)
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
  await idle
}

async function command(ctx: Context, agent: Agent, line: string): Promise<string> {
  const execution = await ctx.commands.execute(agent, line, [], new AbortController().signal)
  if (execution === undefined) throw new Error(`command did not resolve: ${line}`)
  const { result } = execution
  if (result.kind === 'error') throw new Error(result.text)
  return result.text ?? ''
}

function textOf(message: Pick<Message, 'content'>): string {
  return message.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

/** Every non-system text the model saw in one request. */
function requestTexts(request: GenerateOptions | undefined): string[] {
  return (request?.messages ?? []).filter(message => message.role !== 'system').map(message => textOf(message as Message))
}

describe('config', () => {
  it('fills defaults and fails loud on bad config', () => {
    expect(resolveConfig({})).toMatchObject({ defaultOn: false, vaultDir: '~/dsh-stream-vault', maxCards: 200, listLimit: 10 })
    expect(() => resolveConfig({ vaultdir: 'x' } as Partial<StreamCardsConfig>)).toThrow('unknown config key(s) vaultdir')
    expect(() => resolveConfig({ maxCards: 0 })).toThrow('maxCards must be a positive integer')
    expect(() => resolveConfig({ vaultDir: ' ' })).toThrow('vaultDir must be a non-empty string')
    expect(() => resolveConfig({ defaultOn: 'yes' as unknown as boolean })).toThrow('defaultOn must be a boolean')
  })
})

describe('stream cards through the agent loop', () => {
  it('default mode keeps full history (project sessions are untouched)', async () => {
    const adapter = new MockAdapter([textResponse('A1'), textResponse('A2')])
    const { ctx } = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('default-mode'), { provider: 'mock', model: 'mock' })
    await say(ctx, agent, 'first question')
    await say(ctx, agent, 'second question')
    const seen = requestTexts(adapter.requests.at(-1)).join('\n')
    expect(seen).toContain('first question')
    expect(seen).toContain('A1')
    expect(seen).toContain('second question')
  })

  it('stream mode answers each new message without earlier cards, but the log and transcript keep them', async () => {
    const adapter = new MockAdapter([textResponse('A1'), textResponse('A2'), textResponse('A3')])
    const { ctx } = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('stream-mode'), { provider: 'mock', model: 'mock' })
    expect(await command(ctx, agent, '/stream on')).toContain('Stream mode ON')

    await say(ctx, agent, 'card one')
    await say(ctx, agent, 'card two')
    await say(ctx, agent, 'card three')

    const second = requestTexts(adapter.requests[1]).join('\n')
    expect(second).toContain('card two')
    expect(second).not.toContain('card one')
    expect(second).not.toContain('A1')
    expect(second).toContain('independent card')

    const third = requestTexts(adapter.requests[2]).join('\n')
    expect(third).toContain('card three')
    expect(third).not.toContain('card two')
    expect(third).not.toContain('A2')
    // One boundary at a time: the newest one replaces the previous boundary too.
    expect(third.match(/independent card/g)).toHaveLength(1)

    // Nothing was deleted: the log still has every human prompt.
    const prompts = agent.session.snapshotEvents()
      .flatMap(event => event.type === 'user/message' && event.data.source.kind === 'user' ? [textOf(event.data)] : [])
    expect(prompts).toEqual(['card one', 'card two', 'card three'])

    expect(await command(ctx, agent, '/cards')).toMatch(/^1\. \[.*\] card three\n2\. \[.*\] card two\n3\. \[.*\] card one$/)
  })

  it('tool steps inside one card keep that card\'s context', async () => {
    const adapter = new MockAdapter([
      textResponse('A1'),
      toolCallResponse('call-1', 'lookup', {}, 'Let me check.'),
      textResponse('Found it.'),
    ])
    const { ctx } = await harness(adapter, { defaultOn: true })
    const agent = await ctx.agentLoop.create(brandString<SessionId>('tool-card'), { provider: 'mock', model: 'mock' })
    await say(ctx, agent, 'card one')
    await say(ctx, agent, 'card two needs a tool')
    const toolFollowup = requestTexts(adapter.requests[2]).join('\n')
    expect(toolFollowup).toContain('card two needs a tool')
    expect(toolFollowup).toContain('looked up')
    expect(toolFollowup).not.toContain('card one')
  })

  it('/stream off keeps the latest card in context so it continues as a thread', async () => {
    const adapter = new MockAdapter([textResponse('A1'), textResponse('A2'), textResponse('A3')])
    const { ctx } = await harness(adapter, { defaultOn: true })
    const agent = await ctx.agentLoop.create(brandString<SessionId>('continue-thread'), { provider: 'mock', model: 'mock' })
    await say(ctx, agent, 'card one')
    await say(ctx, agent, 'card two')
    expect(await command(ctx, agent, '/stream off')).toContain('Stream mode OFF')
    await say(ctx, agent, 'follow up on two')
    const seen = requestTexts(adapter.requests[2]).join('\n')
    expect(seen).toContain('card two')
    expect(seen).toContain('A2')
    expect(seen).toContain('follow up on two')
    expect(seen).not.toContain('card one')
  })

  it('/keep writes a Markdown note and marks the card in /cards', async () => {
    const adapter = new MockAdapter([textResponse('Because 240 is not 256.'), textResponse('A2')])
    const { ctx, vault } = await harness(adapter, { defaultOn: true })
    const agent = await ctx.agentLoop.create(brandString<SessionId>('keep-card'), { provider: 'mock', model: 'mock' })
    await say(ctx, agent, '為什麼我的硬碟不是 256?')
    await say(ctx, agent, 'unrelated')

    const kept = await command(ctx, agent, '/keep 2')
    expect(kept).toMatch(/^Kept → /)
    const files = await readdir(vault)
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/^\d{4}-\d{2}-\d{2}_\d{4}_為什麼我的硬碟不是-256\.md$/)
    const note = await readFile(join(vault, files[0] ?? ''), 'utf8')
    expect(note).toContain('## Q\n\n為什麼我的硬碟不是 256?')
    expect(note).toContain('## A\n\nBecause 240 is not 256.')
    expect(await command(ctx, agent, '/cards')).toMatch(/2\. .*為什麼.* ★$/)

    // Keeping the same card twice writes a second file instead of overwriting.
    await command(ctx, agent, '/keep 2')
    expect(await readdir(vault)).toHaveLength(2)
  })

  it('reports usage errors without touching the session', async () => {
    const adapter = new MockAdapter([])
    const { ctx } = await harness(adapter)
    const agent = await ctx.agentLoop.create(brandString<SessionId>('usage'), { provider: 'mock', model: 'mock' })
    await expect(command(ctx, agent, '/stream maybe')).rejects.toThrow('Usage: /stream')
    await expect(command(ctx, agent, '/keep')).rejects.toThrow('No answered card')
    await expect(command(ctx, agent, '/keep zero')).rejects.toThrow('Usage: /keep')
    expect(await command(ctx, agent, '/stream')).toContain('OFF')
  })
})
