/** Probes repository and account CLIs, configures the worker execution environment and command shims, and tracks setup readiness. */
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import { UserError } from '../core/index.ts'
import { SETUP_FIELDS, resolveDeployment, resolveFeishuBot, resolveSlackBot, workerProbe, type Deployment, type KnownSlackBot, type Machine } from '../deployment.ts'
import { agentVariables, applyEnvironment, verifyEnvironment, withoutDirectory, workerBin, writeEnvironment } from '../infra/environment.ts'
import type { Settings, SettingsBlock } from '../policy.ts'
import { SetupError, type SetupProblem } from '../setup.ts'

export interface SetupHost {
  readonly context: Context
  readonly machine: Machine
  readonly lifetime: AbortSignal
  restart(): void
  /** Throws when a restart would find a config folder that does not load. */
  assertLoadable(): void
  /** Whether the Slack Source is on now, which can change without a restart. */
  slackEnabled(): boolean
  /** The Slack bot found by an earlier start, for one while Slack cannot be reached. */
  readonly knownSlack: { get(): KnownSlackBot | undefined; set(bot: KnownSlackBot): void }
}

const setupFields = (settings: Settings) =>
  JSON.stringify(Object.entries(SETUP_FIELDS).map(([id, keys]) => keys.map(key => settings.sources[id]?.config[key] ?? '')))
export const setupChanged = (before: Settings, after: Settings): boolean => setupFields(before) !== setupFields(after)

/**
 * Resolves the target repository, GitHub account, and optional Feishu and Slack bots, then writes and applies the isolated git and shim environment used by worker processes.
 * `Runtime` runs it at startup to gate orchestration readiness, while `Settings` uses it to validate account changes, update blocked command shims, and schedule restarts.
 */
export class Setup {
  private resolved?: Deployment
  problem?: SetupProblem
  feishuProblem?: SetupProblem
  slackProblem?: SetupProblem
  /** PATH with the worker shim directory removed so the host's own CLI calls invoke the real binaries. */
  private readonly path: string
  /** Environment variables pointing agent subprocesses at the isolated git config and command shims. */
  private readonly variables: Record<string, string | undefined>
  private restoreEnvironment?: () => void
  constructor(private readonly host: SetupHost) {
    this.path = withoutDirectory(process.env.PATH ?? '', workerBin(host.machine.stateDir))
    this.variables = agentVariables(host.machine.stateDir)
  }
  /** Host command environment with agent git variables applied and the worker shim directory excluded from PATH. */
  get commandEnvironment(): Record<string, string | undefined> { return { ...this.variables, PATH: this.path } }
  get deployment(): Deployment {
    if (!this.resolved) throw new Error(`dsh-superagent is waiting for setup: ${this.problem?.detail ?? 'setup has not run'}`)
    return this.resolved
  }
  configured(): boolean { return this.resolved !== undefined }
  /** Resolve deployment accounts and apply the worker environment, recording `SetupError` failures in `problem`/`feishuProblem`/`slackProblem` and rethrowing unexpected errors. */
  async run(settings: Settings): Promise<boolean> {
    try { this.resolved = await this.resolve(settings); return true }
    catch (error) {
      if (!(error instanceof SetupError)) throw error
      this.problem = error.problem
      return false
    }
  }
  /** Trigger a restart to re-run setup, refusing if setup, Feishu and Slack are already healthy so running assignments are not interrupted. */
  check(): void {
    if (this.configured() && !this.feishuProblem && !this.slackProblem) throw new UserError('setupComplete')
    this.restart()
  }
  /** Defer the restart to the next macrotask so the current HTTP or tool caller receives its response first. */
  restart(): void { setTimeout(this.host.restart, 0) }
  /** Verify account CLIs for a modified source block before saving, ignoring setup errors belonging to other blocks. */
  async checkAccounts(block: SettingsBlock, settings: Settings): Promise<void> {
    const { machine } = this.host
    const check = block === 'source:feishu' ? resolveFeishuBot(machine, settings.sources.feishu?.config, this.probe())
      : block === 'source:slack' ? resolveSlackBot(settings.sources.slack?.config, this.host.lifetime)
      : resolveDeployment(machine, settings.sources.github?.config, this.probe())
    await check.catch((error: unknown) => { if (!(error instanceof SetupError) || error.place === block.slice(7)) throw error })
  }
  async blockCommands(blocked: readonly string[]): Promise<void> {
    if (this.resolved) await writeEnvironment(this.resolved, blocked)
  }
  restore(): void { this.restoreEnvironment?.(); this.restoreEnvironment = undefined }
  /** Probes CLIs the way worker shells run them, using `stateDir` as `cwd` since it exists even before the repository clone is valid. */
  private probe() {
    const { context, machine, lifetime } = this.host
    return workerProbe(context.subprocess, machine.stateDir, machine.stateDir, lifetime)
  }
  /** Checks each minute whether Slack, not reached at startup, answers, and restarts to take its Source in. While the Source is off it asks nothing. */
  private async awaitSlack(config: unknown): Promise<void> {
    const { context, lifetime, knownSlack } = this.host
    let unloadable = ''
    while (!lifetime.aborted) {
      try {
        await delay(60_000, undefined, { signal: lifetime, ref: false })
        if (!this.host.slackEnabled()) continue
        await resolveSlackBot(config, lifetime, knownSlack)
        if (lifetime.aborted) return
        try { this.host.assertLoadable() }
        catch (error) {
          // Someone may be editing it; without the restart, everything but Slack goes on.
          if (String(error) !== unloadable) context.logger.warn('Slack answers, and dsh-superagent restarts for it once the config folder loads: %s', unloadable = String(error))
          continue
        }
        this.restart()
        return
      } catch (error) {
        if (lifetime.aborted) return
        if (!(error instanceof SetupError)) { context.logger.warn('dsh-superagent stopped waiting for Slack: %s', String(error)); return }
        this.slackProblem = error.problem
        if (error.code !== 'slackUnreachable') return
      }
    }
  }
  private async resolve(settings: Settings): Promise<Deployment> {
    const { context, machine, lifetime } = this.host
    const probe = this.probe()
    const deployment = await resolveDeployment(machine, settings.sources.github?.config, probe)
    const without = (name: string, record: (problem: SetupProblem) => void) => (error: unknown): undefined => {
      if (!(error instanceof SetupError)) throw error
      record(error.problem)
      context.logger.warn('dsh-superagent leaves %s out: %s', name, error.message)
    }
    const [feishu, slack] = await Promise.all([
      resolveFeishuBot(machine, settings.sources.feishu?.config, probe).catch(without('Feishu', problem => { this.feishuProblem = problem })),
      resolveSlackBot(settings.sources.slack?.config, lifetime, this.host.knownSlack).catch(without('Slack', problem => { this.slackProblem = problem })),
    ])
    if (this.slackProblem?.code === 'slackUnreachable') void this.awaitSlack(settings.sources.slack?.config)
    const resolved = { ...deployment, ...(feishu ? { feishu } : {}), ...(slack ? { slack } : {}) }
    const machineProblem = (error: unknown): never => {
      if (error instanceof SetupError) throw error
      throw new SetupError('environmentFailed', { output: error instanceof Error ? error.message : String(error) })
    }
    await writeEnvironment(resolved, settings.executor.blockedCommands).catch(machineProblem)
    this.restoreEnvironment = applyEnvironment(this.variables, machine.stateDir, this.path)
    await verifyEnvironment(resolved, context.subprocess, lifetime).catch((error: unknown) => {
      this.restore()
      machineProblem(error)
    })
    return resolved
  }
}
