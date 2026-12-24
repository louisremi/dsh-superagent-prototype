/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import { DEFAULT_PROMPT_MAX_CHARS, LIMITS } from './limits.ts'
import { createHash } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { runAsWorker, sameDirectory, withoutDirectory, workerBin } from './infra/environment.ts'
import { readToken, slackCall, slackOutage } from './infra/slack-api.ts'
import { SetupError } from './setup.ts'

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const absolute = (description: string) => s.string().pattern(/^\//).description(`${description} Absolute path.`)
/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir`, `configDir`, or `configReadOnly` remounts the plugin. */
export const Config = s.object({
  stateDir: absolute('Directory for the database, locks, worker shims, the agent\'s git configuration and, by default, the ticket directories.').required(),
  configDir: s.string().pattern(/^(\/.*)?$/).default('')
    .description('Directory holding YAML settings and Markdown prompt files. Absolute path; defaults to <stateDir>/config (overridden by DSH_SUPERAGENT_CONFIG_DIR).'),
  configReadOnly: s.boolean().default(false)
    .description('Disable editing settings and prompts from the web panel and tools (overridden by DSH_SUPERAGENT_CONFIG_READONLY).'),
  promptMaxChars: s.number().min(LIMITS.promptMaxChars.min).max(LIMITS.promptMaxChars.max).step(1).default(DEFAULT_PROMPT_MAX_CHARS)
    .description('Largest saved prompt configuration, in characters.').volatile(),
  admissionContextMaxPages: s.number().min(LIMITS.admissionContextMaxPages.min).max(LIMITS.admissionContextMaxPages.max).step(1).default(10)
    .description('Pages of thread context one assessment may read.').volatile(),
  admissionContextTimeoutMs: s.number().min(LIMITS.admissionContextTimeoutMs.min).max(LIMITS.admissionContextTimeoutMs.max).step(1)
    .default(15000).description('Time limit of one context read during an assessment, in milliseconds.').volatile(),
})
export type DeploymentConfig = ReturnType<typeof Config>
export interface Machine {
  stateDir: string
  configDir: string
  configReadOnly: boolean
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
}
const MOVED: Record<string, string> = {
  repository: 'on the GitHub Source', branchPrefix: 'in the prepare command of the Execution settings', github: 'on the GitHub Source',
  feishu: 'on the Feishu Source', author: 'prompt text', repositoryPath: 'in the prepare command of the Execution settings',
  worktreeRoot: 'the ticket directory of the Execution settings', blockedCommands: 'in the Execution settings',
}

function parseBoolEnv(raw: string | undefined, name: string): boolean | undefined {
  const value = raw?.trim()
  if (!value) return undefined
  switch (value.toLowerCase()) {
    case '1': case 'true': case 'yes': return true
    case '0': case 'false': case 'no': return false
    default: throw new Error(`${name} must be a boolean (true/false/1/0), got ${JSON.stringify(value)}`)
  }
}

/** Read machine settings and reject unknown configuration keys (naming where deprecated keys moved). */
export function machineOf(config: DeploymentConfig, env: NodeJS.ProcessEnv = process.env): Machine {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length) throw new Error(`dsh-superagent configuration has keys it does not use: ${unknown.map(key => MOVED[key] ? `${key} (now ${MOVED[key]})` : key).join(', ')}; docs/006-deployment.md lists the keys`)
  const { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs } = config
  const envConfigDir = env.DSH_SUPERAGENT_CONFIG_DIR?.trim()
  if (envConfigDir && !isAbsolute(envConfigDir)) {
    throw new Error(`DSH_SUPERAGENT_CONFIG_DIR must be an absolute path, got ${JSON.stringify(envConfigDir)}`)
  }
  const rawConfigDir = envConfigDir || config.configDir?.trim() || ''
  const configDir = rawConfigDir ? resolve(rawConfigDir) : join(stateDir, 'config')
  const configReadOnly = parseBoolEnv(env.DSH_SUPERAGENT_CONFIG_READONLY, 'DSH_SUPERAGENT_CONFIG_READONLY') ?? Boolean(config.configReadOnly)
  return { stateDir, configDir, configReadOnly, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }
}

export const GithubAccountsSchema = z.object({
  repository: z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, 'owner/name').default(''),
  cli: z.string().trim().default(''),
})
export const FeishuBotSchema = z.object({ cli: z.string().trim().default('') })
const tokenFile = z.string().trim().regex(/^(\/.*)?$/, 'Absolute path').default('')
/** The files that hold the Slack app's bot token and app-level token; the settings hold only their paths. */
export const SlackBotSchema = z.object({ botTokenFile: tokenFile, appTokenFile: tokenFile })
/** Source configuration keys that affect deployment setup and trigger a restart when changed. */
export const SETUP_FIELDS: Readonly<Record<string, readonly string[]>> = { github: Object.keys(GithubAccountsSchema.shape), feishu: Object.keys(FeishuBotSchema.shape),
  slack: Object.keys(SlackBotSchema.shape) }

export interface Deployment extends Machine {
  repository: string
  github: { cli: string; login: string; noreply: string }
  feishu?: FeishuBot
  slack?: SlackBot
}
export interface FeishuBot { cli: string; appId: string; brand: 'feishu' | 'lark'; botId: string; name: string }
/** `userId` (`U…`) is who the bot posts and is mentioned as, `botId` (`B…`) the integration its messages name; `url` is the workspace's. */
export interface SlackBot { botTokenFile: string; appTokenFile: string; userId: string; botId: string; name: string; teamId: string; enterpriseId?: string
  url: string }

/** Resolve a command name or absolute path to an executable file, ignoring the worker shim directory. */
export function executable(name: string, path: string, exclude?: string): string {
  if (name.includes('/') && !isAbsolute(name)) throw new Error(`${name} must be a command name or an absolute path`)
  const candidates = isAbsolute(name) ? [name] : path.split(delimiter).filter(dir => isAbsolute(dir) && !(exclude && sameDirectory(dir, exclude))).map(dir => join(dir, name))
  for (const candidate of candidates) {
    try { if (statSync(candidate).isFile()) { accessSync(candidate, constants.X_OK); return candidate } }
    catch { /* Not an executable file here; try the next PATH directory. */ }
  }
  throw new Error(`${name} is not an executable file${isAbsolute(name) ? '' : ' on PATH'}`)
}

export type Probe = (argv: string[]) => Promise<string>
/** Run startup checks through DSH's worker subprocess service with worker shims removed from PATH so a `gh` wrapper script reaches the real binary. */
export function workerProbe(subprocess: SubprocessRuntime, stateDir: string, cwd: string, signal: AbortSignal): Probe {
  const path = withoutDirectory(process.env.PATH ?? '', workerBin(stateDir))
  return argv => runAsWorker(subprocess, ['env', `PATH=${path}`, ...argv], cwd, AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
}

const GithubUser = z.object({ login: z.string().regex(/^[A-Za-z0-9-]+$/), id: z.number().int().positive() })
const RepositoryAccess = z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), push: z.boolean().nullable() })
function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined /* Non-JSON output; the caller surfaces the setup failure. */ }
  const result = schema.safeParse(value)
  return result.success ? result.data : undefined
}
/** Verify the agent's GitHub CLI identity and push access to the configured repository. */
export async function resolveDeployment(machine: Machine, github: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<Deployment> {
  const { stateDir } = machine
  const accounts = GithubAccountsSchema.parse(github ?? {})
  const remote = accounts.repository
  if (!remote) throw new SetupError('repositoryUnset')
  if (!accounts.cli) throw new SetupError('agentCliUnset')
  let cli: string
  try { cli = executable(accounts.cli, path, workerBin(stateDir)) } catch (error) { throw new SetupError('agentCliMissing', { output: reason(error) }) }
  const text = await probe([cli, 'api', 'user']).catch((error: unknown) => { throw new SetupError('agentCliSignedOut', { output: reason(error) }) })
  const agent = parsed(GithubUser, text)
  if (!agent) throw new SetupError('agentCliNoAccount')
  // Use the canonical repository name returned by GitHub so renamed repositories match incoming notifications.
  const access = parsed(RepositoryAccess, await probe([cli, 'api', `repos/${remote}`, '--jq', '{name: .full_name, push: .permissions.push}']).catch((error: unknown) => {
    throw new SetupError('repositoryUnreadable', { account: agent.login, repository: remote, output: reason(error) })
  }))
  if (!access) throw new SetupError('repositoryUnreported', { repository: remote })
  const repository = access.name
  if (access.push !== true) throw new SetupError('repositoryReadOnly', { account: agent.login, repository })
  return { ...machine, repository, github: { cli, login: agent.login, noreply: `${agent.id}+${agent.login}@users.noreply.github.com` } }
}

const AuthStatus = z.object({ appId: z.string().regex(/^cli_[A-Za-z0-9]+$/), brand: z.enum(['feishu', 'lark']).default('feishu'), identities: z.object({ bot: z.object({ status: z.string() }) }) })
const BotInfo = z.object({ bot: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), app_name: z.string().default('') }) })
/**
 * Verify that the configured Feishu CLI is authenticated as a bot and restricted to strict mode `bot`.
 * Workers invoke this CLI as `lark-cli`, so a CLI that also permits a user identity would let workers act as that user.
 */
export async function resolveFeishuBot(machine: Machine, feishu: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<FeishuBot | undefined> {
  const { cli: name } = FeishuBotSchema.parse(feishu ?? {})
  if (!name) return undefined
  const fail = (error: unknown): never => { throw error instanceof SetupError ? error : new SetupError('feishuCliFailed', { output: reason(error) }) }
  let cli = ''
  try { cli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { fail(error) }
  const run = (...args: string[]): Promise<string> => probe(['env', 'LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1', 'LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1', cli, ...args]).catch(fail)
  const text = await run('auth', 'status')
  const status = parsed(AuthStatus, text.slice(text.indexOf('{')))
  if (!status) return fail(new SetupError('feishuNoApp'))
  if (status.identities.bot.status !== 'ready') fail(new SetupError('feishuBotNotReady', { app: status.appId, status: status.identities.bot.status }))
  const mode = /strict-mode:\s*(\w+)/.exec(await run('config', 'strict-mode'))?.[1]
  if (mode !== 'bot') fail(new SetupError('feishuUserIdentity', { mode: mode ?? 'unknown' }))
  // `--format json` unwraps only `data`, whereas this endpoint returns the payload under `bot`.
  const info = parsed(BotInfo, (await run('api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson')).split('\n')[0] ?? '')
  if (!info) return fail(new SetupError('feishuNoBot'))
  return { cli, appId: status.appId, brand: status.brand, botId: info.bot.open_id, name: info.bot.app_name }
}

const SlackIdentity = z.object({ url: z.url({ protocol: /^https$/ }), user: z.string(), user_id: z.string(), team_id: z.string(),
  bot_id: z.string().optional(), enterprise_id: z.string().nullish() })
/** The bot last found behind a bot token, which is named by its hash. */
export interface KnownSlackBot { token: string; identity: z.infer<typeof SlackIdentity> }
/** Longest setup waits for each Slack answer; other Sources wait with it. */
const SLACK_CHECK_MS = 10_000
/**
 * Verify that the two token files hold a bot token and an app-level token that Slack accepts. A user token is refused: with it
 * the host and the workers would act as that person. While Slack cannot be reached, the bot found before by the same token,
 * kept in `known`, stands in, and the Source's connection retries by itself.
 * @throws SetupError `slackUnreachable` when there is none.
 */
export async function resolveSlackBot(slack: unknown, signal?: AbortSignal,
  known?: { get(): KnownSlackBot | undefined; set(bot: KnownSlackBot): void }): Promise<SlackBot | undefined> {
  const files = SlackBotSchema.parse(slack ?? {})
  if (!files.botTokenFile && !files.appTokenFile) return undefined
  for (const field of ['botTokenFile', 'appTokenFile'] as const) if (!files[field]) throw new SetupError('slackTokenUnset', { field })
  const read = (file: string, kind: 'bot' | 'app') => readToken(file, kind)
    .catch((error: unknown) => { throw new SetupError('slackTokenUnreadable', { file, output: reason(error) }) })
  const [bot, app] = [await read(files.botTokenFile, 'bot'), await read(files.appTokenFile, 'app')]
  const within = () => { const timeout = AbortSignal.timeout(SLACK_CHECK_MS); return signal ? AbortSignal.any([signal, timeout]) : timeout }
  const token = createHash('sha256').update(bot).digest('hex'), before = known?.get()
  let identity = before?.token === token ? before.identity : undefined
  try {
    identity = SlackIdentity.parse(await slackCall(bot, 'auth.test', {}, within()))
    if (!identity.bot_id) throw new SetupError('slackNotBot')
    known?.set({ token, identity })
    // Slack answers with a single-use address; one that is never opened simply expires.
    await slackCall(app, 'apps.connections.open', {}, within()).catch((error: unknown) => {
      if (!slackOutage(error)) throw new SetupError('slackSocketFailed', { output: reason(error) })
    })
  } catch (error) {
    if (error instanceof SetupError) throw error
    if (!slackOutage(error)) throw new SetupError('slackAuthFailed', { output: reason(error) })
    if (!identity) throw new SetupError('slackUnreachable', { output: reason(error) })
  }
  return { ...files, userId: identity.user_id, botId: identity.bot_id ?? '', name: identity.user, teamId: identity.team_id, url: identity.url,
    ...identity.enterprise_id ? { enterpriseId: identity.enterprise_id } : {} }
}
