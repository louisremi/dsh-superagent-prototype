/** Block-scoped settings validation, optimistic concurrency saves, processing pause control, and source policy synchronization. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { UserError, type EngineForSettings, type SourceScope } from '../core/index.ts'
import { EvalConfigSchema, ExecutorConfigSchema, PolicyConfigSchema, SettingsSchema, policyEffects, policyVersion } from '../policy.ts'
import type { Settings as SettingsValue, SettingsBlock, SettingsOrigin, SettingsSave } from '../policy.ts'
import type { SourceHost } from '../sources/host.ts'
import type { HealthBoard, HealthEntry } from '../infra/health.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { BUILTIN_SOURCES, canonicalSettings } from './config-store.ts'
import { resolveRoleModel } from './role-models.ts'
import { changedPaths, promptsNotice, settingsNotice } from './notices.ts'
import type { Sessions } from './sessions.ts'
import { setupChanged, type Setup } from './setup.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'

/**
 * Indicates an optimistic concurrency conflict when saving or syncing a settings block against a stale revision.
 * Thrown by `Settings.save` and `Settings.sync` and translated into an HTTP 409 response by the management routes.
 */
export class SettingsConflict extends Error {}
const now = (): string => new Date().toISOString()
/** Executor settings only the panel may change: shell execution paths, prepare commands, command shims, and the self-review, which no message may turn off. */
const environment = ({ executor }: SettingsValue) => JSON.stringify([executor.directory, executor.prepare, executor.blockedCommands, executor.selfReviewRounds])

/** Schema parser, settings merger, and non-panel origin guard for one settings block kind. */
interface Block {
  parse(value: unknown, sources: SourceRegistry, id: string): unknown
  merge(settings: SettingsValue, value: unknown, id: string): SettingsValue
  guard?(current: SettingsValue, candidate: SettingsValue, origin: SettingsOrigin): void
}
const BLOCKS: Record<'policy' | 'eval' | 'executor' | 'source', Block> = {
  policy: {
    parse: (value, sources) => {
      const policy = PolicyConfigSchema.parse(value)
      return { ...policy, sources: sources.validatePolicy(policy.sources) }
    },
    merge: (settings, value) => ({ ...settings, policy: value as SettingsValue['policy'] }),
    // Only the management panel may change authorization policy (rules, allowed lists, bots, admission tables);
    // trusted source policy sync (`origin === 'sync'`) may only refresh source policy sections, never rules.
    guard: (current, candidate, origin) => {
      if (origin === 'panel') return
      if (origin === 'sync' && JSON.stringify(current.policy.rules) === JSON.stringify(candidate.policy.rules)) return
      if (JSON.stringify(current.policy) !== JSON.stringify(candidate.policy)) throw new UserError('panelOnlyPolicy')
    },
  },
  eval: {
    parse: value => EvalConfigSchema.parse(value),
    merge: (settings, value) => ({ ...settings, eval: value as SettingsValue['eval'] }),
    // Only the management panel may change the accept mode (`off` / `observe` / `auto`).
    guard: (current, candidate, origin) => { if (origin !== 'panel' && current.eval.mode !== candidate.eval.mode) throw new UserError('panelOnlyEvalMode') },
  },
  executor: {
    parse: value => ExecutorConfigSchema.parse(value),
    merge: (settings, value) => ({ ...settings, executor: value as SettingsValue['executor'] }),
    // Only the management panel may modify shell execution paths, commands or the self-review rounds.
    guard: (current, candidate, origin) => { if (origin !== 'panel' && environment(current) !== environment(candidate)) throw new UserError('panelOnlyEnvironment') },
  },
  source: {
    parse: (value, sources, id) => sources.validate(id, z.object({ enabled: z.boolean(), config: z.unknown() }).parse(value)),
    merge: (settings, value, id) => ({ ...settings, sources: { ...settings.sources, [id]: value as SettingsValue['sources'][string] } }),
    // Only the management panel may switch source accounts.
    guard: (current, candidate, origin) => { if (origin !== 'panel' && setupChanged(current, candidate)) throw new UserError('panelOnlyAccounts') },
  },
}

/**
 * The scope of each Source under given settings before the Source plugins register: the built-in kinds decide theirs, and any
 * other Source counts as listening while it is on, so a sender it no longer allows is still noticed.
 */
