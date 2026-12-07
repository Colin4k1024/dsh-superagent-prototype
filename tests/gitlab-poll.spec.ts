/** Contract of the GitLab read helpers and one polling round: stream cursors, note filtering and Trigger intake. */
import { describe, expect, it, vi } from 'vitest'
import type { SourceContext } from '../src/sources/host.ts'
import type { Commands } from '../src/infra/commands.ts'
import type { Trigger } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { readIssues, readNotes, readTodos } from '../src/sources/gitlab-read.ts'
import { pollApprovals, pollRound } from '../src/sources/gitlab.ts'
import { testDeployment } from './fixtures/deployment.ts'

const deployment = testDeployment({ github: { cli: '', login: '', noreply: '' },
  forge: { kind: 'gitlab', repository: 'group/app', cli: '/opt/glab', login: 'agent-bot', commitEmail: '', host: 'https://gitlab.example.com', projectId: 42 },
  gitlab: { host: 'https://gitlab.example.com', project: 'group/app', projectId: 42, cli: '/opt/glab', login: 'agent-bot', commitEmail: '' } })
const note = (id: number, at: string, overrides: Record<string, unknown> = {}) =>
  ({ id, body: `note ${id}`, author: { id: 1, username: 'alice' }, created_at: at, updated_at: at, ...overrides })
const issue = { id: 1, iid: 7, title: 'Fix', description: 'please fix', state: 'opened', created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(), web_url: 'https://gitlab.example.com/group/app/-/issues/7', author: { id: 1, username: 'alice' }, labels: ['agent-ready'] }
const config = { host: 'https://gitlab.example.com', project: 'group/app', cli: '/opt/glab', commitEmail: '', pollSeconds: 60,
  failuresBeforeError: 3, mentionLookbackSeconds: 900, threadFailuresBeforeQuarantine: 3, observeIssues: true, observeMrs: false,
  observeComments: false, observeCi: false, autoLabels: ['agent-ready'] }

describe('GitLab reads', () => {
  it('filters notes by the cursor and skips system notes', async () => {
    const commands = { gitlabPages: vi.fn(async () => [note(3, '2026-09-09T00:10:00Z'), note(2, '2026-09-09T00:04:00Z'),
      note(1, '2026-09-09T00:10:00Z', { system: true })]) } as unknown as Commands
    expect(await readNotes(commands, 'mr', 7, '2026-09-09T00:05:00Z')).toEqual([note(3, '2026-09-09T00:10:00Z')])
  })
  it('asks for updated Issues and pending todos on their own API paths', async () => {
    const commands = { gitlabPages: vi.fn(async () => []), gitlabRootPages: vi.fn(async () => []) } as unknown as Commands
    await readIssues(commands, '2026-09-09T00:00:00Z')
    expect(commands.gitlabPages).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('updated_after=2026-09-09T00%3A00%3A00Z'))
    await readTodos(commands)
    expect(commands.gitlabRootPages).toHaveBeenCalledWith(expect.anything(), 'todos?state=pending&per_page=100')
  })
})

