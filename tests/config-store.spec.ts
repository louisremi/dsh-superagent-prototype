import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConfigStore, hasConfigFiles, loadConfigDir, writeConfigDir } from '../src/app/config-store.ts'
import { builtInBase, builtInParts, defaultPrompts } from '../src/app/prompts.ts'
import { teamDefaults } from '../src/app/context.ts'
import { Store } from '../src/app/store.ts'
import { UserError } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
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

  it('keeps the self-review turned off across a write, and defaults to three rounds for a file from before the setting', () => {
    const dir = tempDir()
    writeConfigDir(dir, baseSettings({ executor: { selfReviewRounds: 0 } }), defaultPrompts())
    const path = join(dir, 'executor.yaml')
    expect(readFileSync(path, 'utf8')).toContain('selfReviewRounds: 0')
    expect(loadConfigDir(dir).settings.executor.selfReviewRounds).toBe(0)
    writeFileSync(path, 'maxWorkers: 2\n')
    expect(loadConfigDir(dir).settings.executor.selfReviewRounds).toBe(3)
    writeFileSync(path, 'selfReviewRounds: 5\n')
    expect(loadConfigDir(dir).settings.executor.selfReviewRounds).toBe(5)
    writeFileSync(path, 'selfReviewRounds: 6\n')
    expect(() => loadConfigDir(dir)).toThrow(/selfReviewRounds/)
  })

  it('fails closed on missing configDir, missing required files, duplicate .yaml/.yml, or invalid YAML/Zod content', () => {
    const missing = join(tempDir(), 'does-not-exist')
    expect(() => loadConfigDir(missing)).toThrow(/Configuration directory does not exist/)

    const empty = tempDir()
    expect(hasConfigFiles(empty)).toBe(false)
    expect(() => loadConfigDir(empty)).toThrow(/missing required file\(s\):.*eval\.yaml.*sources\/github\.yaml\. Run/)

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

    // An override without a placeholder of its template loads, since a later version may add one, and is named.
    mkdirSync(join(valid, 'prompts', 'overrides', 'runtime'), { recursive: true })
    writeFileSync(join(valid, 'prompts', 'overrides', 'runtime', 'policy.md'), 'No placeholders here.\n')
    expect(loadConfigDir(valid).prompts.overrides).toEqual({ 'runtime/policy': { text: 'No placeholders here.' } })
    expect(new ConfigStore(valid).incompleteOverrides()).toEqual([{ part: 'runtime/policy', missing: ['{version}', '{mode}', '{rules}'] }])
  })

  it('writes a file only for a team section that differs from the built-in text, and deletes it once it does not', () => {
    const dir = tempDir(), files = () => existsSync(join(dir, 'prompts')) ? readdirSync(join(dir, 'prompts')) : []
    writeConfigDir(dir, baseSettings(), defaultPrompts())
    expect(files()).toEqual([])
    expect(loadConfigDir(dir).prompts).toEqual(defaultPrompts())
    const store = new ConfigStore(dir)
    // An empty section is the team's own too: the prompt leaves it out.
    store.savePrompts({ ...defaultPrompts(), communication: 'Ours.', scope: '' })
    expect(files()).toEqual(['communication.md', 'scope.md'])
    expect(loadConfigDir(dir).prompts).toEqual({ ...defaultPrompts(), communication: 'Ours.', scope: '' })
    store.savePrompts({ ...defaultPrompts(), scope: '' })
    expect(files()).toEqual(['scope.md'])
    // Writing the defaults over the folder, as --init --force does, leaves no section of before.
    expect(writeConfigDir(dir, baseSettings(), defaultPrompts())).toEqual(['prompts/scope.md'])
    expect(loadConfigDir(dir).prompts).toEqual(defaultPrompts())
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

/** Every file under `dir` with its content, to compare a folder before and after a write. */
function contents(dir: string): Record<string, string> {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => [join(entry.parentPath, entry.name).slice(dir.length + 1), readFileSync(join(entry.parentPath, entry.name), 'utf8')]).sort())
}
const executorWith = (store: ConfigStore, maxWorkers: number) => ({ ...store.settings(false), executor: { ...store.settings(false).executor, maxWorkers } })

