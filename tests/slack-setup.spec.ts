import { afterEach, expect, it, vi } from 'vitest'
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async (ms: number, _value: unknown, options?: { signal?: AbortSignal }) => { waits.push(ms); options?.signal?.throwIfAborted() }) }))
import { Settings } from '../src/app/settings.ts'
import { Setup } from '../src/app/setup.ts'
import type { KnownSlackBot } from '../src/deployment.ts'
import { Commands } from '../src/infra/commands.ts'
import { testMachine } from './fixtures/deployment.ts'
import { startRuntime } from './fixtures/host.ts'
import { fakeSlack, slackBot } from './fixtures/slack.ts'

const waits: number[] = []
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); waits.length = 0 })
const identity = { url: 'https://acme.slack.com/', user: 'superagent', user_id: 'UBOT', team_id: 'T1', bot_id: 'BBOT' }

it('checks each minute whether an unreachable Slack answers, and restarts once when it does', async () => {
  let refusals = 2, checks = 0, on = (_check: number) => true, loads = () => {}
  fakeSlack({ 'auth.test': () => refusals-- > 0 ? new Response('', { status: 503 }) : identity, 'apps.connections.open': () => ({ url: 'wss://x.slack.com/' }) })
  const restart = vi.fn(), known = vi.fn<(bot: KnownSlackBot) => void>(), lifetime = new AbortController()
  const setup = new Setup({ context: { logger: { warn: vi.fn() } } as never, machine: testMachine(), lifetime: lifetime.signal, restart, assertLoadable: () => { loads() }, slackEnabled: () => { checks++; return on(checks) }, knownSlack: { get: () => undefined, set: known } })
  const { botTokenFile, appTokenFile } = slackBot()
  const wait = () => (setup as unknown as { awaitSlack(config: unknown): Promise<void> }).awaitSlack({ botTokenFile, appTokenFile })
  await wait()
  expect(waits).toEqual([60_000, 60_000, 60_000])
  expect(known).toHaveBeenCalledTimes(1)
  await vi.waitFor(() => { expect(restart).toHaveBeenCalledTimes(1) })
  // While the Source is off nothing is asked; once it is switched on, the wait goes on.
  const slack = fakeSlack({ 'auth.test': () => identity, 'apps.connections.open': () => ({ url: 'wss://x.slack.com/' }) })
  checks = 0; on = check => { expect(slack.requests).toEqual([]); return check > 3 }
  await wait()
  expect(checks).toBe(4)
  await vi.waitFor(() => { expect(restart).toHaveBeenCalledTimes(2) })
  on = () => true
  // A folder that does not load, as while someone edits it, holds the restart back.
  let broken = 2
  waits.length = 0
  loads = () => { if (broken-- > 0) throw new Error('policy.yaml: invalid') }
  await wait()
  expect(waits).toHaveLength(3)
  await vi.waitFor(() => { expect(restart).toHaveBeenCalledTimes(3) })
  // A refusal is final and shown in place of the outage.
  fakeSlack({ 'auth.test': () => ({ error: 'account_inactive' }) })
  await wait()
  expect(setup.slackProblem).toMatchObject({ code: 'slackAuthFailed' })
  lifetime.abort()
  await wait()
  expect(restart).toHaveBeenCalledTimes(3)
})
it('starts work without waiting longer than 20 seconds for an allowed list a Source is slow to give', async () => {
  const real = globalThis.setTimeout
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number, ...rest: unknown[]) => real(run, ms === 20_000 ? 0 : ms, ...rest as [])) as typeof setTimeout)
  // The host's Sources register once it is ready, so the sync a start waits for is stood in for.
  vi.spyOn(Settings.prototype, 'syncable').mockReturnValueOnce(['feishu'])
  const sync = vi.spyOn(Settings.prototype, 'sync').mockReturnValueOnce(new Promise<never>(() => {}))
  const h = await startRuntime()
  expect(sync).toHaveBeenCalledWith('feishu')
  expect(h.runtime.health.runtime).toMatchObject({ state: 'ready' })
  await h.stop()
})
it('syncs different Sources one after the other, also after one failed', async () => {
  const h = await startRuntime(), { settings } = h.runtime
  await vi.waitFor(() => { expect(h.runtime.health['sync:feishu']).toMatchObject({ state: 'ready' }) })
  vi.spyOn(settings, 'syncable').mockReturnValue(['feishu', 'slack'])
  let fail = () => {}
  const once = vi.spyOn(settings as unknown as { syncOnce(id: string): Promise<unknown> }, 'syncOnce')
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => { reject(new Error('no answer')) } })).mockResolvedValueOnce({})
  const first = settings.sync('feishu'), second = settings.sync('slack')
  await vi.waitFor(() => { expect(once).toHaveBeenCalledTimes(1) })
  await new Promise(resolve => setImmediate(resolve))
  expect(once.mock.calls).toEqual([['feishu']])
  fail()
  await expect(first).rejects.toThrow('no answer')
  await second
  expect(once.mock.calls).toEqual([['feishu'], ['slack']])
  await h.stop()
})
it('runs one sync of a Source at a time, which later calls join', async () => {
  const h = await startRuntime()
  await vi.waitFor(() => { expect(h.runtime.health['sync:feishu']).toMatchObject({ state: 'ready' }) })
  let answer = (_value: unknown) => {}
  const lark = vi.spyOn(Commands.prototype, 'lark').mockImplementation(() => new Promise(resolve => { answer = resolve }))
  const members = () => lark.mock.calls.filter(([args]) => args.includes('+chat-members-list')).length
  lark.mockClear()
  const both = [h.runtime.settings.sync('feishu'), h.runtime.settings.sync('feishu')]
  await vi.waitFor(() => { expect(members()).toBe(1) })
  answer({ users: [{ member_id: 'ou_alice', name: 'Alice' }, { member_id: 'ou_bob', name: 'Bob' }], has_more: false })
  const [one, two] = await Promise.all(both)
  expect([one, members()]).toEqual([two, 1])
  expect(one!.allowed.map(entry => entry.id)).toEqual(['ou_alice', 'ou_bob'])
  await h.stop()
})
