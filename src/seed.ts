/**
 * Fork: declarative first-start seeding, config folder scaffolding (`--init`) and validation (`--check`), and SQLite-to-YAML
 * migration (`--export`).
 * Reuses the plugin's own ConfigStore, Store, SourceRegistry, Policy, Eval, Executor and Prompts schemas so generated
 * YAML/Markdown config folders match panel saves and fail closed on any invalid setting.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { ConfigStore, hasConfigFiles, loadConfigDir, normalizeIdentityList, writeConfigDir } from './app/config-store.ts'
import { PromptConfigSchema, defaultPrompts, validatePrompts, type PromptConfig } from './app/prompts.ts'
import { Store } from './app/store.ts'
import { FORK_RULES, FORK_RULE_GITHUB_CONFIG, applyForkRules } from './fork-rules.ts'
import { EvalConfigSchema, ExecutorConfigSchema, PolicyConfigSchema, RoleModelSchema, RuleSchema, SettingsSchema,
  type RoleModel, type Settings } from './policy.ts'
import { DEFAULT_PROMPT_MAX_CHARS } from './limits.ts'
import { feishuKind } from './sources/feishu.ts'
import { slackKind } from './sources/slack.ts'
import { githubKind } from './sources/github.ts'
import { SourceRegistry } from './sources/registry.ts'

/** Container default for the GitHub CLI path; the container holds only the agent's credentials so no wrapper is needed. */
export const DEFAULT_GITHUB_CLI = '/usr/local/bin/gh'
/**
 * Ticket directory root seeded under the workspace root, beside the repository checkout. The plugin's own default,
 * `<stateDir>/work`, lies in the Harness home, which a Docker daemon attached to the container never mounts: `docker run
 * -v <ticket dir>` would then mount nothing, and a ticket worktree's `.git` must reach the checkout's, under the workspace.
 */
export const DEFAULT_TICKET_ROOT_NAME = '.superagent-tickets'
const DEFAULT_DISCLOSURE_LINE = 'This is by an automated agent, not a human.'
const DEFAULT_DISCLOSURE_BLOCK_RE = /(?:^|\n+)Begin every message posted on GitHub, including comments, review replies and PR descriptions, with this line: This is by an automated agent, not a human\.\s+IM messages do not carry it: the bot account already identifies itself\.(?:\n+|$)/

const SourceSeedSchema = z.object({
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
}).strict()

const PromptOverrideSeedSchema = z.object({
  text: z.string(),
  base: z.string().optional(),
}).strict()

const PromptsSeedSchema = z.object({
  commitAuthor: z.string().trim().min(1).optional(),
  disclosureLine: z.union([z.string().trim().min(1), z.literal(false)]).optional(),
  communication: z.string().optional(),
  scope: z.string().optional(),
  delivery: z.string().optional(),
  skills: z.record(z.string(), z.string()).optional(),
  overrides: z.record(z.string(), PromptOverrideSeedSchema).optional(),
}).strict()

export const SeedFileSchema = z.object({
  paused: z.boolean().optional(),
  workspace: z.object({
    directory: z.string().trim().min(1).refine(dir => isAbsolute(dir), 'workspace.directory must be an absolute path').optional(),
    autoClone: z.boolean().optional(),
  }).strict().optional(),
  sources: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), SourceSeedSchema).optional(),
  policy: z.object({
    rules: z.array(RuleSchema).optional(),
    sources: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), z.record(z.string(), z.unknown())).optional(),
  }).strict().optional(),
  eval: z.object({
    mode: z.enum(['off', 'observe', 'auto']).optional(),
    timeoutSeconds: z.number().int().optional(),
    model: RoleModelSchema.nullable().optional(),
  }).strict().optional(),
  executor: z.object({
    model: RoleModelSchema.nullable().optional(),
    maxWorkers: z.number().int().optional(),
    selfReviewRounds: z.number().int().optional(),
    directory: z.string().optional(),
    prepare: z.string().optional(),
    blockedCommands: z.array(z.string()).optional(),
  }).strict().optional(),
  prompts: PromptsSeedSchema.optional(),
}).strict()
export type SeedFile = z.infer<typeof SeedFileSchema>