function startupScope(): (settings: SettingsValue) => SourceScope {
  const builtIn = new SourceRegistry(() => SettingsSchema.parse({}))
  for (const kind of Object.values(BUILTIN_SOURCES)) builtIn.register(kind)
  return settings => ({ scope: input => {
    const stored = settings.sources[input.source]
    if (builtIn.kind(input.source) || !stored) return builtIn.scope(input, settings)
    return stored.enabled ? { listened: true, observed: false } : { listened: false, reason: 'source_disabled' }
  } })
}

/** Host dependencies used by `Settings`. */
export interface SettingsHost {
  readonly store: Pick<Store, 'settings' | 'saveBlock' | 'setPaused' | 'blockRevision' | 'atomic' | 'tickets' | 'get' | 'config'
    | 'appliedSettings' | 'markApplied'>
  readonly sources: SourceRegistry
  /** Notified when a settings save changes the policy version. */
  readonly engine: EngineForSettings
  /** Health board where each source's policy sync reports under `sync:<id>`. */
  readonly health: Pick<HealthBoard, 'claim'>
  /** DSH Cordis context used to validate and resolve role models. */
  readonly context: Context
  readonly lifetime: AbortSignal
  /** Session manager through which the main Session is notified of saved settings. */
  readonly sessions: Pick<Sessions, 'notify' | 'delivery'>
  /** Source host passed to source kinds' policy syncs and label refreshes. */
  readonly sourceHost: SourceHost
  /** Setup state, account/command checks, and restart trigger when setup-read fields change. */
  readonly setup: Pick<Setup, 'configured' | 'checkAccounts' | 'blockCommands' | 'restart'>
  /** Triggers an immediate pass so work newly allowed by a settings save runs right away. */
  requestPass(): void
}

/**
 * Validates and persists block-scoped settings in `Store`, enforces origin guards, and manages source policy synchronization and label refreshes.
 * `Runtime`, management HTTP routes, and main-Session tools read and save settings through it.
 * Notifies `Engine` when the policy version changes, notifies the main Session via `Sessions`, and triggers `Setup` restarts or `Passes` runs when saved settings take effect.
 * Tracks per-source synchronization status in `HealthBoard` and retries failed syncs with exponential backoff.
 */