describe('revisions across restarts', () => {
  /** Open the config folder with its database, as dsh-superagent does at each start. */
  function open(dir: string, body: (store: Store, config: ConfigStore) => void): void {
    const config = new ConfigStore(join(dir, 'config'))
    const store = new Store(join(dir, 'db'), () => {}, config)
    try { body(store, config) } finally { store.close() }
  }
  it('keeps each revision over a restart, so a page that waits for the revision it saved sees it', () => {
    const dir = tempDir()
    writeConfigDir(join(dir, 'config'), baseSettings(), defaultPrompts())
    open(dir, (store, config) => {
      expect([store.blockRevision('executor'), config.promptRevision()]).toEqual([0, 0])
      expect(store.saveBlock('executor', executorWith(config, 7))).toBe(1)
      expect(config.savePrompts({ ...defaultPrompts(), scope: 'Ours.\n' })).toBe(1)
    })
    for (let start = 0; start < 2; start++) {
      open(dir, (store, config) => {
        expect([store.blockRevision('executor'), store.blockRevision('policy'), config.promptRevision()]).toEqual([1, 0, 1])
      })
    }
  })
  it('advances the revision of exactly what was edited on disk while stopped, whatever the formatting', () => {
    const dir = tempDir(), config = join(dir, 'config')
    writeConfigDir(config, baseSettings({ policy: { sources: { github: { allowed: [{ id: 'alice' }, { id: 'mallory' }] } } } }), defaultPrompts())
    open(dir, () => {})
    // A comment changes nothing dsh-superagent reads.
    writeFileSync(join(config, 'eval.yaml'), `# ours\n${readFileSync(join(config, 'eval.yaml'), 'utf8')}`)
    writeFileSync(join(config, 'policy.yaml'), readFileSync(join(config, 'policy.yaml'), 'utf8').replace(/ +- id: mallory\n/, ''))
    mkdirSync(join(config, 'prompts'))
    writeFileSync(join(config, 'prompts', 'scope.md'), 'Edited on disk.\n')
    open(dir, (store, loaded) => {
      expect(store.settings().policy.sources.github!.allowed).toEqual([{ id: 'alice' }])
      expect([store.blockRevision('policy'), store.blockRevision('eval'), store.blockRevision('executor'), loaded.promptRevision()]).toEqual([1, 0, 0, 1])
    })
  })
  it('follows the built-in text of a team section without a file over an update, and keeps the text of one with a file', () => {
    const dir = tempDir(), config = join(dir, 'config'), defaults = { ...teamDefaults }
    writeConfigDir(config, baseSettings(), { ...defaultPrompts(), scope: 'Ours.' })
    expect(readdirSync(join(config, 'prompts'))).toEqual(['scope.md'])
    open(dir, (_store, loaded) => { expect(loaded.promptRevision()).toBe(0) })
    try {
      Object.assign(teamDefaults, { scope: 'New scope.', delivery: 'New delivery.' })
      open(dir, (_store, loaded) => {
        expect(loaded.prompts()).toMatchObject({ communication: defaults.communication, scope: 'Ours.', delivery: 'New delivery.' })
        // The text changed, so a page opened before the update cannot save the old default over it, and the main Session is told.
        expect([loaded.promptRevision(), loaded.promptsEdited()]).toEqual([1, true])
      })
      expect(readdirSync(join(config, 'prompts'))).toEqual(['scope.md'])
    } finally { Object.assign(teamDefaults, defaults) }
  })
  it('continues the revisions SQLite kept before the config folder, one further for what differs from it', () => {
    const dir = tempDir()
    writeConfigDir(join(dir, 'config'), baseSettings({ executor: { maxWorkers: 4 } }), { ...defaultPrompts(), scope: 'Ours.' })
    const legacy = new Store(join(dir, 'db'))
    legacy.set(KV.settings.revision, 9)
    legacy.set(KV.settings.version(9), { revision: 9, savedAt: '', source: 'panel', policyVersion: '', policyChanged: false, notified: [],
      settings: SettingsSchema.parse(baseSettings({ executor: { maxWorkers: 2 } })) })
    legacy.set(KV.settings.block('eval'), 3); legacy.set(KV.settings.block('executor'), 5)
    legacy.set(KV.prompts.revision, 5)
    legacy.set(KV.prompts.version(5), { revision: 5, previousRevision: 4, savedAt: '', source: 'panel', config: { ...defaultPrompts(), scope: 'Ours.' } })
    legacy.close()
    open(dir, (store, config) => {
      expect([store.blockRevision('eval'), store.blockRevision('executor'), config.promptRevision(), config.promptsEdited()]).toEqual([3, 6, 5, false])
      expect(config.savePrompts(defaultPrompts())).toBe(6)
    })
  })
  it('stays ahead of the revisions an earlier version saved after a rollback, and compares with its last settings', () => {
    const dir = tempDir(), base = SettingsSchema.parse(baseSettings())
    const legacy = (revision: number, maxWorkers: number) => {
      const store = new Store(join(dir, 'db'))
      store.set(KV.settings.version(revision), { revision, savedAt: '', source: 'panel', policyVersion: '', policyChanged: false, notified: [],
        settings: { ...base, executor: { ...base.executor, maxWorkers } } })
      store.set(KV.settings.revision, revision); store.set(KV.settings.block('executor'), revision)
      store.set(KV.prompts.version(revision), { revision, previousRevision: revision - 1, savedAt: '', source: 'panel', config: { ...defaultPrompts(), scope: `Version ${revision}.` } })
      store.set(KV.prompts.revision, revision)
      store.close()
    }
    const write = (maxWorkers: number, scope: string) =>
      writeConfigDir(join(dir, 'config'), baseSettings({ executor: { maxWorkers } }), { ...defaultPrompts(), scope })
    legacy(5, 5)
    write(5, 'Version 5.')
    const revisions = (store: Store, config: ConfigStore) => [store.blockRevision('executor'), config.promptRevision()]
    open(dir, (store, config) => { expect(revisions(store, config)).toEqual([5, 5]); store.markApplied() })
    legacy(7, 7)
    write(7, 'Version 7.')
    open(dir, (store, config) => {
      expect(revisions(store, config)).toEqual([7, 7])
      expect(config.promptsEdited()).toBe(false)
      // The earlier version told Tickets and the main Session of its own saves.
      expect(store.appliedSettings()!.executor.maxWorkers).toBe(7)
      store.markApplied()
    })
    legacy(9, 9)
    write(10, 'Edited.')
    open(dir, (store, config) => { expect(revisions(store, config)).toEqual([10, 10]) })
    open(dir, (store, config) => { expect(revisions(store, config)).toEqual([10, 10]) })
  })
})

