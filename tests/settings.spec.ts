/** Concurrency, retry, and validation tests for settings saves, pause toggling, and policy synchronization. */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { UserError } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { Setup } from '../src/app/setup.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import { loadConfigDir } from '../src/app/config-store.ts'
import { savePrompts } from '../src/app/prompts.ts'
import { policyVersion } from '../src/policy.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(settle => { resolve = settle })
  return { promise, resolve }
}
const model = { provider: 'worker-provider', model: 'worker-model' }

it('refuses a save of a block that another save changed during its model or account check, and saves nothing of it', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const llm = (h.ctx as unknown as { llm: { resolveCallConfig: ReturnType<typeof vi.fn> } }).llm
  const check = deferred<unknown>()
  llm.resolveCallConfig.mockImplementationOnce(() => check.promise)
  const executor = store.settings().executor
  const revision = store.blockRevision('executor')
  const slow = settings.save('executor', { ...executor, model, maxWorkers: 5 }, revision, 'panel')
  await settings.save('executor', { ...executor, maxWorkers: 2 }, revision, 'panel')
  check.resolve(model)
  await expect(slow).rejects.toThrow(SettingsConflict)
  expect(store.settings().executor).toMatchObject({ maxWorkers: 2, model: executor.model })
  // An account check that a save of the same Source outruns is refused the same way.
  const accounts = deferred<void>()
  vi.spyOn(Setup.prototype, 'checkAccounts').mockImplementationOnce(() => accounts.promise)
  const github = settings.block('source:github')
  const value = github.value as { enabled: boolean; config: Record<string, unknown> }
  const moved = settings.save('source:github', { ...value, config: { ...value.config, cli: '/opt/bin/gh-other' } }, github.revision,
    'panel')
  await settings.save('source:github', { ...value, config: { ...value.config, pollSeconds: 90 } }, github.revision, 'panel')
  accounts.resolve()
  await expect(moved).rejects.toThrow(SettingsConflict)
  expect(store.settings().sources.github!.config).toMatchObject({ cli: value.config.cli, pollSeconds: 90 })
})

it('refuses a Policy sync that a Policy save outran, reports it on sync:feishu, and keeps the save', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const members = deferred<unknown>()
  vi.mocked(Commands.prototype.lark).mockImplementationOnce(() => members.promise as never)
  const syncing = settings.sync('feishu')
  const policy = store.settings().policy
  const rules = [{ id: 'docs', name: 'Docs', enabled: true, instruction: 'Fix docs' }]
  await settings.save('policy', { ...policy, rules }, store.blockRevision('policy'), 'panel')
  members.resolve({ users: [{ member_id: 'ou_alice', name: 'Alice' }, { member_id: 'ou_new', name: 'New' }], has_more: false })
  await expect(syncing).rejects.toThrow(SettingsConflict)
  expect(h.runtime.health['sync:feishu']).toMatchObject({ state: 'error',
    detail: expect.stringContaining('Policy changed during synchronization') })
  expect(store.settings().policy).toMatchObject({ rules, sources: { feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }] } } })
})

it('syncs a Policy part again after a failed sync, a minute later and then after a wait that doubles, until it succeeds', async () => {
  h = await startRuntime()
  const { settings } = h.runtime
  // The syncs the Runtime runs as it starts finish first.
  await vi.waitFor(() => expect(h!.runtime.health['sync:feishu']).toMatchObject({ state: 'ready' }))
  await h.runtime.idle()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const lark = vi.mocked(Commands.prototype.lark)
    lark.mockRejectedValueOnce(new Error('network down')).mockRejectedValueOnce(new Error('network down'))
    await expect(settings.sync('feishu')).rejects.toThrow('network down')
    expect(h.runtime.health['sync:feishu']).toMatchObject({ state: 'error', detail: expect.stringContaining('network down') })
    const calls = () => lark.mock.calls.filter(([args]) => args.includes('+chat-members-list')).length
    const before = calls()
    await vi.advanceTimersByTimeAsync(60_000)
    // The first retry fails too, so the next waits two minutes.
    expect(calls()).toBe(before + 1)
    lark.mockResolvedValueOnce({ users: [{ member_id: 'ou_alice', name: 'Alice' }], has_more: false })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls()).toBe(before + 1)
    await vi.advanceTimersByTimeAsync(60_000)
    await vi.waitFor(() => expect(h!.runtime.health['sync:feishu']).toMatchObject({ state: 'ready' }))
    expect(calls()).toBe(before + 2)
    // A success ends the retries.
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(calls()).toBe(before + 2)
  } finally { vi.useRealTimers() }
})
it('records nothing for a pause that changes nothing, refuses a sync while setup waits, and names an unknown block', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const revision = store.blockRevision('pause')
  const inject = h.agents.get(h.runtime.masterId)!.inject
  inject.mockClear()
  expect(await settings.pause(false, 'panel')).toEqual({ paused: false })
  await h.runtime.idle()
  expect([store.blockRevision('pause'), inject.mock.calls.length, h.runtime.effects.pending('notice')]).toEqual([revision, 0, false])
  vi.spyOn(Setup.prototype, 'configured').mockReturnValue(false)
  await expect(settings.sync('feishu')).rejects.toThrow(new UserError('nothingToSync', { source: 'feishu' }))
  vi.mocked(Setup.prototype.configured).mockRestore()
  expect(() => settings.block('source:x')).toThrow(new UserError('unknownBlock', { block: 'source:x' }))
})

