/** A worker's background work in DSH: waiting for its shell jobs and subagents, and stopping them. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, vi } from 'vitest'
import { stopSubagents, untilQuiet } from '../src/executor/background.ts'
import { jobRegistry } from './fixtures/host.ts'

/** A context with DSH's job registry and subagents, and an idle worker agent with one live subagent, `child-1`. */
function setup(waitForTreeWork: (agent: Agent) => Promise<boolean>) {
  const jobs = jobRegistry()
  const agent = { id: 'worker-t1', status: 'idle', whenIdle: async () => {}, inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn() } as unknown as
    Agent & { status: string; cancel: ReturnType<typeof vi.fn> }
  const subagents = { waitForTreeWork: vi.fn(waitForTreeWork), listDescendants: async () => [{ kind: 'child', id: 'child-1', activity: 'running' }], interrupt: vi.fn() }
  const services: Record<string, unknown> = { jobs: jobs.service, subagents }
  const ctx = { get: (name: string) => services[name], agents: { get: () => agent } } as unknown as Context
  return { ctx, agent, jobs, subagents }
}

it('is not quiet when an end during the subagent check woke the worker, whose own idle looks again', async () => {
  const { ctx, agent, jobs } = setup(async () => {
    // The job settles meanwhile, and its end wakes the worker.
    jobs.end(id); (agent as { status: string }).status = 'running'
    return false
  })
  const id = jobs.run('worker-t1')
  expect(await untilQuiet(ctx, agent, new AbortController().signal)).toBe(false)
})

it('stops waiting for subagents that never settle once the host stops', async () => {
  let joining!: () => void
  const joined = new Promise<void>(resolve => { joining = resolve })
  const { ctx, agent } = setup(() => { joining(); return new Promise(() => {}) })
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  // The host stops while the wait for its subagents runs.
  await joined
  stop.abort()
  expect(await quiet).toBe(false)
})

it('looks at the jobs only when one ends, not at each output of a noisy one', async () => {
  const { ctx, agent, jobs } = setup(async () => false)
  const id = jobs.run('worker-t1')
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  await new Promise(resolve => setTimeout(resolve, 0))
  const looked = jobs.service.list.mock.calls.length
  for (let line = 0; line < 100; line++) jobs.output(id)
  expect(jobs.service.list.mock.calls.length).toBe(looked)
  jobs.end(id)
  expect(await quiet).toBe(true)
})

it('joins a worker\'s subagents once for the looks that wait on them, as DSH cannot cancel the join', async () => {
  const { ctx, agent, subagents } = setup(() => new Promise(() => {}))
  for (let look = 0; look < 3; look++) {
    const stop = new AbortController()
    const quiet = untilQuiet(ctx, agent, stop.signal)
    stop.abort()
    expect(await quiet).toBe(false)
  }
  expect(subagents.waitForTreeWork).toHaveBeenCalledTimes(1)
})

it('reports subagents that still run 10 seconds after their stop, and cancels the turn their ends woke', async () => {
  const { ctx, agent } = setup(() => new Promise(() => {}))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let stopped = false
    const stopping = expect(stopSubagents(ctx, agent).finally(() => { stopped = true })).rejects.toThrow('Subagents of worker-t1 still run 10 seconds after their stop: child-1')
    await vi.advanceTimersByTimeAsync(9_999)
    expect(stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await stopping
  } finally { vi.useRealTimers() }
  expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
})

/**
 * A worker with a subagent `outer` that has a subagent `inner`, as DSH runs them. An interrupted one goes idle after `abort` ms
 * and settles `flush` ms later, unless it works again or has a parked inbox. The end of `inner` starts a turn of an idle
 * `outer`, and waits in the inbox of a running one.
 */