describe('GitLab polling round', () => {
  // S6 修复测试的共同时钟：poll 游标含 900s mention lookback——item 创建后
  // 15 分钟内都算新 item（body 重发、labels 抑制）；覆盖「旧 item 发 labels」
  // 必须把 Date 推进到 lookback 之外（只 fake Date，不影响定时器）。
  const startRealClock = () => vi.useFakeTimers({ toFake: ['Date'] })
  it('takes in a new Issue and its note, advances the cursors, and deduplicates on a second round', async () => {
    const received: Trigger[] = []
    const state = new Map<string, unknown>()
    const commands = {
      withSignal: () => commands,
      gitlabPages: vi.fn(async (_schema: unknown, path: string) => path.startsWith('issues?') ? [issue] : path.includes('/notes') ? [note(2, new Date().toISOString())] : []),
      gitlabRootPages: vi.fn(async () => []),
      gitlab: vi.fn(),
    } as unknown as Commands
    const ctx = { deployment, commands, ready: Promise.resolve(), configured: () => true, config: () => config,
      receive: async (trigger: Trigger) => { received.push(trigger); return 'stored' }, atomic: (work: () => unknown) => work(),
      state: { get: (key: string) => state.get(key), set: (key: string, value: unknown) => { value === undefined ? state.delete(key) : state.set(key, value) }, keys: () => [] },
      threads: { subscribed: () => [], patch: vi.fn(), get: () => undefined }, tickets: { open: () => [], get: () => undefined, bindThread: vi.fn(), threadClosed: vi.fn() },
      triggers: { get: () => undefined, latest: () => undefined }, report: vi.fn(), notify: vi.fn(), problem: undefined } as unknown as SourceContext
    startRealClock()
    const round = await pollRound(ctx, new AbortController().signal)
    // S6 修复 + grok 复审整改：创建时带标签的新 item 只发 body（labels trigger
    // 被抑制——同轮双 trigger 有双 ticket 风险，防线在抑制而非 acceptedBefore）。
    expect(round.received).toBe(2)
    expect(received.map(item => item.threads[0]!.id)).toEqual(['issue:7', 'issue:7'])
    expect(received.map(item => item.meta?.['event'])).toEqual(['body', 'note'])
    expect(state.has(KV.gitlab.cursor('gitlab:issue:7'))).toBe(true)
    // 游标语义：cursorAt 含 900s lookback——第二轮游标仍是 round1.started-900s，
    // item 仍在窗口内（body 重发、labels 抑制）；第三轮游标才越过 created_at。
    vi.setSystemTime(Date.now() + 16 * 60_000)
    await pollRound(ctx, new AbortController().signal)
    expect(received, 'lookback 内第二轮：body+note 重发，labels 抑制').toHaveLength(4)
    vi.setSystemTime(Date.now() + 16 * 60_000)
    await pollRound(ctx, new AbortController().signal)
    // 第三轮 = labels + note（note 每轮重发）→ 累计 6
    expect(received).toHaveLength(6)
    const labelTriggers = received.filter(item => item.meta?.['event'] === 'labels')
    expect(labelTriggers, '游标越过 created_at 的旧 item 发标签批准 trigger').toHaveLength(1)
    expect(labelTriggers[0]!.meta?.['labels']).toEqual(['agent-ready'])
    // 第四轮：标签批准 trigger 的 id 跨轮稳定（intake 按 id 去重 = 不二单）。
    vi.setSystemTime(Date.now() + 16 * 60_000)
    await pollRound(ctx, new AbortController().signal)
    const again = received.filter(item => item.meta?.['event'] === 'labels')
    expect(again).toHaveLength(2)
    expect(again[1]!.id).toBe(labelTriggers[0]!.id)
    vi.useRealTimers()
  })

  it('S6 草稿→批准：创建时无标签只发 body；后打标签（created_at < since）仍发标签批准 trigger 接单', async () => {
    // hcode#181 实证缺陷：草稿无标签 → body trigger 入库（eval 不接）；批准后
    // created_at < since 不再重发 body，intake 对同 id duplicate——修复前永远
    // 不接单。本用例固定：第二轮（旧 item + 新标签）必须发出 event=labels 的
    // 新 id trigger。
    const received: Trigger[] = []
    const state = new Map<string, unknown>()
    // created_at 需落在首轮 lookback 窗口内（否则 body trigger 本就不发）
    const createdAt = new Date().toISOString()
    const approvedAt = new Date(Date.now() + 120_000).toISOString()
    const draft: typeof issue = { ...issue, iid: 55, labels: [], created_at: createdAt, updated_at: createdAt }
    const approved = { ...draft, labels: ['agent-ready'], updated_at: approvedAt }
    let current = draft
    const commands = {
      withSignal: () => commands,
      gitlabPages: vi.fn(async (_schema: unknown, path: string) => path.startsWith('issues?') ? [current] : []),
      gitlabRootPages: vi.fn(async () => []),
      gitlab: vi.fn(),
    } as unknown as Commands
    const ctx = { deployment, commands, ready: Promise.resolve(), configured: () => true, config: () => config,
      receive: async (trigger: Trigger) => { received.push(trigger); return 'stored' }, atomic: (work: () => unknown) => work(),
      state: { get: (key: string) => state.get(key), set: (key: string, value: unknown) => { value === undefined ? state.delete(key) : state.set(key, value) }, keys: () => [] },
      threads: { subscribed: () => [], patch: vi.fn(), get: () => undefined }, tickets: { open: () => [], get: () => undefined, bindThread: vi.fn(), threadClosed: vi.fn() },
      triggers: { get: () => undefined, latest: () => undefined }, report: vi.fn(), notify: vi.fn(), problem: undefined } as unknown as SourceContext
    startRealClock()
    await pollRound(ctx, new AbortController().signal)
    expect(received.map(item => item.meta?.['event']), '草稿轮：只有 body trigger（无标签批准）').toEqual(['body'])
    const bodyId = received[0]!.id
    current = approved
    // lookback 窗口内的批准轮：body 重发（labels 抑制）；游标越过 created_at
    // 后的轮次才发标签批准 trigger（旧 item 路径）。
    vi.setSystemTime(Date.now() + 16 * 60_000)
    await pollRound(ctx, new AbortController().signal)
    vi.setSystemTime(Date.now() + 16 * 60_000)
    await pollRound(ctx, new AbortController().signal)
    const labelTriggers = received.filter(item => item.meta?.['event'] === 'labels')
    expect(labelTriggers, '批准轮：旧 item 也发标签批准 trigger').toHaveLength(1)
    expect(labelTriggers[0]!.id, '标签批准 trigger 有独立 id（不被 body 的 intake 去重吞掉）').not.toBe(bodyId)
    expect(labelTriggers[0]!.at, 'at 取 updated_at（批准时刻近似）').toBe(approvedAt)
    expect(labelTriggers[0]!.human, '真人作者——可进 eval 接单').toBe(true)
    expect(labelTriggers[0]!.meta?.['labels']).toEqual(['agent-ready'])
    // 再一轮：标签未变 → 同 id（生产 intake duplicate，不重复接单）
    vi.setSystemTime(Date.now() + 16 * 60_000)
    await pollRound(ctx, new AbortController().signal)
    const allLabelTriggers = received.filter(item => item.meta?.['event'] === 'labels')
    expect(allLabelTriggers, '后续轮各发一次（采集器可见；生产 intake 去重）').toHaveLength(2)
    expect(allLabelTriggers[1]!.id, '同 id = 幂等键稳定').toBe(labelTriggers[0]!.id)
    vi.useRealTimers()
  })

  it('S6：bot 作者的带标签 Issue 的标签批准 trigger 依旧 human:false（I03 不被标签绕过）', async () => {
    const botIssue = { ...issue, author: { id: 99, username: 'project_42_bot_abc', bot: true } }
    const { labelApprovalTrigger } = await import('../src/sources/gitlab-trigger.ts')
    const trigger = labelApprovalTrigger(botIssue, 'issue', 'agent-bot', ['agent-ready'])
    expect(trigger).toBeDefined()
    expect(trigger!.human, 'bot 作者 → human:false（eval 不接，与 body trigger 同判据）').toBe(false)
  })

  it('S6：无 autoLabel 命中不发标签批准 trigger；MR 对称路径同语义', async () => {
    const { labelApprovalTrigger } = await import('../src/sources/gitlab-trigger.ts')
    expect(labelApprovalTrigger({ ...issue, labels: ['docs'] }, 'issue', 'agent-bot', ['agent-ready'])).toBeUndefined()
    expect(labelApprovalTrigger({ ...issue, labels: [] }, 'issue', 'agent-bot', ['agent-ready'])).toBeUndefined()
    const mr = { ...issue, source_branch: 'feat/x', target_branch: 'main', labels: ['agent-ready'] }
    const mrTrigger = labelApprovalTrigger(mr, 'mr', 'agent-bot', ['agent-ready'])
    expect(mrTrigger).toBeDefined()
    expect(mrTrigger!.threads[0]!.id).toBe('mr:7')
    expect(mrTrigger!.meta?.['event']).toBe('labels')
  })
})