it('gives a Policy one version, whichever block a save names and however its optional fields are spelled', async () => {
  h = await startRuntime()
  const { settings, store, engine } = h.runtime
  const changed = vi.spyOn(engine, 'policyChanged')
  const { policy } = store.settings()
  // The panel sends a name the operator cleared as '' and an emptied list as [], which the file leaves out.
  const value = { rules: policy.rules, sources: { ...policy.sources, github: { bots: [{ id: 'dependabot[bot]' }], allowed: [{ id: 'alice' }], admission: {} },
    feishu: { ...policy.sources.feishu, bots: [], allowed: [{ id: 'ou_alice', name: '' }] } } }
  expect(await settings.save('policy', value, store.blockRevision('policy'), 'panel')).toMatchObject({ policy_changed: true })
  expect(changed.mock.calls.map(call => call[1])).toEqual([policyVersion(store.settings())])
  const revision = store.blockRevision('policy')
  expect(await settings.save('policy', value, revision, 'panel')).toMatchObject({ policy_changed: false, revision })
  expect(await settings.save('executor', { ...store.settings().executor, maxWorkers: 7 }, store.blockRevision('executor'), 'panel'))
    .toMatchObject({ policy_changed: false })
  expect(changed).toHaveBeenCalledTimes(1)
  // What a restart loads is the same Policy too.
  expect(policyVersion({ paused: false, ...loadConfigDir(store.config!.dir).settings })).toBe(policyVersion(store.settings()))
})

it('saves nothing when a save\'s effects cannot be recorded or its shims written, so saving again applies all of it', async () => {
  h = await startRuntime()
  const { settings, store, prompts, sessions } = h.runtime
  const file = join(store.config!.dir, 'executor.yaml'), scope = join(store.config!.dir, 'prompts', 'scope.md')
  const executor = store.settings().executor, revision = store.blockRevision('executor')
  const value = { ...executor, blockedCommands: ['personal-gh'] }
  const before = [readFileSync(file, 'utf8'), readFileSync(scope, 'utf8')]
  const shims = vi.spyOn(Setup.prototype, 'blockCommands')
  const unchanged = () => {
    expect([readFileSync(file, 'utf8'), readFileSync(scope, 'utf8')]).toEqual(before)
    expect([store.settings().executor, store.blockRevision('executor')]).toEqual([executor, revision])
  }
  vi.spyOn(store, 'markApplied').mockImplementationOnce(() => { throw new Error('database or disk is full') })
  await expect(settings.save('executor', value, revision, 'panel')).rejects.toThrow('disk is full')
  unchanged()
  expect(shims.mock.lastCall).toEqual([[]])
  shims.mockRejectedValueOnce(new Error('EACCES'))
  await expect(settings.save('executor', value, revision, 'panel')).rejects.toThrow('EACCES')
  unchanged()
  const { config, revision: promptRevision } = prompts.current()
  vi.spyOn(sessions, 'notify').mockImplementationOnce(() => { throw new Error('database or disk is full') })
  await expect(savePrompts(h.runtime, { ...config, scope: 'Ours.' }, promptRevision, 'panel')).rejects.toThrow('disk is full')
  unchanged()
  expect(prompts.current()).toMatchObject({ config, revision: promptRevision })
  expect(await settings.save('executor', value, revision, 'panel')).toMatchObject({ saved: true, revision: revision + 1 })
  expect(shims.mock.lastCall).toEqual([['personal-gh']])
  expect(store.settings().executor.blockedCommands).toEqual(['personal-gh'])
})

it('refuses a save or check that would restart into a config folder that does not load, and keeps running', async () => {
  h = await startRuntime()
  const { settings, store, setup } = h.runtime
  const restart = vi.spyOn(setup, 'restart').mockImplementation(() => {})
  vi.spyOn(Setup.prototype, 'checkAccounts').mockResolvedValue()
  writeFileSync(join(store.config!.dir, 'policy.yaml'), 'rules: [\n')
  const github = settings.block('source:github')
  const value = github.value as { enabled: boolean; config: Record<string, unknown> }
  await expect(settings.save('source:github', { ...value, config: { ...value.config, cli: '/opt/bin/gh-other' } }, github.revision, 'panel'))
    .rejects.toThrow(/does not load.*policy\.yaml/s)
  expect(settings.block('source:github')).toEqual(github)
  expect(() => h!.runtime.checkSetup()).toThrow(/does not load.*policy\.yaml/s)
  expect(restart).not.toHaveBeenCalled()
  // A save that applies live reads no other file.
  expect(await settings.save('source:github', { ...value, config: { ...value.config, pollSeconds: 90 } }, github.revision, 'panel'))
    .toMatchObject({ saved: true, restarting: false })
})

it('leaves the shims of the commands the settings block, however saves of them overlap', async () => {
  h = await startRuntime()
  const { settings, store, machine } = h.runtime
  const shims = () => readdirSync(join(machine.stateDir, 'worker-bin')).filter(name => name !== 'gh' && name !== 'lark-cli').sort()
  for (let round = 0; round < 15; round++) {
    const { executor } = store.settings(), revision = store.blockRevision('executor')
    const saves = await Promise.allSettled(['a', 'b', 'c'].map(name =>
      settings.save('executor', { ...executor, blockedCommands: [`${name}-${round}`] }, revision, 'panel')))
    expect(saves.map(save => save.status).sort()).toEqual(['fulfilled', 'rejected', 'rejected'])
    for (const save of saves) if (save.status === 'rejected') expect(save.reason).toBeInstanceOf(SettingsConflict)
    expect(shims()).toEqual(store.settings().executor.blockedCommands)
  }
})