/** Declarative environment variables that customize a freshly seeded database. */
export const SEED_ENV_KEYS = [
  'DSH_SUPERAGENT_GITHUB_REPOSITORY',
  'DSH_SUPERAGENT_GITHUB_CLI',
  'DSH_SUPERAGENT_GITHUB_ENABLED',
  'DSH_SUPERAGENT_GITHUB_ALLOWED',
  'DSH_SUPERAGENT_GITHUB_BOTS',
  'DSH_SUPERAGENT_GITHUB_OBSERVE_ISSUES',
  'DSH_SUPERAGENT_GITHUB_OBSERVE_PULLS',
  'DSH_SUPERAGENT_GITHUB_OBSERVE_COMMENTS',
  'DSH_SUPERAGENT_GITHUB_OBSERVE_CI',
  'DSH_SUPERAGENT_GITHUB_POLL_SECONDS',
  'DSH_SUPERAGENT_PAUSED',
  'DSH_SUPERAGENT_EVAL_MODE',
  'DSH_SUPERAGENT_EVAL_MODEL',
  'DSH_SUPERAGENT_EXECUTOR_MODEL',
  'DSH_SUPERAGENT_MAX_WORKERS',
  'DSH_SUPERAGENT_MAX_SELF_REVIEW_ROUNDS',
  'DSH_SUPERAGENT_REPO_DIR',
  'DSH_SUPERAGENT_AUTO_CLONE',
  'DSH_SUPERAGENT_PREPARE_COMMAND',
  'DSH_SUPERAGENT_TICKET_ROOT',
  'DSH_SUPERAGENT_BLOCKED_COMMANDS',
  'DSH_SUPERAGENT_COMMIT_AUTHOR',
  'DSH_SUPERAGENT_DISCLOSURE_LINE',
] as const
/** The seed variables that also apply beside a config folder that exists already: the checkout and the pause, which are not in it. */
const KEPT_CONFIG_ENV_KEYS: ReadonlySet<string> = new Set([
  'DSH_SUPERAGENT_GITHUB_REPOSITORY', 'DSH_SUPERAGENT_REPO_DIR', 'DSH_SUPERAGENT_AUTO_CLONE', 'DSH_SUPERAGENT_PAUSED',
])

export interface SeedPlan {
  readonly settings: Settings
  readonly customRules: boolean
  readonly prompts?: PromptConfig
  readonly repository: string
  readonly repoDir: string
  readonly autoClone: boolean
  readonly hasConfig: boolean
  /** The pause the environment or the seed file asks for; absent when neither does and `settings.paused` is a default. */
  readonly requestedPause?: boolean
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

/** Default git branch prefix for ticket worktrees; kept specific to avoid directory/file ref conflicts with repos that already have an `agent` branch. */
export const DEFAULT_BRANCH_PREFIX = 'superagent'

/** Build the standard per-ticket worktree prepare command against a local repository clone. */
export function defaultPrepareCommand(repoDir: string): string {
  const dir = shellQuote(repoDir)
  return [
    `git -C ${dir} fetch --no-tags "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" "\${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&`,
    `git -C ${dir} worktree add -b "${DEFAULT_BRANCH_PREFIX}/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"`,
  ].join('\n')
}

function readEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key]
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  return trimmed === '' ? undefined : trimmed
}

function parseBool(value: string | undefined, name: string): boolean | undefined {
  if (value === undefined) return undefined
  switch (value.toLowerCase()) {
    case '1': case 'true': case 'yes': return true
    case '0': case 'false': case 'no': return false
    default: throw new Error(`${name} must be a boolean (true/false/1/0), got ${JSON.stringify(value)}`)
  }
}

function parseIntEnv(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined
  if (!/^-?\d+$/.test(value)) throw new Error(`${name} must be an integer, got ${JSON.stringify(value)}`)
  return Number(value)
}

function parseCsv(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined
  return value.split(',').map(item => item.trim()).filter(Boolean)
}

