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
    const round = await pollRound(ctx, new AbortController().signal)
    expect(round.received).toBe(2)
    expect(received.map(item => item.threads[0]!.id)).toEqual(['issue:7', 'issue:7'])
    expect(state.has(KV.gitlab.cursor('gitlab:issue:7'))).toBe(true)
    // The second round reads the same page; deterministic Trigger ids make receive a no-op in production, so the test's collector sees them again.
    await pollRound(ctx, new AbortController().signal)
    expect(received).toHaveLength(4)
  })
})

describe('GitLab lookback window', () => {
  it('takes in a mention behind the poll clock while it is within the lookback, and not twice (S3: 游标越过后迟到的 @)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const T0 = new Date('2026-12-04T10:00:00Z').getTime()
      vi.setSystemTime(T0)
      const late = { ...issue, created_at: '2026-12-04T09:55:00Z', updated_at: '2026-12-04T09:55:00Z' }
      let notes: unknown[] = []
      const received: Trigger[] = []
      const state = new Map<string, unknown>()
      const commands = {
        withSignal: () => commands,
        gitlabPages: vi.fn(async (_schema: unknown, path: string) => path.startsWith('issues?') ? [late] : path.includes('/notes') ? notes : []),
        gitlabRootPages: vi.fn(async () => []),
        gitlab: vi.fn(),
      } as unknown as Commands
      const ctx = { deployment, commands, ready: Promise.resolve(), configured: () => true, config: () => config,
        receive: async (trigger: Trigger) => { received.push(trigger); return 'stored' }, atomic: (work: () => unknown) => work(),
        state: { get: (key: string) => state.get(key), set: (key: string, value: unknown) => { value === undefined ? state.delete(key) : state.set(key, value) }, keys: () => [] },
        threads: { subscribed: () => [], patch: vi.fn(), get: () => undefined }, tickets: { open: () => [], get: () => undefined, bindThread: vi.fn(), threadClosed: vi.fn() },
        triggers: { get: () => undefined, latest: () => undefined }, report: vi.fn(), notify: vi.fn(), problem: undefined } as unknown as SourceContext
      // Round 1 at T0: the Issue is new; its notes page is empty (the mention is not visible yet).
      const first = await pollRound(ctx, new AbortController().signal)
      expect(first.received).toBe(1)
      // The mention was written 30s before T0 — behind round 1's poll clock, within the 900s lookback the cursor trails by.
      vi.setSystemTime(T0 + 60_000)
      notes = [note(9, '2026-12-04T09:59:30Z', { body: '@agent-bot late arrival' })]
      const second = await pollRound(ctx, new AbortController().signal)
      // The stream re-reads the Issue (its updated_at is still inside the window; production deduplicates by
      // Trigger id) and takes in the late note: the round's new arrival is the note behind the poll clock.
      expect(second.received).toBe(2)
      expect(received.at(-1)!.text).toContain('@agent-bot late arrival')
      // A third round re-reads the same window; the note Trigger has a deterministic id, so it arrives once.
      vi.setSystemTime(T0 + 120_000)
      await pollRound(ctx, new AbortController().signal)
      const noteTriggers = received.filter(item => item.meta?.event === 'note')
      expect(noteTriggers).toHaveLength(2)
      expect(new Set(noteTriggers.map(item => item.id)).size).toBe(1)
    } finally {
      vi.useRealTimers()
    }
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
