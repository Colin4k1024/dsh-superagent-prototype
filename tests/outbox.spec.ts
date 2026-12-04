/** Outbox delivery when processing is paused or a Source kind registers late. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { OutboundMessage } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import type { SourceKind } from '../src/sources/kind.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
async function at(ms: number) {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms })
  try { await h.runtime.pump(); await h.runtime.sendReplies() } finally { vi.useRealTimers() }
}

it('holds every message while processing is paused, and sends it once processing resumes', async () => {
  const lark = vi.mocked(Commands.prototype.lark)
  await h.runtime.settings.pause(true, 'panel')
  lark.mockClear()
  h.runtime.outbox.send({ id: 'held', channel: feishu('1', 'x').channel!, text: '已合并。', kind: 'notice' })
  await h.runtime.sendReplies()
  expect([h.runtime.outbox.status('held'), lark.mock.calls.length]).toEqual(['pending', 0])
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.sendReplies()
  expect(h.runtime.outbox.status('held')).toBe('sent')
  expect(JSON.stringify(lark.mock.calls)).toContain('已合并。')
})

it('keeps a message for a Source that is not installed waiting, and sends it once the Source\'s kind registers', async () => {
  const sent: OutboundMessage[] = []
  const probe: SourceKind<Record<string, never>> = { kind: 'probe', title: { zh: '探针', en: 'Probe' }, description: { zh: '', en: '' }, health: [],
    schema: z.object({}).strict(), fields: [],
    channel: { send: async (_host, message) => { sent.push(message); return 'sent' }, link: () => ({ url: '', label: { zh: '探针', en: 'Probe' } }) } }
  h.runtime.outbox.send({ id: 'waiting', channel: { source: 'probe', thread: 'probe:1', address: {} }, text: 'Done', kind: 'reply' })
  await h.runtime.sendReplies()
  expect([h.runtime.outbox.status('waiting'), h.runtime.health.reply?.state]).toEqual(['pending', 'ready'])
  h.runtime.sources.register(probe)
  // A message whose Source was not installed is tried again after 5 seconds.
  await at(5000)
  expect([h.runtime.outbox.status('waiting'), sent.map(message => message.id)]).toEqual(['sent', ['waiting']])
})

it('keeps a receipt pending when its send fails, so an unknown outcome is never auto-success, and delivers it on the next try (S4: 结果未知记 UNKNOWN，先查 receipt 再决定)', async () => {
  const lark = vi.mocked(Commands.prototype.lark)
  const message: OutboundMessage = { id: 'unknown-1', channel: feishu('1', 'x').channel!, text: '已完成。', kind: 'reply' }
  lark.mockImplementationOnce(async () => { throw new Error('gateway timeout') })
  h.runtime.outbox.send(message)
  await h.runtime.sendReplies()
  // The send timed out with an unknown outcome: the receipt stays pending (the record of UNKNOWN), never auto-sent.
  expect(h.runtime.outbox.status('unknown-1')).toBe('pending')
  // The next retry round (the reply effect's 5s backoff) consults the receipt and delivers again;
  // the record settles only on a known result.
  await at(5000)
  expect(h.runtime.outbox.status('unknown-1')).toBe('sent')
  expect(JSON.stringify(lark.mock.calls)).toContain('已完成。')
})

it('records one receipt for a duplicate message id, so the comment is sent once (S4: 评论 receipt 已存在时不第二次发送)', async () => {
  const lark = vi.mocked(Commands.prototype.lark)
  lark.mockClear()
  const message: OutboundMessage = { id: 'once-1', channel: feishu('1', 'x').channel!, text: '评论一次。', kind: 'reply' }
  h.runtime.outbox.send(message)
  // A retry of the same message id (result unknown, worker sent it again) records no second receipt.
  h.runtime.outbox.send({ ...message, text: '评论一次。' })
  await h.runtime.pump(); await h.runtime.sendReplies()
  expect(h.runtime.outbox.status('once-1')).toBe('sent')
  expect(lark.mock.calls.filter(args => JSON.stringify(args).includes('评论一次。'))).toHaveLength(1)
})
