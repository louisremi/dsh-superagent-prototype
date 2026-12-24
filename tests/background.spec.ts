/** A worker's background work in DSH: waiting for its shell jobs and subagents, and stopping them. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, vi } from 'vitest'
import { stopSubagents, untilQuiet } from '../src/executor/background.ts'
import { jobRegistry } from './fixtures/host.ts'

/** A context with DSH's job registry and subagents, and an idle worker agent with one live subagent, `child-1`. */
function setup(waitForChildren: (agent: Agent) => Promise<boolean>, drainChildren: () => Promise<void> = async () => {}) {
  const jobs = jobRegistry()
  const agent = { id: 'worker-t1', status: 'idle', whenIdle: async () => {}, inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn() } as unknown as
    Agent & { status: string; cancel: ReturnType<typeof vi.fn> }
  const subagents = { waitForChildren: vi.fn(waitForChildren), listChildren: async () => [{ id: 'child-1' }], drainChildren: vi.fn(drainChildren) }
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
  expect(subagents.waitForChildren).toHaveBeenCalledTimes(1)
})

it('gives up a release of subagents that does not end within 10 seconds, and cancels the turn their ends woke', async () => {
  const { ctx, agent } = setup(async () => false, () => new Promise(() => {}))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let stopped = false
    const stopping = stopSubagents(ctx, agent).then(() => { stopped = true })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await stopping
  } finally { vi.useRealTimers() }
  expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
})

it('uses DSH 0.4+ waitForTreeWork, listDescendants, and interrupt without calling drainDescendants', async () => {
  const jobs = jobRegistry()
  const worker = { id: 'worker-t4', status: 'idle', whenIdle: async () => {}, inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn() } as unknown as
    Agent & { status: string; cancel: ReturnType<typeof vi.fn> }
  const parkedChild = { id: 'child-local', status: 'idle', inbox: { nextTurn: [{ id: 'm1' }], nextStep: [] }, cancel: vi.fn() } as unknown as
    Agent & { cancel: ReturnType<typeof vi.fn> }
  let settled!: () => void
  const treeWork = new Promise<boolean>(resolve => { settled = () => resolve(true) })
  const subagents = {
    waitForTreeWork: vi.fn(() => treeWork),
    listDescendants: vi.fn(async () => [
      { kind: 'child', id: 'child-local', activity: 'running' },
      { kind: 'child', id: 'child-external', activity: 'running' },
      { kind: 'child', id: 'child-done', activity: 'inactive' },
      { kind: 'diagnostic', id: 'child-corrupt', reason: 'corrupt' },
    ]),
    interrupt: vi.fn((id: string) => { if (id === 'child-external') settled() }),
    drainDescendants: vi.fn(async () => {}),
  }
  const agents = new Map<string, Agent>([[worker.id, worker], [parkedChild.id, parkedChild]])
  const services: Record<string, unknown> = { jobs: jobs.service, subagents }
  const ctx = { get: (name: string) => services[name], agents: { get: (id: string) => agents.get(id) } } as unknown as Context

  await stopSubagents(ctx, worker)
  expect(subagents.listDescendants).toHaveBeenCalledWith('worker-t4')
  expect(subagents.interrupt).toHaveBeenCalledTimes(2)
  expect(subagents.interrupt).toHaveBeenCalledWith('child-local', { kind: 'user' })
  expect(subagents.interrupt).toHaveBeenCalledWith('child-external', { kind: 'user' })
  expect(parkedChild.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
  expect(subagents.waitForTreeWork).toHaveBeenCalledWith(worker)
  expect(subagents.drainDescendants).not.toHaveBeenCalled()
  expect(worker.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
})

it('does not cancel the worker on DSH 0.4+ when all listed descendants are already inactive', async () => {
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