describe('config files that are damaged or protected', () => {
  it('refuses an empty or fully commented-out settings file instead of loading defaults, and takes {} for them', () => {
    const dir = tempDir()
    writeConfigDir(dir, baseSettings({ eval: { mode: 'off' } }), defaultPrompts())
    for (const path of ['policy.yaml', 'eval.yaml', 'executor.yaml', 'sources/github.yaml']) {
      const file = join(dir, path), before = readFileSync(file, 'utf8')
      for (const text of ['', '# mode: off\n', '---\n']) {
        writeFileSync(file, text)
        expect(() => loadConfigDir(dir)).toThrow(new RegExp(`${path}.*is empty`))
      }
      writeFileSync(file, before)
    }
    writeFileSync(join(dir, 'eval.yaml'), '{}\n')
    expect(loadConfigDir(dir).settings.eval.mode).toBe('observe')
  })
  it.skipIf(process.getuid?.() === 0)('is read-only when a file is, linked or not, and never replaces one protected since', () => {
    const dir = tempDir(), file = join(dir, 'policy.yaml'), elsewhere = join(tempDir(), 'eval.yaml')
    writeConfigDir(dir, baseSettings(), defaultPrompts())
    renameSync(join(dir, 'eval.yaml'), elsewhere)
    symlinkSync(elsewhere, join(dir, 'eval.yaml'))
    const store = new ConfigStore(dir), before = contents(dir)
    for (const path of [file, elsewhere]) {
      chmodSync(path, 0o444)
      expect(new ConfigStore(dir).info()).toMatchObject({ readOnly: true, readOnlyReason: 'unwritable' })
      if (path === file) {
        const next = { ...store.settings(false), policy: { ...store.settings(false).policy, rules: [] } }
        expect(() => store.saveBlock('policy', next)).toThrow(expect.objectContaining({ code: 'configUnwritable' }))
        expect(contents(dir)).toEqual(before)
      }
      chmodSync(path, 0o644)
    }
    expect(store.saveBlock('executor', executorWith(store, 5))).toBe(1)
  })
  it('says why when a file cannot be replaced, as one mounted on its own into a container', () => {
    const dir = tempDir()
    writeConfigDir(dir, baseSettings(), defaultPrompts())
    const store = new ConfigStore(dir), before = contents(dir)
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' }) })
    syncBuiltinESMExports()
    try { expect(() => store.saveBlock('executor', executorWith(store, 5))).toThrow(expect.objectContaining({ code: 'configUnwritable' })) }
    finally { rename.mockRestore(); syncBuiltinESMExports() }
    expect(contents(dir)).toEqual(before)
  })
  it.skipIf(process.platform !== 'linux')('has a save on the disk before the database records it', () => {
    const dir = tempDir()
    writeConfigDir(dir, baseSettings(), defaultPrompts())
    const store = new ConfigStore(dir), steps: string[] = []
    const { fsyncSync, renameSync: move } = fs
    const sync = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => { steps.push(`sync ${readlinkSync(`/proc/self/fd/${fd}`)}`); fsyncSync(fd) })
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { steps.push(`rename ${String(from)} ${String(to)}`); move(from, to) })
    syncBuiltinESMExports()
    try { store.saveBlock('executor', executorWith(store, 5), record => { steps.push('record'); record() }) }
    finally { sync.mockRestore(); rename.mockRestore(); syncBuiltinESMExports() }
    const renamed = steps.findIndex(step => step.endsWith(` ${join(dir, 'executor.yaml')}`)), staged = steps[renamed]!.split(' ')[1]
    expect(steps.slice(0, renamed)).toContain(`sync ${staged}`)
    expect(steps.slice(renamed)).toEqual([steps[renamed], `sync ${dir}`, 'record'])
  })
})

