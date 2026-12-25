import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigStore, loadConfigDir, writeConfigDir } from '../src/app/config-store.ts'
import { Prompts, builtInBase, builtInParts, defaultPrompts } from '../src/app/prompts.ts'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'
import { DEFAULT_BRANCH_PREFIX, DEFAULT_GITHUB_CLI, DEFAULT_TICKET_ROOT_NAME, checkConfigDir, defaultPrepareCommand, exportFromDatabase, initConfigDir, parseRoleModel, resolveSeedPlan, seedBesideConfigDir, writeSeedDatabase } from '../src/seed.ts'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-superagent-seed-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('defaultPrepareCommand', () => {
  it('uses the superagent/ branch prefix instead of agent/ to avoid ref collisions', () => {
    expect(DEFAULT_BRANCH_PREFIX).toBe('superagent')
    const cmd = defaultPrepareCommand('/workspace/widgets')
    expect(cmd).toContain('worktree add -b "superagent/$DSH_SUPERAGENT_NAME"')
    expect(cmd).not.toContain('"agent/$DSH_SUPERAGENT_NAME"')
  })
})

describe('parseRoleModel', () => {
  it('parses provider/model, provider/model:effort, and inherit keywords', () => {
    expect(parseRoleModel('deepseek-official/deepseek-chat')).toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })
    expect(parseRoleModel('deepseek-official/deepseek-reasoner:high')).toEqual({
      provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high',
    })
    expect(parseRoleModel('none')).toBeNull()
    expect(parseRoleModel('default')).toBeNull()
    expect(() => parseRoleModel('deepseek-chat')).toThrow(/provider\/model/)
    expect(() => parseRoleModel('deepseek-official/')).toThrow(/provider\/model/)
    expect(() => parseRoleModel('deepseek-official/deepseek-chat:')).toThrow(/provider\/model/)
  })

  it('keeps a colon that belongs to the model id', () => {
    expect(parseRoleModel('ollama/llama3:8b')).toEqual({ provider: 'ollama', model: 'llama3:8b' })
    expect(parseRoleModel('openrouter/deepseek/deepseek-r1:free')).toEqual({ provider: 'openrouter', model: 'deepseek/deepseek-r1:free' })
    expect(parseRoleModel('ollama/llama3:8b:high')).toEqual({ provider: 'ollama', model: 'llama3:8b', reasoningEffort: 'high' })
  })

  it.each(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])('splits off the reasoning effort %s', effort => {
    expect(parseRoleModel(`openrouter/vendor/model:${effort}`)).toEqual({ provider: 'openrouter', model: 'vendor/model', reasoningEffort: effort })
  })
})