/** The effort ids DSH's model providers offer. Only these are split off a model value, since model ids may contain colons (`llama3:8b`). */
const REASONING_EFFORTS: readonly string[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * Parse a role model env value (`provider/model` or `provider/model:effort`, or `none`/`default` to inherit).
 * A suffix that is not a known effort stays part of the model id; a seed file can name any model and effort separately.
 */
export function parseRoleModel(spec: string, name = 'model'): RoleModel | null {
  const trimmed = spec.trim()
  if (!trimmed || trimmed.toLowerCase() === 'none' || trimmed.toLowerCase() === 'default') return null
  const slash = trimmed.indexOf('/')
  if (slash <= 0 || slash === trimmed.length - 1) {
    throw new Error(`${name} must be formatted as provider/model or provider/model:effort, got ${JSON.stringify(spec)}`)
  }
  const provider = trimmed.slice(0, slash).trim()
  const rest = trimmed.slice(slash + 1).trim()
  const colon = rest.lastIndexOf(':')
  const suffix = rest.slice(colon + 1).trim()
  const effort = colon > 0 && REASONING_EFFORTS.includes(suffix) ? suffix : undefined
  const model = effort ? rest.slice(0, colon).trim() : rest
  if (!provider || !model || (colon > 0 && !suffix)) {
    throw new Error(`${name} must be formatted as provider/model or provider/model:effort, got ${JSON.stringify(spec)}`)
  }
  return RoleModelSchema.parse({ provider, model, ...effort ? { reasoningEffort: effort } : {} })
}

function applyPromptCustomizations(
  seedPrompts: SeedFile['prompts'] | undefined,
  envCommitAuthor: string | undefined,
  envDisclosureLine: string | undefined,
): PromptConfig | undefined {
  const commitAuthor = envCommitAuthor ?? seedPrompts?.commitAuthor
  const disclosureLine: string | false | undefined = envDisclosureLine !== undefined
    ? (envDisclosureLine.toLowerCase() === 'none' || envDisclosureLine.toLowerCase() === 'false' ? false : envDisclosureLine)
    : seedPrompts?.disclosureLine
  const hasExplicitSections = seedPrompts !== undefined && (
    seedPrompts.communication !== undefined
    || seedPrompts.scope !== undefined
    || seedPrompts.delivery !== undefined
    || seedPrompts.skills !== undefined
    || seedPrompts.overrides !== undefined
  )
  if (!hasExplicitSections && commitAuthor === undefined && disclosureLine === undefined) return undefined

  const base = defaultPrompts()
  let communication = seedPrompts?.communication ?? base.communication
  const scope = seedPrompts?.scope ?? base.scope
  let delivery = seedPrompts?.delivery ?? base.delivery

  if (disclosureLine === false) {
    communication = communication.replace(DEFAULT_DISCLOSURE_BLOCK_RE, (match) =>
      match.startsWith('\n') && match.endsWith('\n') ? '\n\n' : '').trim()
  } else if (disclosureLine !== undefined && disclosureLine !== DEFAULT_DISCLOSURE_LINE) {
    if (communication.includes(DEFAULT_DISCLOSURE_LINE)) {
      // A function, so `$&`, `$$` and the like in the line stay literal.
      communication = communication.replace(DEFAULT_DISCLOSURE_LINE, () => disclosureLine)
    } else {
      communication = `${communication.trimEnd()}\n\nBegin every message posted on GitHub, including comments, review replies and PR descriptions, with this line: ${disclosureLine}`
    }
  }

  if (commitAuthor !== undefined) {
    delivery = `${delivery.trimEnd()}\n\nCommit as author: ${commitAuthor}.`
  }

  return PromptConfigSchema.parse({
    communication,
    scope,
    delivery,
    skills: seedPrompts?.skills ?? base.skills,
    ...seedPrompts?.overrides ? { overrides: seedPrompts.overrides } : {},
  })
}

/** Resolve and strictly validate the initial Superagent settings, workspace plan, and prompt customizations. */
export function resolveSeedPlan(options: {
  seedJson?: unknown
  env?: NodeJS.ProcessEnv
  workspaceHasGit?: boolean
  workspaceRoot?: string
}): SeedPlan {
  const env = options.env ?? {}
  const workspaceRoot = options.workspaceRoot ?? '/workspace'
  const seed = options.seedJson === undefined ? undefined : SeedFileSchema.parse(options.seedJson)
  const hasEnvConfig = SEED_ENV_KEYS.some(key => readEnv(env, key) !== undefined)
  const hasConfig = seed !== undefined || hasEnvConfig

  const registry = new SourceRegistry(() => SettingsSchema.parse({}))
  registry.register(githubKind)
  registry.register(feishuKind)
  registry.register(slackKind)

  // --- GitHub Source ---
  const seedGithub = seed?.sources?.github
  const githubConfigRaw: Record<string, unknown> = {
    cli: DEFAULT_GITHUB_CLI,
    ...seedGithub?.config,
  }
  const envRepo = readEnv(env, 'DSH_SUPERAGENT_GITHUB_REPOSITORY')
  if (envRepo !== undefined) githubConfigRaw.repository = envRepo
  const envCli = readEnv(env, 'DSH_SUPERAGENT_GITHUB_CLI')
  if (envCli !== undefined) githubConfigRaw.cli = envCli
  const envObserveIssues = parseBool(readEnv(env, 'DSH_SUPERAGENT_GITHUB_OBSERVE_ISSUES'), 'DSH_SUPERAGENT_GITHUB_OBSERVE_ISSUES')
  if (envObserveIssues !== undefined) githubConfigRaw.observeIssues = envObserveIssues
  const envObservePulls = parseBool(readEnv(env, 'DSH_SUPERAGENT_GITHUB_OBSERVE_PULLS'), 'DSH_SUPERAGENT_GITHUB_OBSERVE_PULLS')
  if (envObservePulls !== undefined) githubConfigRaw.observePulls = envObservePulls
  const envObserveComments = parseBool(readEnv(env, 'DSH_SUPERAGENT_GITHUB_OBSERVE_COMMENTS'), 'DSH_SUPERAGENT_GITHUB_OBSERVE_COMMENTS')
  if (envObserveComments !== undefined) githubConfigRaw.observeComments = envObserveComments
  const envObserveCi = parseBool(readEnv(env, 'DSH_SUPERAGENT_GITHUB_OBSERVE_CI'), 'DSH_SUPERAGENT_GITHUB_OBSERVE_CI')
  if (envObserveCi !== undefined) githubConfigRaw.observeCi = envObserveCi
  const envPollSeconds = parseIntEnv(readEnv(env, 'DSH_SUPERAGENT_GITHUB_POLL_SECONDS'), 'DSH_SUPERAGENT_GITHUB_POLL_SECONDS')
  if (envPollSeconds !== undefined) githubConfigRaw.pollSeconds = envPollSeconds

  // A fresh database that keeps the fork's Policy rules (`writeSeedDatabase` offers them through `seedForkRules`)
  // also seeds the GitHub switches those rules need. An explicit seed-file or env setting keeps its value.
  if (seed?.policy?.rules === undefined) {
    for (const id of FORK_RULES.map(rule => rule.id)) {
      for (const [field, value] of Object.entries(FORK_RULE_GITHUB_CONFIG[id] ?? {})) {
        if (value !== undefined && githubConfigRaw[field] === undefined) githubConfigRaw[field] = value
      }
    }
  }

  const validatedGithubConfig = githubKind.schema.parse(githubConfigRaw)
  const repository = validatedGithubConfig.repository

  // --- Workspace / Repo dir ---
  const envRepoDir = readEnv(env, 'DSH_SUPERAGENT_REPO_DIR')
  if (envRepoDir !== undefined && !isAbsolute(envRepoDir)) {
    throw new Error(`DSH_SUPERAGENT_REPO_DIR must be an absolute path, got ${JSON.stringify(envRepoDir)}`)
  }
  const repoName = repository ? repository.split('/')[1]! : ''
  const explicitRepoDir = envRepoDir ?? seed?.workspace?.directory
  // Lexically normalized (`/workspace/r/` -> `/workspace/r`, no symlinks
  // followed), so the prepare command and the default workspace name one path.
  const repoDir = explicitRepoDir !== undefined
    ? resolve(explicitRepoDir)
    : (repository ? (options.workspaceHasGit ? workspaceRoot : join(workspaceRoot, repoName)) : '')
  const autoClone = parseBool(readEnv(env, 'DSH_SUPERAGENT_AUTO_CLONE'), 'DSH_SUPERAGENT_AUTO_CLONE')
    ?? seed?.workspace?.autoClone
    ?? true

  // --- Policy ---
  const policySourcesRaw: Record<string, Record<string, unknown>> = {}
  for (const [id, part] of Object.entries(seed?.policy?.sources ?? {})) {
    policySourcesRaw[id] = {
      ...part,
      ...part.allowed !== undefined ? { allowed: normalizeIdentityList(part.allowed) } : {},
      ...part.bots !== undefined ? { bots: normalizeIdentityList(part.bots) } : {},
    }
  }
  const envAllowed = parseCsv(readEnv(env, 'DSH_SUPERAGENT_GITHUB_ALLOWED'))
  if (envAllowed !== undefined) {
    policySourcesRaw.github = { ...policySourcesRaw.github, allowed: envAllowed.map(id => ({ id })) }
  }
  const envBots = parseCsv(readEnv(env, 'DSH_SUPERAGENT_GITHUB_BOTS'))
  if (envBots !== undefined) {
    policySourcesRaw.github = { ...policySourcesRaw.github, bots: envBots.map(id => ({ id })) }
  }
  const validatedPolicySources = registry.validatePolicy(policySourcesRaw)
  const policy = PolicyConfigSchema.parse({
    ...seed?.policy?.rules !== undefined ? { rules: seed.policy.rules } : {},
    sources: validatedPolicySources,
  })
  const githubAllowedCount = policy.sources.github?.allowed.length ?? 0

  // --- Readiness defaults: both repository + at least one allowed GitHub account -> enabled & unpaused ---
  const readyForGithub = repository !== '' && githubAllowedCount > 0
  const envGithubEnabled = parseBool(readEnv(env, 'DSH_SUPERAGENT_GITHUB_ENABLED'), 'DSH_SUPERAGENT_GITHUB_ENABLED')
  const githubEnabled = envGithubEnabled ?? seedGithub?.enabled ?? readyForGithub

  const envPaused = parseBool(readEnv(env, 'DSH_SUPERAGENT_PAUSED'), 'DSH_SUPERAGENT_PAUSED')
  const requestedPause = envPaused ?? seed?.paused
  const paused = requestedPause ?? !readyForGithub

  // --- Other Sources (Feishu, Slack + any additional sources declared in seed file) ---
  const validatedSources: Settings['sources'] = {
    github: registry.validate('github', { enabled: githubEnabled, config: validatedGithubConfig }),
    feishu: registry.validate('feishu', {
      enabled: seed?.sources?.feishu?.enabled ?? false,
      config: seed?.sources?.feishu?.config ?? {},
    }),
    slack: registry.validate('slack', {
      enabled: seed?.sources?.slack?.enabled ?? false,
      config: seed?.sources?.slack?.config ?? {},
    }),
  }
  for (const [id, entry] of Object.entries(seed?.sources ?? {})) {
    if (id === 'github' || id === 'feishu' || id === 'slack') continue
    validatedSources[id] = { enabled: entry.enabled ?? false, config: entry.config ?? {} }
  }

  // --- Eval ---
  const envEvalMode = readEnv(env, 'DSH_SUPERAGENT_EVAL_MODE')
  const envEvalModel = readEnv(env, 'DSH_SUPERAGENT_EVAL_MODEL')
  const evalConfig = EvalConfigSchema.parse({
    mode: envEvalMode ?? seed?.eval?.mode ?? 'off',
    ...seed?.eval?.timeoutSeconds !== undefined ? { timeoutSeconds: seed.eval.timeoutSeconds } : {},
    ...envEvalModel !== undefined
      ? { model: parseRoleModel(envEvalModel, 'DSH_SUPERAGENT_EVAL_MODEL') }
      : seed?.eval?.model !== undefined ? { model: seed.eval.model } : {},
  })

  // --- Executor ---
  const envExecModel = readEnv(env, 'DSH_SUPERAGENT_EXECUTOR_MODEL')
  const envMaxWorkers = parseIntEnv(readEnv(env, 'DSH_SUPERAGENT_MAX_WORKERS'), 'DSH_SUPERAGENT_MAX_WORKERS')
  const envMaxSelfReviewRounds = parseIntEnv(readEnv(env, 'DSH_SUPERAGENT_MAX_SELF_REVIEW_ROUNDS'), 'DSH_SUPERAGENT_MAX_SELF_REVIEW_ROUNDS')
  const envPrepare = env.DSH_SUPERAGENT_PREPARE_COMMAND
  const envBlocked = readEnv(env, 'DSH_SUPERAGENT_BLOCKED_COMMANDS')
  const prepare = envPrepare !== undefined && envPrepare.trim() !== ''
    ? envPrepare
    : seed?.executor?.prepare !== undefined
      ? seed.executor.prepare
      : (repository && repoDir ? defaultPrepareCommand(repoDir) : '')
  const blockedCommands = envBlocked !== undefined
    ? envBlocked.split(/[\s,]+/).filter(Boolean)
    : seed?.executor?.blockedCommands
  const envTicketRoot = readEnv(env, 'DSH_SUPERAGENT_TICKET_ROOT')
  if (envTicketRoot !== undefined && !isAbsolute(envTicketRoot)) {
    throw new Error(`DSH_SUPERAGENT_TICKET_ROOT must be an absolute path, got ${JSON.stringify(envTicketRoot)}`)
  }
  // An explicit empty `executor.directory` in the seed file keeps the plugin's own `<stateDir>/work`.
  const ticketRoot = envTicketRoot !== undefined
    ? resolve(envTicketRoot)
    : seed?.executor?.directory ?? join(workspaceRoot, DEFAULT_TICKET_ROOT_NAME)
  const executor = ExecutorConfigSchema.parse({
    ...envExecModel !== undefined
      ? { model: parseRoleModel(envExecModel, 'DSH_SUPERAGENT_EXECUTOR_MODEL') }
      : seed?.executor?.model !== undefined ? { model: seed.executor.model } : {},
    ...envMaxWorkers !== undefined
      ? { maxWorkers: envMaxWorkers }
      : seed?.executor?.maxWorkers !== undefined ? { maxWorkers: seed.executor.maxWorkers } : {},
    ...envMaxSelfReviewRounds !== undefined
      ? { selfReviewRounds: envMaxSelfReviewRounds }
      : seed?.executor?.selfReviewRounds !== undefined ? { selfReviewRounds: seed.executor.selfReviewRounds } : {},
    directory: ticketRoot,
    prepare,
    ...blockedCommands !== undefined ? { blockedCommands } : {},
  })

  const settings = SettingsSchema.parse({ paused, sources: validatedSources, policy, eval: evalConfig, executor })

  // --- Prompts ---
  const prompts = applyPromptCustomizations(
    seed?.prompts,
    readEnv(env, 'DSH_SUPERAGENT_COMMIT_AUTHOR'),
    readEnv(env, 'DSH_SUPERAGENT_DISCLOSURE_LINE'),
  )

  return {
    settings,
    customRules: seed?.policy?.rules !== undefined,
    ...prompts ? { prompts } : {},
    repository,
    repoDir,
    autoClone,
    hasConfig,
    ...requestedPause !== undefined ? { requestedPause } : {},
  }
}

/**
 * Write a freshly seeded YAML/Markdown config folder plus operational `paused` state in `orchestrator.sqlite`.
 * `configDir` defaults to `DSH_SUPERAGENT_CONFIG_DIR` or `<dirname(dbPath)>/config`.
 */
export function writeSeedDatabase(dbPath: string, plan: SeedPlan, configDir?: string, options: { force?: boolean } = {}): string {
  const targetDir = resolve(configDir || process.env.DSH_SUPERAGENT_CONFIG_DIR?.trim() || join(dirname(dbPath), 'config'))
  if (!options.force && hasConfigFiles(targetDir)) {
    throw new Error(`Configuration directory already contains config files: ${targetDir} (pass --force to overwrite the ones this writes and keep the others)`)
  }
  const defaultPolicy = PolicyConfigSchema.parse({})
  const baseRules = plan.customRules
    ? plan.settings.policy.rules
    : [...defaultPolicy.rules, ...FORK_RULES.filter(rule => !defaultPolicy.rules.some(existing => existing.id === rule.id))]
  const { paused, ...rest } = plan.settings
  const configSettings = { ...rest, policy: { ...rest.policy, rules: baseRules } }
  // The checks of a save in the panel, so no seeded override is one dsh-superagent would refuse or never apply.
  const prompts = plan.prompts ? validatePrompts(plan.prompts, {}, DEFAULT_PROMPT_MAX_CHARS) : defaultPrompts()
  // A folder without its pause would start unpaused, so neither stays without the other.
  writeConfigDir(targetDir, configSettings, prompts, { record: () => {
    const store = new Store(dbPath)
    try { store.setPaused(paused) } finally { store.close() }
  } })
  return targetDir
}

/**
 * Load `configDir` as dsh-superagent does at startup, without changing it.
 * @returns What dsh-superagent accepts and only logs: overrides it does not use, or that lack a placeholder of their template.
 * @throws When dsh-superagent would refuse to start with the folder.
 */
export function checkConfigDir(configDir: string): string[] {
  const config = new ConfigStore(resolve(configDir), { readOnly: true })
  return [
    ...config.unusedOverrides().map(part => `prompts/overrides/${part}.md names no built-in prompt part, so it is not used`),
    ...config.incompleteOverrides().map(({ part, missing }) => `prompts/overrides/${part}.md lacks ${missing.join(', ')}`),
  ]
}

/**
 * Seed only the operational `paused` state beside a config folder that exists already, such as one mounted from a Git checkout.
 * The folder is checked and never written, so it may be read-only. Its files say what should run, so nothing is paused unless
 * the environment or the seed file asks for it.
 */
export function seedBesideConfigDir(dbPath: string, plan: SeedPlan, configDir: string): void {
  loadConfigDir(resolve(configDir))
  const store = new Store(dbPath)
  try { store.setPaused(plan.requestedPause ?? false) } finally { store.close() }
}

/** Scaffold a fresh default configuration folder (`eval.yaml`, `executor.yaml`, `policy.yaml`, `sources/github.yaml`); without prompt files, every prompt follows the built-in text. */
export function initConfigDir(configDir: string, options: { force?: boolean } = {}): string {
  const targetDir = resolve(configDir)
  if (!options.force && hasConfigFiles(targetDir)) {
    throw new Error(`Configuration directory already contains config files: ${targetDir} (pass --force to overwrite the ones this writes and keep the others)`)
  }
  const base = SettingsSchema.parse({
    sources: {
      github: { enabled: true, config: githubKind.schema.parse({}) },
    },
  })
  const withFork = applyForkRules(base)
  const { paused: _paused, ...configSettings } = withFork
  writeConfigDir(targetDir, configSettings, defaultPrompts())
  return targetDir
}

/**
 * Export legacy SQLite settings and prompts from `dbPath` into a YAML/Markdown config folder without deleting legacy KV rows.
 * With `force` the folder holds exactly what the database does: config files it does not have, such as a skill of an earlier
 * export deleted since, are deleted and listed as `removed`.
 */
export function exportFromDatabase(dbPath: string, configDir?: string, options: { force?: boolean } = {}): {
  configDir: string; paused: boolean; hasLegacySettings: boolean; hasLegacyPrompts: boolean; removed: string[]
} {
  if (!existsSync(dbPath)) throw new Error(`Database file does not exist: ${dbPath}`)
  const targetDir = resolve(configDir || process.env.DSH_SUPERAGENT_CONFIG_DIR?.trim() || join(dirname(dbPath), 'config'))
  if (!options.force && hasConfigFiles(targetDir)) {
    throw new Error(`Configuration directory already contains config files: ${targetDir} (pass --force to replace them, which deletes the skills, overrides and Sources the database does not have)`)
  }
  const store = new Store(dbPath)
  try {
    const legacySettings = store.readLegacySettings()
    const legacyPrompts = store.readLegacyPrompts()
    const settings = legacySettings ?? SettingsSchema.parse({})
    const sources: Settings['sources'] = {
      ...settings.sources,
      github: settings.sources.github ?? { enabled: true, config: githubKind.schema.parse({}) },
    }
    const { paused: _paused, ...rest } = { ...settings, sources }
    let removed: string[]
    try { removed = writeConfigDir(targetDir, rest, legacyPrompts ?? defaultPrompts(), { replace: options.force }) }
    catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`Exported nothing, since dsh-superagent would refuse to load the result: ${reason}. Correct it in the panel of the version that wrote this database, then export again.`, { cause: error })
    }
    // Opening the database carried the legacy pause over, unless a person paused or resumed since.
    const paused = store.paused()
    return { configDir: targetDir, paused, hasLegacySettings: legacySettings !== undefined, hasLegacyPrompts: legacyPrompts !== undefined, removed }
  } finally {
    store.close()
  }
}