describe('writes that keep what is on disk', () => {
  it('refuses to save over files edited since they were loaded, and still saves the others', () => {
    const dir = tempDir()
    writeConfigDir(dir, baseSettings(), defaultPrompts())
    const store = new ConfigStore(dir)
    writeFileSync(join(dir, 'policy.yaml'), 'rules: []\nsources:\n  github:\n    allowed:\n      - bob\n')
    mkdirSync(join(dir, 'prompts', 'skills'), { recursive: true })
    writeFileSync(join(dir, 'prompts', 'skills', 'release.md'), 'Release on Fridays.\n')
    const before = contents(dir)
    expect(() => store.saveBlock('policy', store.settings(false))).toThrow(/changed on disk/)
    expect(() => store.savePrompts({ ...defaultPrompts(), scope: 'Panel edit.' })).toThrow(/changed on disk/)
    expect(contents(dir)).toEqual(before)
    expect([store.blockRevision('policy'), store.promptRevision()]).toEqual([0, 0])
    // Each save compares only the files it writes, also with the ones it wrote itself.
    expect(store.saveBlock('executor', executorWith(store, 5))).toBe(1)
    expect(store.saveBlock('executor', executorWith(store, 6))).toBe(2)
  })
  it('restores every file when a prompt save fails partway', () => {
    const dir = tempDir()
    writeConfigDir(dir, baseSettings(), { ...defaultPrompts(), skills: { release: 'Release on Fridays.' } })
    const store = new ConfigStore(dir)
    const before = contents(dir)
    // Without a base this text reads back as frontmatter with an unknown key, which loading refuses.
    expect(() => store.savePrompts({ ...defaultPrompts(), communication: 'New.', overrides: { 'runtime/work': { text: '---\nfoo: 1\n---\nWork.' } } })).toThrow()
    expect(contents(dir)).toEqual(before)
    expect(existsSync(join(dir, 'prompts', 'overrides'))).toBe(false)
    expect(store.prompts()).toEqual({ ...defaultPrompts(), skills: { release: 'Release on Fridays.' } })
  })
  it.skipIf(process.getuid?.() === 0)('is read-only when any folder a save may write to is not writable, and writes nothing when one stops being so', () => {
    const dir = tempDir(), nested = join(dir, 'prompts', 'overrides', 'runtime')
    const prompts = { ...defaultPrompts(), overrides: { 'runtime/work': { text: 'Work.', base: 'b' } } }
    writeConfigDir(dir, baseSettings(), prompts)
    const store = new ConfigStore(dir)
    const before = contents(dir)
    chmodSync(nested, 0o555)
    try {
      expect(() => store.savePrompts({ ...prompts, communication: 'New.', overrides: { 'runtime/work': { text: 'Other.', base: 'b' } } })).toThrow()
      expect(contents(dir)).toEqual(before)
      expect(new ConfigStore(dir).info()).toMatchObject({ readOnly: true, readOnlyReason: 'unwritable' })
    } finally { chmodSync(nested, 0o755) }
  })
  it('creates files and folders only their owner can read, and keeps the mode of a file it rewrites', () => {
    const dir = join(tempDir(), 'state', 'config')
    writeConfigDir(dir, baseSettings(), { ...defaultPrompts(), skills: { release: 'Release.' } })
    for (const path of [join(dir, '..'), dir, join(dir, 'sources'), join(dir, 'prompts', 'skills'), join(dir, 'executor.yaml'), join(dir, 'prompts', 'skills', 'release.md')]) {
      expect([path, statSync(path).mode & 0o077]).toEqual([path, 0])
    }
    chmodSync(join(dir, 'executor.yaml'), 0o664)
    const store = new ConfigStore(dir)
    store.saveBlock('executor', executorWith(store, 5))
    expect(statSync(join(dir, 'executor.yaml')).mode & 0o777).toBe(0o664)
  })
})

