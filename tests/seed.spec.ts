import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Prompts } from '../src/app/prompts.ts'
import { Store } from '../src/app/store.ts'
import { seedForkRules } from '../src/fork-rules.ts'
import { DEFAULT_BRANCH_PREFIX, DEFAULT_GITHUB_CLI, DEFAULT_TICKET_ROOT_NAME, defaultPrepareCommand, parseRoleModel, resolveSeedPlan, writeSeedDatabase } from '../src/seed.ts'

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
        executor: { maxWorkers: 4, blockedCommands: ['curl'] },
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

describe('writeSeedDatabase and CLI', () => {
  it('writes settings, fork rules, and prompt revision 1 cleanly with no lingering WAL file', () => {
    const dir = tempDir()
    const db = join(dir, 'orchestrator.sqlite')
    const plan = resolveSeedPlan({
      env: {
        DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets',
        DSH_SUPERAGENT_GITHUB_ALLOWED: 'alice',
        DSH_SUPERAGENT_COMMIT_AUTHOR: 'Bot <bot@example.invalid>',
      },
    })
    writeSeedDatabase(db, plan)
    expect(existsSync(`${db}-wal`)).toBe(false)

    const store = new Store(db)
    try {
      expect(store.settings().paused).toBe(false)
      expect(store.settings().policy.rules.some(rule => rule.id === 'pr-review')).toBe(true)
      expect(store.settings().sources.github?.config.observePulls).toBe(true)
      expect(seedForkRules(store)).toEqual([])
      const prompts = new Prompts(store, () => 100000, () => undefined, () => false)
      expect(prompts.current().revision).toBe(1)
      expect(prompts.current().config.delivery).toContain('Commit as author: Bot <bot@example.invalid>.')
      expect(prompts.version(0).config.delivery).not.toContain('Commit as author:')
    } finally {
      store.close()
    }
  })

  it('preserves explicit DSH_SUPERAGENT_GITHUB_OBSERVE_PULLS=false after writeSeedDatabase and seedForkRules', () => {
    const dir = tempDir()
    const db = join(dir, 'orchestrator.sqlite')
    const plan = resolveSeedPlan({
      env: {
        DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets',
        DSH_SUPERAGENT_GITHUB_ALLOWED: 'alice',
        DSH_SUPERAGENT_GITHUB_OBSERVE_PULLS: 'false',
      },
    })
    writeSeedDatabase(db, plan)

    const store = new Store(db)
    try {
      expect(store.settings().policy.rules.some(rule => rule.id === 'pr-review')).toBe(true)
      expect(store.settings().sources.github?.config.observePulls).toBe(false)
      expect(seedForkRules(store)).toEqual([])
      expect(store.settings().sources.github?.config.observePulls).toBe(false)
    } finally {
      store.close()
    }
  })

  it('preserves explicit custom policy.rules from a seed file without seedForkRules re-adding omitted rules', () => {
    const dir = tempDir()
    const db = join(dir, 'orchestrator.sqlite')
    const plan = resolveSeedPlan({
      seedJson: {
        policy: {
          rules: [{ id: 'custom-only', name: 'Custom', enabled: true, instruction: 'Only custom rule.' }],
        },
      },
    })
    writeSeedDatabase(db, plan)

    const store = new Store(db)
    try {
      expect(store.settings().policy.rules.map(r => r.id)).toEqual(['custom-only'])
      expect(store.settings().sources.github?.config.observePulls).toBe(false)
      expect(seedForkRules(store)).toEqual([])
      expect(store.settings().policy.rules.map(r => r.id)).toEqual(['custom-only'])
    } finally {
      store.close()
    }
  })

  it('supports --resolve and --write via CLI', () => {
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
  })
})