function runCli(argv: string[]): void {
  let mode: 'resolve' | 'write' | 'init' | 'export' | 'check' | undefined
  let dbPath = ''
  let configDir: string | undefined
  let seedJsonPath: string | undefined
  let workspaceHasGit: boolean | undefined
  let workspaceRoot = '/workspace'
  let force = false
  let keepConfig = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--resolve') mode = 'resolve'
    else if (arg === '--write') { mode = 'write'; dbPath = argv[++i] ?? '' }
    else if (arg === '--init') { mode = 'init'; configDir = argv[++i] ?? '' }
    else if (arg === '--check') { mode = 'check'; configDir = argv[++i] ?? '' }
    else if (arg === '--export') { mode = 'export'; dbPath = argv[++i] ?? '' }
    else if (arg === '--config-dir') configDir = argv[++i] ?? ''
    else if (arg === '--seed-json') seedJsonPath = argv[++i] ?? ''
    else if (arg === '--workspace-has-git') workspaceHasGit = true
    else if (arg === '--workspace-root') workspaceRoot = argv[++i] ?? ''
    else if (arg === '--force') force = true
    else if (arg === '--keep-config') keepConfig = true
    else throw new Error(`Unknown option: ${arg}`)
  }
  if (!mode) {
    throw new Error('Usage: seed.js --resolve | --write <db-path> [--config-dir <dir>] [--seed-json <file>] [--workspace-root <dir>] [--force | --keep-config] | --init <config-dir> [--force] | --check <config-dir> | --export <db-path> [--config-dir <dir>] [--force]')
  }
  if ((mode === 'write' || mode === 'export') && !dbPath) throw new Error(`--${mode} requires a database path`)
  if ((mode === 'init' || mode === 'check') && !configDir) throw new Error(`--${mode} requires a config directory path`)
  if (keepConfig && (mode !== 'write' || force)) throw new Error('--keep-config goes with --write, and not with --force')
  if (configDir === '') throw new Error('--config-dir requires a directory path')
  if (seedJsonPath === '') throw new Error('--seed-json requires a file path')

  if (mode === 'init') {
    const written = initConfigDir(configDir!, { force })
    process.stdout.write(JSON.stringify({ configDir: written }) + '\n')
    return
  }

  if (mode === 'check') {
    const warnings = checkConfigDir(configDir!)
    process.stdout.write(JSON.stringify({ configDir: resolve(configDir!), warnings }) + '\n')
    return
  }

  if (mode === 'export') {
    const result = exportFromDatabase(dbPath, configDir, { force })
    if (existsSync(`${dbPath}-wal`)) throw new Error(`Exported database left a WAL file behind: ${dbPath}-wal`)
    process.stdout.write(JSON.stringify(result) + '\n')
    return
  }

  const seedJson = seedJsonPath === undefined ? undefined : JSON.parse(readFileSync(seedJsonPath, 'utf8')) as unknown
  const detectedWorkspaceGit = workspaceHasGit ?? existsSync(join(workspaceRoot, '.git'))
  const plan = resolveSeedPlan({ seedJson, env: process.env, workspaceHasGit: detectedWorkspaceGit, workspaceRoot })

  if (mode === 'resolve') {
    process.stdout.write(JSON.stringify({
      repository: plan.repository,
      repoDir: plan.repoDir,
      autoClone: plan.autoClone,
      hasConfig: plan.hasConfig,
    }) + '\n')
    return
  }

  const targetDir = resolve(configDir || process.env.DSH_SUPERAGENT_CONFIG_DIR?.trim() || join(dirname(dbPath), 'config'))
  if (keepConfig && hasConfigFiles(targetDir)) {
    seedBesideConfigDir(dbPath, plan, targetDir)
    const ignored = SEED_ENV_KEYS.filter(name => !KEPT_CONFIG_ENV_KEYS.has(name) && readEnv(process.env, name) !== undefined)
    if (ignored.length) process.stderr.write(`Settings come from ${targetDir}, so these variables have no effect: ${ignored.join(', ')}\n`)
    if (seedJson !== undefined) process.stderr.write(`Settings come from ${targetDir}, so the seed file has no effect beyond the repository and the pause\n`)
  } else {
    writeSeedDatabase(dbPath, plan, targetDir, { force })
  }
  if (existsSync(`${dbPath}-wal`)) throw new Error(`Seeded database left a WAL file behind: ${dbPath}-wal`)
}

const isMain = (): boolean => {
  const invoked = process.argv[1]
  if (!invoked) return false
  const canonical = (path: string): string => { try { return realpathSync(path) } catch { return resolve(path) } }
  return canonical(invoked) === canonical(fileURLToPath(import.meta.url))
}
if (isMain()) runCli(process.argv.slice(2))