function nested(times: Record<'outer' | 'inner', { abort: number; flush: number }>) {
  type Node = { id: 'outer' | 'inner'; status: string; inbox: { nextTurn: unknown[]; nextStep: unknown[] }; cancel: ReturnType<typeof vi.fn> }
  const worker = { id: 'worker-t4', status: 'idle', whenIdle: async () => {}, inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn() }
  const live = new Map<string, Node>()
  const parked = (node: Node) => node.inbox.nextTurn.length + node.inbox.nextStep.length > 0
  const settleSoon = (node: Node) => setTimeout(() => {
    if (node.status !== 'idle' || parked(node) || !live.delete(node.id)) return
    const outer = live.get('outer')
    if (node.id !== 'inner' || !outer) return
    if (outer.status === 'idle') outer.status = 'running'
    else outer.inbox.nextStep.push('inner settled')
  }, times[node.id].flush)
  for (const id of ['outer', 'inner'] as const) {
    const node: Node = { id, status: 'running', inbox: { nextTurn: [], nextStep: [] },
      cancel: vi.fn(() => { node.inbox.nextTurn.length = 0; node.inbox.nextStep.length = 0; settleSoon(node) }) }
    live.set(id, node)
  }
  const outer = live.get('outer')!
  const subagents = {
    // DSH passes over idle subagents with a parked inbox.
    waitForTreeWork: vi.fn(async () => {
      while ([...live.values()].some(node => node.status !== 'idle' || !parked(node))) await new Promise(resolve => setTimeout(resolve, 1))
      return true
    }),
    listDescendants: vi.fn(async () => [
      ...['outer', 'inner'].map(id => ({ kind: 'child', id, activity: live.has(id) ? 'running' : 'inactive' })),
      { kind: 'diagnostic', id: 'corrupt', reason: 'corrupt' },
    ]),
    interrupt: vi.fn((id: string) => {
      const node = live.get(id)
      if (node) setTimeout(() => { node.status = 'idle'; settleSoon(node) }, times[node.id].abort)
    }),
    drainDescendants: vi.fn(async () => {}),
  }
  const ctx = { get: (name: string) => name === 'subagents' ? subagents : undefined, agents: { get: (id: string) => live.get(id) } } as unknown as Context
  return { ctx, worker: worker as unknown as Agent, live, outer, subagents }
}

it('stops a subagent again that the end of its own subagent woke, without closing the worker to new subagents', async () => {
  // `outer` is idle, its last flush running, when `inner` ends.
  const { ctx, worker, live, subagents } = nested({ outer: { abort: 0, flush: 60 }, inner: { abort: 0, flush: 10 } })
  await stopSubagents(ctx, worker)
  expect([...live.keys()]).toEqual([])
  expect(subagents.interrupt.mock.calls.filter(([id]) => id === 'outer').length).toBeGreaterThan(1)
  expect(subagents.interrupt).not.toHaveBeenCalledWith('corrupt', expect.anything())
  expect(subagents.drainDescendants).not.toHaveBeenCalled()
  expect(worker.cancel).toHaveBeenCalledExactlyOnceWith({ kind: 'user' }, { keepInbox: false })
})

it('drops the end of its own subagent that a stopping subagent still received, which would keep it resident', async () => {
  // `outer` still aborts when `inner` ends.
  const { ctx, worker, live, outer } = nested({ outer: { abort: 60, flush: 0 }, inner: { abort: 0, flush: 10 } })
  await stopSubagents(ctx, worker)
  expect([...live.keys()]).toEqual([])
  expect(outer.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
})

it('does not cancel the worker when all its listed subagents already ended', async () => {
  const jobs = jobRegistry()
  const worker = { id: 'worker-t5', status: 'idle', whenIdle: async () => {}, inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn() } as unknown as
    Agent & { cancel: ReturnType<typeof vi.fn> }
  const subagents = {
    waitForTreeWork: vi.fn(async () => false),
    listDescendants: vi.fn(async () => [
      { kind: 'child', id: 'child-ended', activity: 'inactive' },
      { kind: 'diagnostic', id: 'child-diag', reason: 'unavailable' },
    ]),
    interrupt: vi.fn(),
  }
  const services: Record<string, unknown> = { jobs: jobs.service, subagents }
  const ctx = { get: (name: string) => services[name], agents: { get: () => undefined } } as unknown as Context

  await stopSubagents(ctx, worker)
  expect(subagents.interrupt).not.toHaveBeenCalled()
  expect(worker.cancel).not.toHaveBeenCalled()
  expect(await untilQuiet(ctx, worker, new AbortController().signal)).toBe(true)
  expect(subagents.waitForTreeWork).toHaveBeenCalledWith(worker)
})