describe('resolveSeedPlan', () => {
  it('stays paused with every Source and evaluation off when unconfigured, defaulting GitHub CLI to /usr/local/bin/gh', () => {
    const plan = resolveSeedPlan({ env: {} })
    expect(plan.hasConfig).toBe(false)
    expect(plan.repository).toBe('')
    expect(plan.repoDir).toBe('')
    expect(plan.settings.paused).toBe(true)
    expect(plan.settings.eval.mode).toBe('off')
    expect(plan.settings.sources.github).toMatchObject({ enabled: false, config: { repository: '', cli: DEFAULT_GITHUB_CLI, observePulls: true } })
    expect(plan.settings.sources.feishu).toMatchObject({ enabled: false })
    expect(plan.settings.executor.prepare).toBe('')
    expect(plan.settings.executor.directory).toBe(`/workspace/${DEFAULT_TICKET_ROOT_NAME}`)
    expect(plan.prompts).toBeUndefined()
  })

  it('seeds the ticket directory root under the workspace root unless the env or the seed file sets it', () => {
    expect(resolveSeedPlan({ env: {}, workspaceRoot: '/srv/ws' }).settings.executor.directory).toBe(`/srv/ws/${DEFAULT_TICKET_ROOT_NAME}`)
    const fromEnv = resolveSeedPlan({ env: { DSH_SUPERAGENT_TICKET_ROOT: '/workspace//tickets/' }, seedJson: { executor: { directory: '/elsewhere' } } })
    expect(fromEnv.hasConfig).toBe(true)
    expect(fromEnv.settings.executor.directory).toBe('/workspace/tickets')
    expect(resolveSeedPlan({ seedJson: { executor: { directory: '/srv/tickets' } } }).settings.executor.directory).toBe('/srv/tickets')
    // An explicit empty value keeps the plugin's own <stateDir>/work.
    expect(resolveSeedPlan({ seedJson: { executor: { directory: '' } } }).settings.executor.directory).toBe('')
    expect(() => resolveSeedPlan({ env: { DSH_SUPERAGENT_TICKET_ROOT: 'tickets' } })).toThrow(/DSH_SUPERAGENT_TICKET_ROOT must be an absolute path/)
  })

  it('takes pinned login:id entries from DSH_SUPERAGENT_GITHUB_ALLOWED and refuses malformed ones', () => {
    const env = (allowed: string) => ({ DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets', DSH_SUPERAGENT_GITHUB_ALLOWED: allowed })
    const plan = resolveSeedPlan({ env: env('alice:123, bob') })
    expect(plan.settings.policy.sources.github?.allowed).toEqual([{ id: 'alice:123' }, { id: 'bob' }])
    expect(plan.settings.paused).toBe(false)
    for (const bad of ['alice:', 'alice:0', 'alice:0123', 'alice, alice:123']) expect(() => resolveSeedPlan({ env: env(bad) })).toThrow()
  })

  it('auto-enables GitHub Source, unpauses, and wires the prepare command when repository and allowed accounts are set', () => {
    const plan = resolveSeedPlan({
      env: {
        DSH_SUPERAGENT_GITHUB_REPOSITORY: 'arkanecloud-dev/arkanecloud',
        DSH_SUPERAGENT_GITHUB_ALLOWED: 'louisremi, alice ',
        DSH_SUPERAGENT_GITHUB_BOTS: 'dependabot[bot]',
        DSH_SUPERAGENT_EVAL_MODEL: 'deepseek-official/deepseek-chat',
        DSH_SUPERAGENT_EXECUTOR_MODEL: 'deepseek-official/deepseek-reasoner:high',
        DSH_SUPERAGENT_MAX_WORKERS: '2',
        DSH_SUPERAGENT_MAX_SELF_REVIEW_ROUNDS: '0',
        DSH_SUPERAGENT_COMMIT_AUTHOR: 'arkanecloud-agent <1+arkanecloud-agent@users.noreply.github.com>',
        DSH_SUPERAGENT_DISCLOSURE_LINE: 'Automated PR by Arkane agent.',
      },
    })
    expect(plan.hasConfig).toBe(true)
    expect(plan.repository).toBe('arkanecloud-dev/arkanecloud')
    expect(plan.repoDir).toBe('/workspace/arkanecloud')
    expect(plan.autoClone).toBe(true)
    expect(plan.settings.paused).toBe(false)
    expect(plan.settings.eval.mode).toBe('off')
    expect(plan.settings.eval.model).toEqual({ provider: 'deepseek-official', model: 'deepseek-chat' })
    expect(plan.settings.executor.model).toEqual({ provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' })
    expect(plan.settings.executor.maxWorkers).toBe(2)
    expect(plan.settings.executor.selfReviewRounds).toBe(0)
    expect(plan.settings.executor.prepare).toBe(defaultPrepareCommand('/workspace/arkanecloud'))
    expect(plan.settings.sources.github).toMatchObject({
      enabled: true,
      config: { repository: 'arkanecloud-dev/arkanecloud', cli: DEFAULT_GITHUB_CLI },
    })
    expect(plan.settings.policy.sources.github).toMatchObject({
      allowed: [{ id: 'louisremi' }, { id: 'alice' }],
      bots: [{ id: 'dependabot[bot]' }],
    })
    expect(plan.prompts?.delivery).toContain('Commit as author: arkanecloud-agent <1+arkanecloud-agent@users.noreply.github.com>.')
    expect(plan.prompts?.communication).toContain('Automated PR by Arkane agent.')
    expect(plan.prompts?.communication).not.toContain('This is by an automated agent, not a human.')
  })

  it('stays paused when only repository is configured without allowed accounts, or when DSH_SUPERAGENT_PAUSED=true', () => {
    const partial = resolveSeedPlan({ env: { DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets' } })
    expect(partial.settings.paused).toBe(true)
    expect(partial.settings.sources.github?.enabled).toBe(false)

    const forced = resolveSeedPlan({
      env: {
        DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets',
        DSH_SUPERAGENT_GITHUB_ALLOWED: 'alice',
        DSH_SUPERAGENT_PAUSED: 'true',
        DSH_SUPERAGENT_GITHUB_ENABLED: 'false',
      },
    })
    expect(forced.settings.paused).toBe(true)
    expect(forced.settings.sources.github?.enabled).toBe(false)
  })

  it('normalizes an explicit repository directory from env or the seed file', () => {
    const fromEnv = resolveSeedPlan({
      env: {
        DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets',
        DSH_SUPERAGENT_GITHUB_ALLOWED: 'alice',
        DSH_SUPERAGENT_REPO_DIR: '/workspace//widgets/./',
      },
    })
    expect(fromEnv.repoDir).toBe('/workspace/widgets')
    expect(fromEnv.settings.executor.prepare).toBe(defaultPrepareCommand('/workspace/widgets'))
    const fromSeed = resolveSeedPlan({
      seedJson: { workspace: { directory: '/srv/repos/widgets/' }, sources: { github: { config: { repository: 'acme/widgets' } } } },
    })
    expect(fromSeed.repoDir).toBe('/srv/repos/widgets')
  })

  it('keeps replacement patterns in a custom disclosure line literal', () => {
    const line = 'Automated by $& agent, costs $$1 and $` nothing.'
    const plan = resolveSeedPlan({
      env: { DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets', DSH_SUPERAGENT_DISCLOSURE_LINE: line },
    })
    expect(plan.prompts?.communication).toContain(line)
    expect(plan.prompts?.communication).not.toContain('This is by an automated agent, not a human.')
  })

  it('uses /workspace directly when /workspace already contains .git', () => {
    const plan = resolveSeedPlan({
      env: { DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets', DSH_SUPERAGENT_GITHUB_ALLOWED: 'alice' },
      workspaceHasGit: true,
    })
    expect(plan.repoDir).toBe('/workspace')
    expect(plan.settings.executor.prepare).toBe(defaultPrepareCommand('/workspace'))
  })

  it('merges a seed file and lets env vars override matching fields', () => {
    const plan = resolveSeedPlan({
      seedJson: {
        paused: true,
        eval: { mode: 'observe', timeoutSeconds: 180 },
        sources: {
          github: {
            enabled: true,
            config: { repository: 'acme/from-file', observePulls: true, pollSeconds: 120 },
          },
        },
        policy: {
          sources: {
            github: { allowed: ['alice', { id: 'bob' }], bots: ['dependabot[bot]'] },
          },
        },
        executor: { maxWorkers: 4, selfReviewRounds: 1, blockedCommands: ['curl'] },
        prompts: { disclosureLine: false },
      },
      env: {
        DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/from-env',
        DSH_SUPERAGENT_PAUSED: 'false',
        DSH_SUPERAGENT_EVAL_MODE: 'auto',
      },
    })
    expect(plan.repository).toBe('acme/from-env')
    expect(plan.settings.paused).toBe(false)
    expect(plan.settings.eval).toEqual({ mode: 'auto', timeoutSeconds: 180, model: null })
    expect(plan.settings.sources.github).toMatchObject({
      enabled: true,
      config: { repository: 'acme/from-env', cli: DEFAULT_GITHUB_CLI, observePulls: true, pollSeconds: 120 },
    })
    expect(plan.settings.policy.sources.github).toMatchObject({
      allowed: [{ id: 'alice' }, { id: 'bob' }],
      bots: [{ id: 'dependabot[bot]' }],
    })
    expect(plan.settings.executor.maxWorkers).toBe(4)
    expect(plan.settings.executor.selfReviewRounds).toBe(1)
    expect(plan.settings.executor.blockedCommands).toEqual(['curl'])
    expect(plan.prompts?.communication).not.toContain('This is by an automated agent, not a human.')
  })

  it('seeds observePulls with the fork pr-review rule unless the configuration sets it', () => {
    // The fork rule sees a newly opened PR only when the Source observes pulls.
    expect(resolveSeedPlan({ env: {} }).settings.sources.github?.config.observePulls).toBe(true)
    expect(resolveSeedPlan({
      env: { DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets', DSH_SUPERAGENT_GITHUB_ALLOWED: 'alice' },
    }).settings.sources.github?.config.observePulls).toBe(true)

    // An explicit switch, from the env or the seed file, wins.
    expect(resolveSeedPlan({ env: { DSH_SUPERAGENT_GITHUB_OBSERVE_PULLS: 'false' } }).settings.sources.github?.config.observePulls).toBe(false)
    expect(resolveSeedPlan({
      seedJson: { sources: { github: { config: { observePulls: false } } } },
    }).settings.sources.github?.config.observePulls).toBe(false)

    // A seed file that supplies its own rules replaces the fork rules and gets no switch it did not ask for.
    expect(resolveSeedPlan({
      seedJson: { policy: { rules: [{ id: 'custom-only', name: 'Custom', enabled: true, instruction: 'Only custom rule.' }] } },
    }).settings.sources.github?.config.observePulls).toBe(false)
  })

  it('fails closed on invalid repository, unknown seed keys, or invalid boolean', () => {
    expect(() => resolveSeedPlan({ env: { DSH_SUPERAGENT_GITHUB_REPOSITORY: 'not-a-repo' } })).toThrow()
    expect(() => resolveSeedPlan({ env: { DSH_SUPERAGENT_PAUSED: 'maybe' } })).toThrow(/boolean/)
    expect(() => resolveSeedPlan({ seedJson: { bogusKey: true } })).toThrow()
    expect(() => resolveSeedPlan({ env: { DSH_SUPERAGENT_REPO_DIR: 'relative/path' } })).toThrow(/absolute/)
  })
})

describe('writeSeedDatabase, initConfigDir, exportFromDatabase and CLI', () => {
  it('writes YAML/Markdown config files, fork rules, and operational paused state cleanly with no lingering WAL file', () => {
    const dir = tempDir()
    const db = join(dir, 'orchestrator.sqlite')
    const plan = resolveSeedPlan({
      env: {
        DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets',
        DSH_SUPERAGENT_GITHUB_ALLOWED: 'alice',
        DSH_SUPERAGENT_COMMIT_AUTHOR: 'Bot <bot@example.invalid>',
      },
    })
    const configDir = writeSeedDatabase(db, plan)
    expect(existsSync(`${db}-wal`)).toBe(false)
    expect(configDir).toBe(join(dir, 'config'))
    expect(existsSync(join(configDir, 'policy.yaml'))).toBe(true)
    expect(existsSync(join(configDir, 'sources', 'github.yaml'))).toBe(true)
    // Only the section the commit author goes into.
    expect(readdirSync(join(configDir, 'prompts'))).toEqual(['delivery.md'])

    const config = new ConfigStore(configDir)
    const store = new Store(db, () => {}, config)
    try {
      expect(store.settings().paused).toBe(false)
      expect(store.settings().policy.rules.some(rule => rule.id === 'pr-review')).toBe(true)
      expect(store.settings().sources.github?.config.observePulls).toBe(true)
      const prompts = new Prompts(store, () => 100000, () => undefined, { feishu: () => false, slack: () => false })
      expect(prompts.current().config.delivery).toContain('Commit as author: Bot <bot@example.invalid>.')
    } finally {
      store.close()
    }
  })

  it('preserves explicit DSH_SUPERAGENT_GITHUB_OBSERVE_PULLS=false after writeSeedDatabase', () => {
    const dir = tempDir()
    const db = join(dir, 'orchestrator.sqlite')
    const plan = resolveSeedPlan({
      env: {
        DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets',
        DSH_SUPERAGENT_GITHUB_ALLOWED: 'alice',
        DSH_SUPERAGENT_GITHUB_OBSERVE_PULLS: 'false',
      },
    })
    const configDir = writeSeedDatabase(db, plan)

    const store = new Store(db, () => {}, new ConfigStore(configDir))
    try {
      expect(store.settings().policy.rules.some(rule => rule.id === 'pr-review')).toBe(true)
      expect(store.settings().sources.github?.config.observePulls).toBe(false)
    } finally {
      store.close()
    }
  })

  it('preserves explicit custom policy.rules from a seed file without adding omitted fork rules', () => {
    const dir = tempDir()
    const db = join(dir, 'orchestrator.sqlite')
    const plan = resolveSeedPlan({
      seedJson: {
        policy: {
          rules: [{ id: 'custom-only', name: 'Custom', enabled: true, instruction: 'Only custom rule.' }],
        },
      },
    })
    const configDir = writeSeedDatabase(db, plan)

    const store = new Store(db, () => {}, new ConfigStore(configDir))
    try {
      expect(store.settings().policy.rules.map(r => r.id)).toEqual(['custom-only'])
      expect(store.settings().sources.github?.config.observePulls).toBe(false)
    } finally {
      store.close()
    }
  })

  it('scaffolds a valid config folder via initConfigDir and refuses overwriting unless forced', () => {
    const dir = tempDir()
    const configDir = join(dir, 'config')
    initConfigDir(configDir)
    const loaded = new ConfigStore(configDir)
    expect(loaded.settings(false).policy.rules.some(rule => rule.id === 'pr-review')).toBe(true)
    expect(loaded.settings(false).sources.github?.config.observePulls).toBe(true)
    expect(loaded.prompts()).toEqual(defaultPrompts())
    expect(() => initConfigDir(configDir)).toThrow(/already contains config files/)
    expect(() => initConfigDir(configDir, { force: true })).not.toThrow()
  })

  it('exports legacy SQLite settings and prompts via exportFromDatabase without deleting legacy KV rows', () => {
    const dir = tempDir()
    const db = join(dir, 'orchestrator.sqlite')
    const configDir = join(dir, 'exported')
    const legacySettings = SettingsSchema.parse({
      paused: true,
      eval: { mode: 'auto', timeoutSeconds: 90 },
      policy: { sources: { github: { allowed: [{ id: 'alice:123' }] } } },
      sources: { github: { enabled: true, config: { repository: 'acme/legacy', cli: '/usr/local/bin/gh', observePulls: true } } },
    })
    const legacyPrompts = { ...defaultPrompts(), scope: 'Legacy scope.', skills: { deploy: 'Deploy carefully.' } }
    const seedStore = new Store(db)
    try {
      seedStore.set(KV.settings.revision, 1)
      seedStore.set(KV.settings.version(1), { revision: 1, savedAt: '2026-09-01T00:00:00Z', source: 'panel', policyVersion: 'v', policyChanged: true, notified: [], settings: legacySettings })
      seedStore.set(KV.prompts.revision, 1)
      seedStore.set(KV.prompts.version(1), { revision: 1, previousRevision: 0, savedAt: '2026-09-01T00:00:00Z', source: 'panel', config: legacyPrompts })
    } finally {
      seedStore.close()
    }
    const result = exportFromDatabase(db, configDir)
    expect(result).toEqual({ configDir, paused: true, hasLegacySettings: true, hasLegacyPrompts: true, removed: [] })
    const config = new ConfigStore(configDir)
    const reopened = new Store(db, () => {}, config)
    try {
      expect(reopened.paused()).toBe(true)
      expect(reopened.settings()).toMatchObject(legacySettings)
      expect(config.prompts()).toEqual(legacyPrompts)
      // Legacy KV rows remain intact for rollback safety.
      expect(reopened.readLegacySettings()).toEqual(legacySettings)
      expect(reopened.readLegacyPrompts()).toEqual(legacyPrompts)
    } finally {
      reopened.close()
    }
  })

  // Each step starts a Node process, which takes seconds on a busy machine.
  it('supports --resolve, --write, --init and --export via CLI', { timeout: 30_000 }, () => {
    const dir = tempDir()
    const seedPath = join(dir, 'seed.json')
    const dbPath = join(dir, 'orchestrator.sqlite')
    const ws = join(dir, 'ws')
    mkdirSync(ws)
    writeFileSync(seedPath, JSON.stringify({
      sources: { github: { config: { repository: 'acme/cli-test' } } },
      policy: { sources: { github: { allowed: ['alice'] } } },
    }))
    const script = fileURLToPath(new URL('../src/seed.ts', import.meta.url))
    const resolved = JSON.parse(execFileSync(
      process.execPath,
      ['--experimental-transform-types', '--no-warnings', script, '--resolve', '--seed-json', seedPath, '--workspace-root', ws],
      { encoding: 'utf8', env: { PATH: process.env.PATH } },
    )) as { repository: string; repoDir: string; autoClone: boolean; hasConfig: boolean }
    expect(resolved).toEqual({
      repository: 'acme/cli-test',
      repoDir: join(ws, 'cli-test'),
      autoClone: true,
      hasConfig: true,
    })
    execFileSync(
      process.execPath,
      ['--experimental-transform-types', '--no-warnings', script, '--write', dbPath, '--seed-json', seedPath, '--workspace-root', ws],
      { env: { PATH: process.env.PATH } },
    )
    expect(existsSync(dbPath)).toBe(true)
    expect(existsSync(`${dbPath}-wal`)).toBe(false)
    expect(existsSync(join(dir, 'config', 'sources', 'github.yaml'))).toBe(true)

    const initDir = join(dir, 'init-cfg')
    execFileSync(
      process.execPath,
      ['--experimental-transform-types', '--no-warnings', script, '--init', initDir],
      { env: { PATH: process.env.PATH } },
    )
    expect(existsSync(join(initDir, 'policy.yaml'))).toBe(true)
    // The team sections follow the built-in text until the team writes its own.
    expect(existsSync(join(initDir, 'prompts'))).toBe(false)

    // Verify writeConfigDir round-trip works cleanly via CLI --export as well.
    const exportDir = join(dir, 'exported-cli')
    const legacyDb = join(dir, 'legacy.sqlite')
    const s = new Store(legacyDb)
    s.set(KV.settings.revision, 1)
    s.set(KV.settings.version(1), { revision: 1, savedAt: '2026-09-01T00:00:00Z', source: 'panel', policyVersion: 'v', policyChanged: false, notified: [], settings: SettingsSchema.parse({ paused: true }) })
    s.close()
    const exported = JSON.parse(execFileSync(
      process.execPath,
      ['--experimental-transform-types', '--no-warnings', script, '--export', legacyDb, '--config-dir', exportDir],
      { encoding: 'utf8', env: { PATH: process.env.PATH } },
    )) as { configDir: string; paused: boolean }
    expect(exported).toMatchObject({ configDir: exportDir, paused: true })
    expect(existsSync(join(exportDir, 'eval.yaml'))).toBe(true)
  })
})

describe('seeding beside existing files', () => {
  it('refuses a folder that holds only a skill, an override or another source, and keeps those files when forced', () => {
    for (const path of ['prompts/skills/release.md', 'prompts/overrides/runtime/work.md', 'sources/slack.yaml']) {
      const configDir = join(tempDir(), 'config'), file = join(configDir, path)
      mkdirSync(join(file, '..'), { recursive: true })
      const text = path.endsWith('.md') ? 'Written by hand.\n' : 'enabled: false\n'
      writeFileSync(file, text)
      expect(() => initConfigDir(configDir)).toThrow(/already contains config files/)
      initConfigDir(configDir, { force: true })
      expect(readFileSync(file, 'utf8')).toBe(text)
      expect(() => new ConfigStore(configDir)).not.toThrow()
    }
  })
  it('validates prompt overrides of a seed file before it writes anything', () => {
    for (const [part, text, message] of [['runtime/policy', 'No placeholders.', /must keep/], ['runtime/wrok', 'Typo.', /Unknown built-in prompt part/],
      ['../../escaped', 'Out.', /Unknown built-in prompt part/], ['runtime/work', ' ', /cannot be empty/]] as const) {
      const dir = tempDir()
      const plan = resolveSeedPlan({ seedJson: { prompts: { overrides: { [part]: { text } } } } })
      expect(() => writeSeedDatabase(join(dir, 'db.sqlite'), plan)).toThrow(message)
      expect([existsSync(join(dir, 'config')), existsSync(join(dir, 'db.sqlite'))]).toEqual([false, false])
    }
    const dir = tempDir()
    const configDir = writeSeedDatabase(join(dir, 'db.sqlite'), resolveSeedPlan({ seedJson: { prompts: { overrides: { 'runtime/work': { text: 'Ours.' } } } } }))
    expect(new ConfigStore(configDir).prompts().overrides).toEqual({ 'runtime/work': { text: 'Ours.', base: builtInBase(builtInParts()['runtime/work'].text) } })
  })
  it('exports nothing when dsh-superagent would refuse to load the result, and says why', () => {
    const dir = tempDir(), db = join(dir, 'orchestrator.sqlite')
    const store = new Store(db)
    store.set(KV.settings.revision, 1)
    store.set(KV.settings.version(1), { revision: 1, savedAt: '', source: 'panel', policyVersion: 'v', policyChanged: false, notified: [],
      settings: SettingsSchema.parse({ sources: { github: { enabled: true, config: {} }, feishu: { enabled: true, config: { readPageSize: 1_000_000 } } } }) })
    store.close()
    expect(() => exportFromDatabase(db, join(dir, 'config'))).toThrow(/feishu\.yaml.*readPageSize/)
    expect(existsSync(join(dir, 'config'))).toBe(false)
  })
})

describe('a config folder supplied before the first start', () => {
  const run = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, ['--experimental-transform-types', '--no-warnings',
    fileURLToPath(new URL('../src/seed.ts', import.meta.url)), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } })
  const pausedIn = (db: string) => { const store = new Store(db); try { return store.paused() } finally { store.close() } }

  it('is checked and left alone, and starts unpaused unless a pause is asked for', () => {
    const dir = tempDir(), configDir = initConfigDir(join(dir, 'git'))
    const files = () => readdirSync(configDir, { recursive: true, withFileTypes: true }).filter(file => file.isFile())
      .map(file => [join(file.parentPath, file.name), readFileSync(join(file.parentPath, file.name), 'utf8')])
    const before = files()
    for (const [env, paused] of [[{}, false], [{ DSH_SUPERAGENT_PAUSED: 'true' }, true], [{ DSH_SUPERAGENT_PAUSED: 'false' }, false]] as const) {
      const db = join(dir, `${JSON.stringify(env).length}-${paused}.sqlite`)
      seedBesideConfigDir(db, resolveSeedPlan({ env }), configDir)
      expect(pausedIn(db)).toBe(paused)
    }
    const db = join(dir, 'file.sqlite')
    seedBesideConfigDir(db, resolveSeedPlan({ seedJson: { paused: true } }), configDir)
    expect(pausedIn(db)).toBe(true)
    expect(files()).toEqual(before)
  })
  it('creates no database when dsh-superagent would refuse the folder', () => {
    const dir = tempDir(), configDir = initConfigDir(join(dir, 'git')), db = join(dir, 'db.sqlite')
    writeFileSync(join(configDir, 'eval.yaml'), 'mode: sometimes\n')
    expect(() => seedBesideConfigDir(db, resolveSeedPlan({}), configDir)).toThrow(/eval\.yaml.*mode/)
    rmSync(join(configDir, 'eval.yaml'))
    expect(() => seedBesideConfigDir(db, resolveSeedPlan({}), configDir)).toThrow(/missing required file\(s\): eval\.yaml/)
    expect(existsSync(db)).toBe(false)
  })
  it('--check reports what is only logged at startup', () => {
    const configDir = initConfigDir(join(tempDir(), 'git')), overrides = join(configDir, 'prompts', 'overrides', 'runtime')
    expect(checkConfigDir(configDir)).toEqual([])
    mkdirSync(overrides, { recursive: true })
    writeFileSync(join(overrides, 'wrok.md'), 'Typo.\n')
    writeFileSync(join(overrides, 'policy.md'), 'No placeholders.\n')
    expect(checkConfigDir(configDir)).toEqual([expect.stringMatching(/wrok\.md names no built-in/), expect.stringMatching(/policy\.md lacks /)])
  })
  it('works through the CLI on a read-only folder, and names the variables without effect', { timeout: 60_000 }, () => {
    const dir = tempDir(), configDir = initConfigDir(join(dir, 'git')), db = join(dir, 'state.sqlite')
    const folders = [configDir, join(configDir, 'sources')]
    for (const path of folders) chmodSync(path, 0o500)
    try {
      expect(run(['--check', configDir])).toMatchObject({ status: 0, stdout: JSON.stringify({ configDir, warnings: [] }) + '\n' })
      const env = { DSH_SUPERAGENT_CONFIG_DIR: configDir, DSH_SUPERAGENT_EVAL_MODE: 'auto', DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets' }
      expect(run(['--write', db], env)).toMatchObject({ status: 1, stderr: expect.stringContaining('already contains config files') as string })
      const seeded = run(['--write', db, '--keep-config'], env)
      expect(seeded.status).toBe(0)
      expect(seeded.stderr).toContain('no effect: DSH_SUPERAGENT_EVAL_MODE\n')
      expect(pausedIn(db)).toBe(false)
    } finally { for (const path of folders) chmodSync(path, 0o700) }
    // Without a folder, --keep-config seeds one as --write does.
    const fresh = join(dir, 'fresh', 'db.sqlite')
    expect(run(['--write', fresh, '--keep-config', '--workspace-root', dir]).status).toBe(0)
    expect(pausedIn(fresh)).toBe(true)
    expect(existsSync(join(dir, 'fresh', 'config', 'policy.yaml'))).toBe(true)
    expect(run(['--write', fresh, '--keep-config', '--force']).status).toBe(1)
    writeFileSync(join(configDir, 'policy.yaml'), '')
    expect(run(['--check', configDir])).toMatchObject({ status: 1, stderr: expect.stringContaining('policy.yaml') as string })
  })
})

it('exports an override that lacks a placeholder its template requires by now', () => {
  const dir = tempDir(), db = join(dir, 'orchestrator.sqlite'), configDir = join(dir, 'config')
  const store = new Store(db)
  store.set(KV.prompts.version(1), { revision: 1, previousRevision: null, savedAt: '', source: 'panel',
    config: { ...defaultPrompts(), overrides: { 'runtime/policy': { text: 'Rules: {rules}', base: 'b' } } } })
  store.set(KV.prompts.revision, 1)
  store.close()
  exportFromDatabase(db, configDir)
  expect(loadConfigDir(configDir).prompts.overrides).toEqual({ 'runtime/policy': { text: 'Rules: {rules}', base: 'b' } })
})

it('replaces the config files of an earlier export when forced, and names those it removed', () => {
  const dir = tempDir(), db = join(dir, 'orchestrator.sqlite'), configDir = join(dir, 'config')
  const save = (revision: number, sources: Record<string, unknown>, prompts: Partial<ReturnType<typeof defaultPrompts>>) => {
    const store = new Store(db)
    store.set(KV.settings.version(revision), { revision, savedAt: '', source: 'panel', policyVersion: '', policyChanged: false, notified: [],
      settings: SettingsSchema.parse({ sources: { github: { enabled: true, config: {} }, ...sources } }) })
    store.set(KV.settings.revision, revision)
    store.set(KV.prompts.version(revision), { revision, previousRevision: null, savedAt: '', source: 'panel', config: { ...defaultPrompts(), ...prompts } })
    store.set(KV.prompts.revision, revision)
    store.close()
  }
  save(1, { slack: { enabled: true, config: {} } }, { skills: { deploy: 'Deploy.', release: 'Release.' }, overrides: { 'runtime/work': { text: 'Old.', base: 'b' } } })
  expect(exportFromDatabase(db, configDir).removed).toEqual([])
  writeFileSync(join(configDir, 'README.md'), 'Ours.\n')
  save(2, {}, { skills: { release: 'Release.' } })
  expect(exportFromDatabase(db, configDir, { force: true }).removed).toEqual(['prompts/overrides/runtime/work.md', 'prompts/skills/deploy.md', 'sources/slack.yaml'])
  const { settings, prompts } = loadConfigDir(configDir)
  expect([Object.keys(settings.sources), prompts]).toEqual([['github'], { ...defaultPrompts(), skills: { release: 'Release.' } }])
  expect([existsSync(join(configDir, 'README.md')), existsSync(join(configDir, 'prompts', 'overrides'))]).toEqual([true, false])
})

it('leaves no config folder behind when the database cannot record the seeded pause', () => {
  const dir = tempDir(), configDir = join(dir, 'config'), plan = resolveSeedPlan({ seedJson: { paused: true } })
  // A folder in the database's place cannot be opened, whoever runs the test.
  mkdirSync(join(dir, 'orchestrator.sqlite'))
  expect(() => writeSeedDatabase(join(dir, 'orchestrator.sqlite'), plan, configDir)).toThrow()
  expect(existsSync(configDir)).toBe(false)
  rmSync(join(dir, 'orchestrator.sqlite'), { recursive: true })
  writeSeedDatabase(join(dir, 'orchestrator.sqlite'), plan, configDir)
  const store = new Store(join(dir, 'orchestrator.sqlite'))
  try { expect(store.paused()).toBe(true) } finally { store.close() }
})
