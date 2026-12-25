import { expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel } from '../src/app/role-models.ts'

/** A host and an agent whose Session has a request header, if `header`, and records the models selected on it. */
function fixture(header?: ModelSelection) {
  const events: { type: string; data: unknown }[] = []
  const resolve = vi.fn(async (value: unknown) => value)
  const flush = vi.fn(async () => {})
  const select = vi.fn((selection: ModelSelection) => { events.push({ type: 'model/selection', data: selection }) })
  const session = { requestHeader: () => header && { config: header }, snapshotEvents: () => events }
  const ctx = { llm: { resolveCallConfig: resolve }, sessionPersistence: { flush } } as unknown as Context
  return { ctx, agent: { session, model: { select } } as unknown as Agent, resolve, flush, select }
}

it('selects the role model on a new Session and saves it', async () => {
  const { ctx, agent, select, flush } = fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model', reasoningEffort: 'high' })
  expect(select).toHaveBeenCalledExactlyOnceWith({ provider: 'worker-provider', model: 'worker-model', reasoningEffort: ReasoningEffortId('high') })
  expect(flush).toHaveBeenCalledOnce()
  expect(flush.mock.invocationCallOrder[0]).toBeGreaterThan(select.mock.invocationCallOrder[0]!)
})
it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const existing = { provider: 'existing', model: 'keep' }
  const { ctx, agent, resolve, select } = fixture(kind === 'header' ? existing : undefined)
  if (kind === 'selection') { agent.model.select(existing); select.mockClear() }
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
  expect(select).not.toHaveBeenCalled()
})
it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve, select } = fixture()
  await initializeRoleModel(ctx, agent, null)
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(select).not.toHaveBeenCalled()
})