export class Settings {
  /** Per-source `sync:<id>` health entries, claimed lazily on each source's first policy sync. */
  private readonly syncs = new Map<string, HealthEntry>()
  /** Pending exponential-backoff retry timer and last wait duration (ms) per source after a failed sync. */
  private readonly retries = new Map<string, { timer: ReturnType<typeof setTimeout>; wait: number }>()
  constructor(private readonly host: SettingsHost) {
    host.lifetime.addEventListener('abort', () => { for (const { timer } of this.retries.values()) clearTimeout(timer) }, { once: true })
  }
  /** Schedule exponential backoff retries (1 minute up to 1 hour) after a failed source sync, or clear pending retries on success. */
  private retrySync(id: string, failed: boolean): void {
    const previous = this.retries.get(id)
    if (previous) clearTimeout(previous.timer)
    this.retries.delete(id)
    if (!failed || this.host.lifetime.aborted) return
    const wait = previous ? Math.min(previous.wait * 2, 3_600_000) : 60_000
    const timer = setTimeout(() => { this.sync(id).catch(() => { /* sync() records its failure in health. */ }) }, wait)
    timer.unref?.()
    this.retries.set(id, { timer, wait })
  }
  private syncHealth(id: string): HealthEntry {
    let entry = this.syncs.get(id)
    if (!entry) this.syncs.set(id, entry = this.host.health.claim(`sync:${id}`))
    return entry
  }
  /** Returns whether configuration file writes are disabled (read-only mode). */
  readOnly(): boolean { return this.host.store.config?.readOnly ?? false }
  /** Returns the current validated settings from `ConfigStore` merged with operational `paused` state. */
  current(): SettingsValue { return this.host.store.settings() }
  /**
   * Returns an overview of all settings blocks with their current block revisions: full values for `pause`, `eval`, and
   * `executor`; rule summaries and allowed-sender counts for `policy`; and instance status switches for `sources` (with `read: 'settings/<block>'` paths for full block reads).
   */
  view() {
    const { store, sources } = this.host
    const settings = store.settings(), revision = (block: SettingsSave) => store.blockRevision(block)
    const { rules, sources: parts } = settings.policy
    return { readOnly: this.readOnly(),
      pause: { revision: revision('pause'), value: { paused: settings.paused } },
      eval: { revision: revision('eval'), value: settings.eval },
      executor: { revision: revision('executor'), value: settings.executor },
      policy: { revision: revision('policy'), rules: rules.map(rule => ({ id: rule.id, name: rule.name, enabled: rule.enabled })),
        allowed: Object.fromEntries(Object.entries(parts).map(([id, part]) => [id, part.allowed.length])), read: 'settings/policy' },
      sources: sources.instances(settings).map(({ id, kind, enabled, installed }) =>
        ({ id, kind, enabled, installed, revision: revision(`source:${id}`), read: `settings/source:${id}` })) }
  }
  /**
   * Returns one settings block as accepted by `save` (`policy`, `eval`, `executor`, `pause` holding `{ paused }`, or
   * `source:<id>` holding `{ enabled, config }`) along with its current block revision.
   * @throws UserError (`unknownBlock`) when no such settings block exists.
   */
  block(block: string): { block: string; revision: number; value: unknown } {
    const { store, sources } = this.host
    const settings = store.settings(), id = block.startsWith('source:') ? block.slice('source:'.length) : undefined
    const instance = id === undefined ? undefined : sources.instances(settings).find(item => item.id === id)
    const value = block === 'pause' ? { paused: settings.paused } : block === 'policy' || block === 'eval' || block === 'executor' ? settings[block]
      : instance ? { enabled: instance.enabled, config: instance.config } : undefined
    if (value === undefined) throw new UserError('unknownBlock', { block })
    return { block, revision: store.blockRevision(block as SettingsSave), value }
  }
  /**
   * Validates and saves one settings block against its `revision`; a no-op save records no new revision, a changed policy
   * version notifies affected open tickets, and changing a setup-read field (`SETUP_FIELDS`, such as an account CLI) or any
   * change saved while waiting for setup (`!this.host.setup.configured()`) restarts `dsh-superagent` so setup runs again.
   * @param origin - Caller origin; restricts authorization policy, accept mode, execution-environment, and account-CLI changes to `'panel'` (except `'sync'` refreshing synced source allowed lists) as a guardrail against prompt-injected tool calls; `origin` has no default so no caller receives panel privileges implicitly.
   * @returns Save outcome with the block's current `revision`, whether `policy_changed`, whether `restarting`, and `context_delivery` status (`'injected'` or `'pending'`).
   * @throws SettingsConflict when `block`'s revision changed before or during validation checks.
   * @throws UserError | z.ZodError when `block` is unknown, the source is not installed, `value` is invalid (such as an `executor` block carrying `paused`, which only `pause` sets), a non-panel `origin` changes panel-only fields, or a role-model or account check fails, or when the save would restart into a config folder that does not load (`configUnloadable`).
   */
  async save(block: SettingsBlock, value: unknown, revision: number, origin: SettingsOrigin) {
    if (this.readOnly()) throw new UserError('configReadOnly')
    const { store, sources, engine, sessions } = this.host
    const stale = () => revision !== store.blockRevision(block)
    if (stale()) throw new SettingsConflict('Settings changed. Reload before saving.')
    const id = block.startsWith('source:') ? block.slice(7) : block
    const kind = block.startsWith('source:') ? 'source' : block
    if (!(kind in BLOCKS)) throw new UserError('unknownBlock', { block })
    const rules = BLOCKS[kind as keyof typeof BLOCKS]
    if (kind === 'source' && !sources.kind(id)) throw new UserError('sourceNotInstalled', { source: id })
    const parsed = rules.parse(value, sources, id)
    const current = store.settings()
    const candidate = rules.merge(current, parsed, id)
    const model = block === 'eval' ? candidate.eval.model : block === 'executor' ? candidate.executor.model : null
    const previous = block === 'eval' ? current.eval.model : block === 'executor' ? current.executor.model : null
    if (model && JSON.stringify(model) !== JSON.stringify(previous)) {
      try { await resolveRoleModel(this.host.context, model) }
      catch (error) { throw new UserError('modelUnavailable', { block, error: error instanceof Error ? error.message : String(error) }) }
    }
    rules.guard?.(current, candidate, origin)
    if (setupChanged(current, candidate)) await this.host.setup.checkAccounts(block, candidate)
    // Write the worker command shims first, so a command the saved settings block is one no worker still finds.
    const blocked = candidate.executor.blockedCommands
    const shims = blocked.join(' ') !== current.executor.blockedCommands.join(' ')
    const refuseStale = () => { if (stale()) throw new SettingsConflict('Settings changed during the checks. Reload before saving.') }
    const record = () => { refuseStale(); return this.record(block, version => rules.merge(version, parsed, id), origin) }
    if (!shims) return record()
    return this.withShims(async () => {
      // Another save may have finished while this one waited for its turn; then its shims are the ones to keep.
      refuseStale()
      try {
        await this.host.setup.blockCommands(blocked)
        return await record()
      } catch (error) {
        // Back to the shims of the settings in force; the save's own error is the one to report.
        await this.host.setup.blockCommands(store.settings().executor.blockedCommands).catch(() => {})
        throw error
      }
    })
  }
  /** The last save that writes shims, settled once it is done. */
  private shimWrites: Promise<unknown> = Promise.resolve()
  /** Runs `save` once every earlier one is done, since two that overlap would leave shims that match neither's settings. */
  private withShims<T>(save: () => Promise<T>): Promise<T> {
    const result = this.shimWrites.then(save)
    this.shimWrites = result.catch(() => {})
    return result
  }
  /** Saves `block` as `merge` puts it into the settings of this moment, with its effects or not at all; see `save`. */
  private async record(block: SettingsBlock, merge: (settings: SettingsValue) => SettingsValue, origin: SettingsOrigin) {
    const { store, engine, sessions } = this.host
    // Re-read current settings after async checks in case unrelated blocks were saved concurrently.
    const old = store.settings()
    const settings: SettingsValue = { paused: old.paused, ...canonicalSettings(merge(old)) }
    if (JSON.stringify(settings) === JSON.stringify(old)) {
      const delivery = await sessions.delivery(`settings:${block}`)
      return { saved: true, revision: store.blockRevision(block), policy_changed: false, restarting: false, context_delivery: delivery }
    }
    const restarting = setupChanged(old, settings) || !this.host.setup.configured()
    if (restarting) store.config?.assertLoadable()
    const before = policyVersion(old), after = policyVersion(settings)
    const scope = (version: SettingsValue) => ({
      scope: (input: { source: string; meta: Record<string, unknown> }) => this.host.sources.scope(input, version) })
    const effects = before === after ? new Map() : policyEffects(store.tickets.open(), old, settings, scope)
    const nextRevision = store.saveBlock(block, settings, () => {
      if (origin !== 'tool') sessions.notify(...settingsNotice(block, changedPaths(old, settings)))
      if (before !== after) engine.policyChanged(before, after, effects)
      store.markApplied()
    })
    // When restarting, the notice stays pending until after the restart; `setup.restart()` defers until this call returns.
    const delivery = restarting ? 'pending' : await sessions.delivery(`settings:${block}`)
    if (restarting) this.host.setup.restart()
    else this.host.requestPass()
    return { saved: true, revision: nextRevision, policy_changed: before !== after, restarting, context_delivery: delivery }
  }
  /**
   * Gives settings and prompts edited on disk while dsh-superagent was stopped the effects a save has: open tickets hear of a
   * Policy change that bears on them, and the main Session of every block that changed. `Runtime` calls it once at startup,
   * before any work resumes; a save whose process died between its file and its effects is caught up the same way.
   */
  applyDiskEdits(): void {
    const { store, engine, sessions } = this.host
    const now = store.settings(), applied = store.appliedSettings()
    store.atomic(() => {
      if (applied) {
        const old = { paused: now.paused, ...applied }
        const before = policyVersion(old), after = policyVersion(now)
        if (before !== after) engine.policyChanged(before, after, policyEffects(store.tickets.open(), old, now, startupScope()))
        for (const block of ['policy', 'eval', 'executor'] as const) {
          const changed = changedPaths(old[block], now[block], block)
          if (changed.length) sessions.notify(...settingsNotice(block, changed))
        }
        // A Source whose file is gone reads as its defaults, or, when its kind is no built-in one, no longer at all.
        for (const id of new Set([...Object.keys(BUILTIN_SOURCES), ...Object.keys(now.sources)])) {
          const changed = changedPaths(old.sources[id], now.sources[id], `sources.${id}`)
          if (changed.length) sessions.notify(...settingsNotice(`source:${id}`, changed))
        }
      }
      if (store.config?.promptsEdited()) sessions.notify(...promptsNotice(store.config.promptRevision()))
      store.markApplied()
    })
  }
  /**
   * Pauses or resumes processing (new evaluations, worker dispatch, and channel delivery, while Sources continue recording
   * Triggers); persisted in SQLite operational state so it works even when config files are read-only.
   * @returns Whether processing is now paused (`{ paused }`).
   */
  async pause(paused: boolean, origin: SettingsOrigin): Promise<{ paused: boolean }> {
    const { store, sessions } = this.host
    const old = store.settings()
    if (old.paused === paused) return { paused }
    store.atomic(() => {
      store.setPaused(paused)
      if (origin !== 'tool') sessions.notify(...settingsNotice('pause', ['paused']))
    })
    await sessions.delivery('settings:pause')
    this.host.requestPass()
    return { paused }
  }
  /** Returns the IDs of installed, enabled Sources whose policy section can synchronize now (empty when read-only or waiting for setup). */
  syncable(): string[] {
    const { sources } = this.host
    if (this.readOnly() || !this.host.setup.configured()) return []
    return sources.instances().filter(instance => instance.installed && instance.enabled).flatMap(instance => {
      const sync = sources.kind(instance.id)?.policy?.sync
      const part = sources.policyPart(instance.id)
      return sync && part && sync.ready(part) ? [instance.id] : []
    })
  }
  /**
   * Synchronizes source `id`'s policy section from its external source of truth, saves it to `policy.yaml` when
   * changed, and records the outcome in the `sync:<id>` health entry (scheduling exponential-backoff retries via `retrySync` on failure).
   * A call during a sync of the same Source joins it. Syncs of different Sources run one after the other: all save the `'policy'` block, and one that another outran would fail.
   * @returns The synchronized policy section for `id`.
   * @throws UserError (`configReadOnly` or `nothingToSync`), `SettingsConflict` if the `'policy'` block changed during synchronization, or the underlying sync error on failure.
   */
  async sync(id: string) {
    if (this.readOnly()) throw new UserError('configReadOnly')
    if (!this.syncable().includes(id)) throw new UserError('nothingToSync', { source: id })
    const running = this.syncing.get(id)
    if (running) return running
    const started = (this.syncing.size ? this.lastSync.then(() => this.syncOnce(id)) : this.syncOnce(id)).finally(() => { this.syncing.delete(id) })
    this.lastSync = started.catch(() => { /* The caller and the health entry have the failure. */ })
    this.syncing.set(id, started)
    return started
  }
  private lastSync: Promise<unknown> = Promise.resolve()
  private readonly syncing = new Map<string, ReturnType<Settings['syncOnce']>>()
  private async syncOnce(id: string) {
    const { store, sources } = this.host
    const health = this.syncHealth(id)
    try {
      const revision = store.blockRevision('policy')
      const part = await sources.kind(id)!.policy!.sync!.run(this.host.sourceHost, sources.policyPart(id)!, this.host.lifetime)
      if (revision !== store.blockRevision('policy')) throw new SettingsConflict('Policy changed during synchronization. Retry with the current settings.')
      const policy = store.settings().policy
      // Skip saving a new revision when the synced list is unchanged.
      if (JSON.stringify(part) !== JSON.stringify(policy.sources[id])) {
        await this.save('policy', { ...policy, sources: { ...policy.sources, [id]: part } }, revision, 'sync')
      }
      health.set({ state: 'ready', detail: `${part.allowed.length} allowed`, at: now() })
      this.retrySync(id, false)
      return part
    } catch (error) {
      health.set({ state: 'error', detail: String(error), at: now() })
      this.retrySync(id, true)
      throw error
    }
  }
  /**
   * Rereads a Source's display names (such as Feishu chat names) immediately.
   * @returns Sorted display names (`{ added }`) that were not present in the stored label map before this read.
   * @throws UserError (`noLabels`) when the Source has no label refresh; rethrows a failed read, keeping the stored list.
   */
  async refreshLabels(id: string): Promise<{ added: string[] }> {
    const { store, sources } = this.host
    const instance = sources.instance(id)
    const kind = instance && sources.kind(instance.kind)
    if (!kind?.refreshLabels) throw new UserError('noLabels')
    const before = store.get(KV.sources.labels(id)) ?? {}
    const after = await kind.refreshLabels(this.host.sourceHost)
    return { added: Object.entries(after).filter(([key]) => !(key in before)).map(([, name]) => name).sort((a, b) => a.localeCompare(b)) }
  }
}