describe('GitLab approval polling', () => {
  const approver = (username: string, id: number) => ({ id, username, bot: false })
  const mr = { iid: 12, web_url: 'https://gitlab.example.com/group/app/-/merge_requests/12' } as Parameters<typeof pollApprovals>[3]
  const round = () => ({ started: new Date().toISOString(), received: 0 })
  const ctxOf = (received: Trigger[], state: Map<string, unknown>) => ({ receive: async (trigger: Trigger) => { received.push(trigger); return 'stored' },
    state: { get: (key: string) => state.get(key), set: (key: string, value: unknown) => { value === undefined ? state.delete(key) : state.set(key, value) } } } as unknown as SourceContext)

  it('emits approvals already present on the first observation, then deduplicates the second round', async () => {
    const commands = { gitlab: vi.fn(async () => ({ approved_by: [{ user: approver('fanjia', 2548) }] })) } as unknown as Commands
    const received: Trigger[] = []
    const state = new Map<string, unknown>()
    const ctx = ctxOf(received, state)
    const first = round()
    await pollApprovals(ctx, commands, 12, mr, first)
    expect(first.received).toBe(1)
    expect(received).toHaveLength(1)
    expect(received[0]!.human).toBe(true)
    expect(received[0]!.meta).toMatchObject({ item: 'mr', iid: 12, event: 'approval', approver: 'fanjia' })
    expect(state.get(KV.gitlab.approvals(12))).toEqual(['fanjia'])
    // A second observation of the same approval is not a new event.
    const second = round()
    await pollApprovals(ctx, commands, 12, mr, second)
    expect(second.received).toBe(0)
    expect(received).toHaveLength(1)
  })

  it('emits only approvers not already in the recorded set', async () => {
    const commands = { gitlab: vi.fn(async () => ({ approved_by: [{ user: approver('fanjia', 2548) }, { user: approver('bob', 9) }] })) } as unknown as Commands
    const received: Trigger[] = []
    const state = new Map<string, unknown>([[KV.gitlab.approvals(12), ['fanjia']]])
    const ctx = ctxOf(received, state)
    const once = round()
    await pollApprovals(ctx, commands, 12, mr, once)
    expect(once.received).toBe(1)
    expect(received.map(item => item.meta.approver)).toEqual(['bob'])
    expect(state.get(KV.gitlab.approvals(12))).toEqual(['fanjia', 'bob'])
  })
})
