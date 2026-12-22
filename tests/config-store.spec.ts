import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigStore, hasConfigFiles, loadConfigDir, writeConfigDir } from '../src/app/config-store.ts'
import { builtInBase, builtInParts, defaultPrompts } from '../src/app/prompts.ts'
import { UserError } from '../src/core/index.ts'
import { SettingsSchema } from '../src/policy.ts'
import { githubKind } from '../src/sources/github.ts'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'config-store-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try { chmodSync(dir, 0o755) } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true })
  }
})

function baseSettings(overrides: Record<string, unknown> = {}) {
  const { paused: _paused, ...settings } = SettingsSchema.parse({
    sources: { github: { enabled: true, config: githubKind.schema.parse({ repository: 'acme/widgets', cli: '/usr/local/bin/gh' }) } },
    ...overrides,
  })
  return settings
}

describe('ConfigStore and loadConfigDir', () => {
  it('loads valid YAML settings and Markdown prompts, ignoring unrelated git/repo files', () => {
    const dir = tempDir()
    writeConfigDir(dir, baseSettings({
      eval: { mode: 'auto', timeoutSeconds: 90, model: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' } },
      executor: { maxWorkers: 2, directory: '/workspace/.tickets', prepare: 'echo hi\necho bye', blockedCommands: ['curl'] },
      policy: { sources: { github: { allowed: [{ id: 'alice:123' }], bots: [{ id: 'dependabot[bot]' }], admission: { pulls: { listedUnaddressed: 'inferred' } } } } },
    }), {
      ...defaultPrompts(),
      skills: { release: 'Cut releases carefully.' },
      overrides: { 'runtime/work': { text: '## work\nCustom work instructions.', base: builtInBase(builtInParts()['runtime/work'].text) } },
    })
    // Unrelated repo files in a git-versioned config folder are ignored.
    mkdirSync(join(dir, '.git'), { recursive: true })
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(dir, 'README.md'), '# Config repo\n')
    writeFileSync(join(dir, '.gitignore'), '*.tmp\n')

    const store = new ConfigStore(dir)
    expect(store.info()).toEqual({ dir, readOnly: false, readOnlyReason: null })
    expect(store.settings(false)).toMatchObject({
      paused: false,
      eval: { mode: 'auto', timeoutSeconds: 90, model: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' } },
      executor: { maxWorkers: 2, directory: '/workspace/.tickets', prepare: 'echo hi\necho bye', blockedCommands: ['curl'] },
      policy: { sources: { github: { allowed: [{ id: 'alice:123' }], bots: [{ id: 'dependabot[bot]' }], admission: { pulls: { listedUnaddressed: 'inferred' } } } } },
    })
    expect(store.prompts()).toMatchObject({
      communication: defaultPrompts().communication,
      skills: { release: 'Cut releases carefully.' },
      overrides: { 'runtime/work': { text: '## work\nCustom work instructions.', base: builtInBase(builtInParts()['runtime/work'].text) } },
    })
    // Verify override frontmatter was persisted cleanly on disk.
    const overrideText = readFileSync(join(dir, 'prompts', 'overrides', 'runtime', 'work.md'), 'utf8')
    expect(overrideText).toMatch(/^---\nbase: .+\n---\n## work\nCustom work instructions\.\n$/)
  })

  it('accepts shorthand strings in policy.yaml and .yml extensions, while omitting null/empty optional fields on write', () => {
    const dir = tempDir()
    writeConfigDir(dir, baseSettings(), defaultPrompts())
    // Replace policy.yaml with policy.yml using shorthand string lists.
    rmSync(join(dir, 'policy.yaml'))
    writeFileSync(join(dir, 'policy.yml'), [
      'rules:',
      '  - id: copy',
      '    name: Copy',
      '    enabled: true',
      '    instruction: Fix typos.',
      'sources:',
      '  github:',
      '    allowed:',
      '      - alice:42',
      '    bots:',
      '      - dependabot[bot]',
      '',
    ].join('\n'))

    const loaded = loadConfigDir(dir)
    expect(loaded.settings.policy.sources.github).toEqual({
      allowed: [{ id: 'alice:42' }],
      bots: [{ id: 'dependabot[bot]' }],
      admission: {},
    })

    // Writing default eval/executor/policy omits null models and empty admission/bots/blockedCommands.
    const evalText = readFileSync(join(dir, 'eval.yaml'), 'utf8')
    const execText = readFileSync(join(dir, 'executor.yaml'), 'utf8')
    expect(evalText).not.toContain('model:')
    expect(execText).not.toContain('model:')
    expect(execText).not.toContain('blockedCommands:')
  })

  it('fails closed on missing configDir, missing required files, duplicate .yaml/.yml, or invalid YAML/Zod content', () => {
    const missing = join(tempDir(), 'does-not-exist')
    expect(() => loadConfigDir(missing)).toThrow(/Configuration directory does not exist/)

    const empty = tempDir()
    expect(hasConfigFiles(empty)).toBe(false)
    expect(() => loadConfigDir(empty)).toThrow(/missing required file\(s\):.*eval\.yaml.*sources\/github\.yaml.*prompts\/communication\.md/)

    const valid = tempDir()
    writeConfigDir(valid, baseSettings(), defaultPrompts())
    expect(hasConfigFiles(valid)).toBe(true)

    // Duplicate .yaml and .yml fails closed.
    writeFileSync(join(valid, 'eval.yml'), 'mode: off\n')
    expect(() => loadConfigDir(valid)).toThrow(/Duplicate configuration files/)
    rmSync(join(valid, 'eval.yml'))

    // Invalid YAML or unknown strict key fails closed.
    writeFileSync(join(valid, 'eval.yaml'), 'mode: invalid-mode\n')
    expect(() => loadConfigDir(valid)).toThrow(/Invalid eval\.yaml/)
    writeFileSync(join(valid, 'eval.yaml'), 'mode: observe\nunknownKey: 1\n')
    expect(() => loadConfigDir(valid)).toThrow(/Invalid eval\.yaml/)
    writeFileSync(join(valid, 'eval.yaml'), 'mode: observe\n')

    // Override dropping required template placeholder fails closed.
    mkdirSync(join(valid, 'prompts', 'overrides', 'runtime'), { recursive: true })
    writeFileSync(join(valid, 'prompts', 'overrides', 'runtime', 'policy.md'), 'No placeholders here.\n')
    expect(() => loadConfigDir(valid)).toThrow(/must keep \{version\}, \{mode\}, \{rules\}/)
  })

  it('writes individual settings blocks and prompt changes atomically and removes deleted skills and overrides', () => {
    const dir = tempDir()
    writeConfigDir(dir, baseSettings(), defaultPrompts())
    const store = new ConfigStore(dir)

    const rev = store.saveBlock('executor', { ...store.settings(false), executor: { ...store.settings(false).executor, maxWorkers: 7 } })
    expect(rev).toBe(1)
    expect(store.blockRevision('executor')).toBe(1)
    expect(loadConfigDir(dir).settings.executor.maxWorkers).toBe(7)

    // Save prompts with a skill and an override, then delete both and verify files + empty dirs are cleaned up.
    const pRev1 = store.savePrompts({
      ...defaultPrompts(),
      skills: { deploy: 'Deploy cleanly.' },
      overrides: { 'runtime/handoff/worker': { text: 'Hand off clearly.', base: 'b1' } },
    })
    expect(pRev1).toBe(1)
    expect(existsSync(join(dir, 'prompts', 'skills', 'deploy.md'))).toBe(true)
    expect(existsSync(join(dir, 'prompts', 'overrides', 'runtime', 'handoff', 'worker.md'))).toBe(true)

    const pRev2 = store.savePrompts(defaultPrompts())
    expect(pRev2).toBe(2)
    expect(existsSync(join(dir, 'prompts', 'skills', 'deploy.md'))).toBe(false)
    expect(existsSync(join(dir, 'prompts', 'skills'))).toBe(false)
    expect(existsSync(join(dir, 'prompts', 'overrides'))).toBe(false)
  })

  it('enforces read-only mode when configured or when configDir is not writable', () => {
    const dir = tempDir()
    writeConfigDir(dir, baseSettings(), defaultPrompts())

    const configuredRo = new ConfigStore(dir, { readOnly: true })
    expect(configuredRo.info()).toEqual({ dir, readOnly: true, readOnlyReason: 'configured' })
    expect(() => configuredRo.saveBlock('eval', configuredRo.settings(false))).toThrow(new UserError('configReadOnly'))
    expect(() => configuredRo.savePrompts(defaultPrompts())).toThrow(new UserError('configReadOnly'))

    // Skip filesystem permission test when running as root (UID 0 bypasses POSIX directory mode bits).
    if (process.getuid?.() !== 0) {
      chmodSync(dir, 0o555)
      try {
        const unwritableRo = new ConfigStore(dir)
        expect(unwritableRo.info()).toEqual({ dir, readOnly: true, readOnlyReason: 'unwritable' })
        expect(() => unwritableRo.saveBlock('eval', unwritableRo.settings(false))).toThrow(new UserError('configReadOnly'))
      } finally {
        chmodSync(dir, 0o755)
      }
    }
  })
})