it('names the export before the scaffold when the config folder is missing, which an upgrade must not skip', () => {
  expect(() => loadConfigDir(join(tempDir(), 'config'))).toThrow(/--export.*--init/)
})

describe('symlinked config files', () => {
  /** Move every file of the config folder to a repository beside it, linking each one back, as GNU stow does. */
  function linked(prompts = defaultPrompts()): { dir: string; repo: string } {
    const root = tempDir(), dir = join(root, 'config'), repo = join(root, 'repo')
    writeConfigDir(dir, SettingsSchemaWithFeishu(), prompts)
    for (const path of Object.keys(contents(dir))) {
      mkdirSync(join(repo, path, '..'), { recursive: true })
      renameSync(join(dir, path), join(repo, path))
      symlinkSync(join(repo, path), join(dir, path))
    }
    return { dir, repo }
  }
  const SettingsSchemaWithFeishu = () => baseSettings({ sources: {
    github: { enabled: true, config: githubKind.schema.parse({ repository: 'acme/widgets', cli: 'gh' }) }, feishu: { enabled: true, config: { cli: 'lark-bot' } } } })
  const prompts = { ...defaultPrompts(), scope: 'Linked.', skills: { release: 'Release.' }, overrides: { 'runtime/work': { text: 'Work.', base: 'b' } } }
  it('loads linked sources, skills and overrides, and refuses to start on a link to nothing', () => {
    const { dir, repo } = linked(prompts)
    const loaded = loadConfigDir(dir)
    expect(loaded.settings.sources.feishu).toMatchObject({ enabled: true, config: { cli: 'lark-bot' } })
    expect(loaded.prompts).toEqual(prompts)
    rmSync(join(repo, 'prompts', 'skills', 'release.md'))
    expect(() => loadConfigDir(dir)).toThrow(/release\.md/)
    rmSync(join(dir, 'prompts', 'skills', 'release.md'))
    // Not taken for a team section without a file, which would follow the built-in text.
    rmSync(join(repo, 'prompts', 'scope.md'))
    expect(() => loadConfigDir(dir)).toThrow(/scope\.md is a symlink to a file that does not exist/)
  })
  it('saves through a link into the file it names', () => {
    const { dir, repo } = linked(prompts)
    const store = new ConfigStore(dir)
    store.saveBlock('executor', executorWith(store, 9))
    store.savePrompts({ ...prompts, scope: 'Saved.' })
    for (const path of ['executor.yaml', 'prompts/scope.md']) expect(lstatSync(join(dir, path)).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(repo, 'executor.yaml'), 'utf8')).toContain('maxWorkers: 9')
    expect(readFileSync(join(repo, 'prompts', 'scope.md'), 'utf8')).toBe('Saved.\n')
  })
})
