/**
 * File-backed configuration store for dsh-superagent: reads and writes YAML settings blocks and Markdown prompt files
 * from `configDir`, holds the loaded configuration and optimistic-concurrency revisions in memory, and enforces read-only mode.
 */
import { randomBytes } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { z } from 'zod'
import { UserError } from '../core/index.ts'
import { EvalConfigSchema, ExecutorConfigSchema, PolicyConfigSchema, SettingsSchema, SourceInstanceSchema,
  type Settings, type SettingsBlock } from '../policy.ts'
import { feishuKind } from '../sources/feishu.ts'
import { githubKind } from '../sources/github.ts'
import type { SourceKind } from '../sources/kind.ts'
import { PromptConfigSchema, SKILL_NAME, TEAM_SECTIONS, builtInPart, type PromptConfig } from './prompts.ts'

/** Why configuration writes are disabled, or `null` when writable. */
export type ReadOnlyReason = 'configured' | 'unwritable'
/** Configuration metadata exposed to views and HTTP routes. */
export interface ConfigInfo {
  readonly dir: string
  readonly readOnly: boolean
  readonly readOnlyReason: ReadOnlyReason | null
}
/** Settings fields stored in the config folder (`paused` lives in SQLite as operational state). */
export type ConfigSettings = Omit<Settings, 'paused'>

const SOURCE_ID = /^[a-z][a-z0-9-]*$/
const BUILTIN_SOURCES: Readonly<Record<string, SourceKind<Record<string, unknown>>>> = {
  github: githubKind as unknown as SourceKind<Record<string, unknown>>,
  feishu: feishuKind as unknown as SourceKind<Record<string, unknown>>,
}
const OverrideFrontmatterSchema = z.object({ base: z.string().trim().min(1).optional() }).strict()

/** Normalize shorthand string entries (e.g. `allowed: ["alice:123"]`) in YAML into `{ id }` records before validation. */
export function normalizeIdentityList(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  return value.map(item => typeof item === 'string' ? { id: item.trim() } : item)
}

/** Resolve `<stem>.yaml` or `<stem>.yml` inside `dir`; throws if both exist simultaneously. */
function resolveYamlPath(dir: string, stem: string): string | undefined {
  const yaml = join(dir, `${stem}.yaml`)
  const yml = join(dir, `${stem}.yml`)
  const hasYaml = existsSync(yaml)
  const hasYml = existsSync(yml)
  if (hasYaml && hasYml) throw new Error(`Duplicate configuration files: both ${yaml} and ${yml} exist`)
  return hasYaml ? yaml : hasYml ? yml : undefined
}

/** Return the path to write a YAML file: preserves an existing `.yml` extension, otherwise uses `.yaml`. */
function writableYamlPath(dir: string, stem: string): string {
  const existing = resolveYamlPath(dir, stem)
  return existing ?? join(dir, `${stem}.yaml`)
}

function readYamlObject(path: string, label: string): Record<string, unknown> {
  const raw = readFileSync(path, 'utf8')
  let parsed: unknown
  try { parsed = parseYaml(raw, { strict: true }) }
  catch (error) { throw new Error(`Invalid YAML in ${label} (${path}): ${error instanceof Error ? error.message : String(error)}`, { cause: error }) }
  if (parsed === null || parsed === undefined) return {}
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid ${label} (${path}): expected a YAML mapping`)
  }
  return parsed as Record<string, unknown>
}

function parseZod<T>(schema: z.ZodType<T>, value: unknown, label: string, path: string): T {
  try { return schema.parse(value) }
  catch (error) {
    if (error instanceof z.ZodError) {
      const detail = error.issues.map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`).join('; ')
      throw new Error(`Invalid ${label} (${path}): ${detail}`, { cause: error })
    }
    throw error
  }
}

/** Read a Markdown file, normalizing CRLF to LF and stripping one trailing POSIX newline so round-trips stay exact. */
function readMarkdown(path: string): string {
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n').replace(/\n$/, '')
}

/** Format Markdown content with a trailing POSIX newline when non-empty. */
function formatMarkdown(text: string): string {
  if (!text) return ''
  return text.endsWith('\n') ? text : `${text}\n`
}

/** Parse optional YAML frontmatter (`---\nbase: ...\n---`) from an override Markdown file. */
function parseOverrideMarkdown(raw: string, path: string): { text: string; base?: string } {
  const normalized = raw.replaceAll('\r\n', '\n')
  const match = /^---\n([\s\S]*?)\n---(?:\n([\s\S]*)|$)/.exec(normalized)
  if (!match) return { text: normalized.replace(/\n$/, '') }
  let meta: unknown
  try { meta = parseYaml(match[1]!, { strict: true }) }
  catch (error) { throw new Error(`Invalid frontmatter in ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }) }
  const parsed = parseZod(OverrideFrontmatterSchema, meta ?? {}, 'prompt override frontmatter', path)
  const text = (match[2] ?? '').replace(/\n$/, '')
  return parsed.base !== undefined ? { text, base: parsed.base } : { text }
}

function formatOverrideMarkdown(override: { text: string; base?: string }): string {
  const body = formatMarkdown(override.text)
  if (!override.base) return body
  return `---\n${stringifyYaml({ base: override.base }).trimEnd()}\n---\n${body}`
}

/** Atomically write `content` to `path` via a sibling temporary file and rename, preserving mode when overwriting. */
function writeFileAtomic(path: string, content: string): void {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true })
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o644
  const tmp = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode })
    renameSync(tmp, path)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* ignore cleanup error */ }
    throw error
  }
}

/** Prune empty subdirectories beneath `root` (never removing `root` itself). */
function pruneEmptyDirs(dir: string, root: string): void {
  let current = dir
  while (current !== root && current.startsWith(`${root}${sep}`)) {
    try {
      if (readdirSync(current).length > 0) break
      rmdirSync(current)
      current = dirname(current)
    } catch { break }
  }
}

function checkWritable(dir: string): boolean {
  const targets = [dir, join(dir, 'sources'), join(dir, 'prompts')].filter(path => existsSync(path))
  for (const target of targets) {
    try { accessSync(target, constants.W_OK) }
    catch { return false }
  }
  return true
}

function listMarkdownFiles(dir: string, root = dir): string[] {
  if (!existsSync(dir)) return []
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) results.push(...listMarkdownFiles(full, root))
    else if (entry.isFile() && entry.name.endsWith('.md')) {
      results.push(relative(root, full).split(sep).join('/'))
    }
  }
  return results.sort()
}

function stripNullAndEmpty<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined))
}

function serializeEval(value: Settings['eval']): string {
  const doc = stripNullAndEmpty({
    mode: value.mode,
    timeoutSeconds: value.timeoutSeconds,
    ...(value.model ? { model: value.model } : {}),
  })
  return stringifyYaml(doc)
}

function serializeExecutor(value: Settings['executor']): string {
  const doc = stripNullAndEmpty({
    ...(value.model ? { model: value.model } : {}),
    maxWorkers: value.maxWorkers,
    directory: value.directory,
    prepare: value.prepare,
    ...(value.blockedCommands.length ? { blockedCommands: value.blockedCommands } : {}),
  })
  return stringifyYaml(doc)
}

function cleanIdentityEntries(entries: unknown): unknown {
  if (!Array.isArray(entries)) return entries
  return entries.map(entry => {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>
      return record.name === undefined || record.name === '' ? { id: record.id } : record
    }
    return entry
  })
}

function serializePolicy(value: Settings['policy']): string {
  const sources: Record<string, Record<string, unknown>> = {}
  for (const [id, part] of Object.entries(value.sources)) {
    const cleaned: Record<string, unknown> = {}
    for (const [key, field] of Object.entries(part)) {
      if (key === 'admission') {
        if (field && typeof field === 'object' && Object.keys(field as Record<string, unknown>).length > 0) cleaned.admission = field
      } else if (key === 'bots') {
        if (Array.isArray(field) && field.length > 0) cleaned.bots = cleanIdentityEntries(field)
      } else if (key === 'allowed') {
        cleaned.allowed = cleanIdentityEntries(field)
      } else if (field !== undefined && field !== '') {
        cleaned[key] = field
      }
    }
    sources[id] = cleaned
  }
  return stringifyYaml({ rules: value.rules, sources })
}

function serializeSource(value: Settings['sources'][string]): string {
  return stringifyYaml({ enabled: value.enabled, config: value.config })
}

/** Validate a source instance against a built-in SourceKind if known, or `SourceInstanceSchema` otherwise. */
function validateSourceInstance(id: string, raw: unknown, path: string): Settings['sources'][string] {
  const instance = parseZod(SourceInstanceSchema, raw, `sources/${id}.yaml`, path)
  const kind = BUILTIN_SOURCES[id]
  if (!kind) return instance
  return { enabled: instance.enabled, config: parseZod(kind.schema, instance.config, `sources/${id}.yaml config`, path) }
}

/** Normalize shorthands and validate `policy.yaml` (including built-in source policy schemas when present). */
function validatePolicyFile(raw: Record<string, unknown>, path: string): Settings['policy'] {
  const normalizedSources: Record<string, Record<string, unknown>> = {}
  if (raw.sources !== undefined) {
    if (typeof raw.sources !== 'object' || raw.sources === null || Array.isArray(raw.sources)) {
      throw new Error(`Invalid policy.yaml (${path}): sources must be a YAML mapping`)
    }
    for (const [id, value] of Object.entries(raw.sources as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error(`Invalid policy.yaml (${path}): sources.${id} must be a YAML mapping`)
      }
      const part = value as Record<string, unknown>
      normalizedSources[id] = {
        ...part,
        ...(part.allowed !== undefined ? { allowed: normalizeIdentityList(part.allowed) } : {}),
        ...(part.bots !== undefined ? { bots: normalizeIdentityList(part.bots) } : {}),
      }
    }
  }
  const policy = parseZod(PolicyConfigSchema, { ...raw, ...(raw.sources !== undefined ? { sources: normalizedSources } : {}) }, 'policy.yaml', path)
  // Validate built-in source policy parts eagerly so startup fails closed even before sibling plugins register.
  const validatedSources: Settings['policy']['sources'] = {}
  for (const [id, part] of Object.entries(policy.sources)) {
    const kindPolicy = BUILTIN_SOURCES[id]?.policy
    if (!kindPolicy) { validatedSources[id] = part; continue }
    const { admission, ...rest } = part
    const parsedPart = parseZod(kindPolicy.schema, rest, `policy.yaml sources.${id}`, path)
    validatedSources[id] = { ...parsedPart, admission }
  }
  return { ...policy, sources: validatedSources }
}

/**
 * Load and strictly validate all settings and prompts from `dir`.
 * Requires `dir` and all core files (`eval.yaml`, `executor.yaml`, `policy.yaml`, `sources/github.yaml`,
 * `prompts/communication.md`, `prompts/scope.md`, `prompts/delivery.md`) to exist; optional files (`sources/feishu.yaml`,
 * other `sources/<id>.yaml`, `prompts/skills/*.md`, `prompts/overrides/**\/*.md`) are loaded when present.
 * Unrelated files such as `.git/` or `README.md` are ignored.
 */
export function loadConfigDir(dir: string): { settings: ConfigSettings; prompts: PromptConfig } {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`Configuration directory does not exist: ${dir}. Run "node lib/seed.js --init ${dir}" for a new setup or "node lib/seed.js --export <db-path> --config-dir ${dir}" to migrate an existing database.`)
  }
  const missing: string[] = []
  const requireYaml = (subDir: string, stem: string, label: string): string | undefined => {
    const found = resolveYamlPath(subDir, stem)
    if (!found) missing.push(label)
    return found
  }
  const evalPath = requireYaml(dir, 'eval', 'eval.yaml')
  const executorPath = requireYaml(dir, 'executor', 'executor.yaml')
  const policyPath = requireYaml(dir, 'policy', 'policy.yaml')
  const sourcesDir = join(dir, 'sources')
  const githubPath = existsSync(sourcesDir) && statSync(sourcesDir).isDirectory()
    ? requireYaml(sourcesDir, 'github', 'sources/github.yaml')
    : (missing.push('sources/github.yaml'), undefined)
  const promptsDir = join(dir, 'prompts')
  const teamPaths = Object.fromEntries(TEAM_SECTIONS.map(section => {
    const path = join(promptsDir, `${section}.md`)
    if (!existsSync(path) || !statSync(path).isFile()) missing.push(`prompts/${section}.md`)
    return [section, path]
  })) as Record<typeof TEAM_SECTIONS[number], string>
  if (missing.length) {
    throw new Error(`Configuration directory ${dir} is missing required file(s): ${missing.join(', ')}. Run "node lib/seed.js --init ${dir}" or "node lib/seed.js --export <db-path> --config-dir ${dir}".`)
  }

  const evalConfig = parseZod(EvalConfigSchema, readYamlObject(evalPath!, 'eval.yaml'), 'eval.yaml', evalPath!)
  const executor = parseZod(ExecutorConfigSchema, readYamlObject(executorPath!, 'executor.yaml'), 'executor.yaml', executorPath!)
  const policy = validatePolicyFile(readYamlObject(policyPath!, 'policy.yaml'), policyPath!)

  // Load `sources/github.yaml` plus any additional `sources/<id>.yaml` files.
  const sources: Settings['sources'] = {
    github: validateSourceInstance('github', readYamlObject(githubPath!, 'sources/github.yaml'), githubPath!),
  }
  const seenSourceStems = new Set<string>(['github'])
  for (const entry of readdirSync(sourcesDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || !entry.isFile()) continue
    const match = /^(.+)\.(ya?ml)$/.exec(entry.name)
    if (!match) continue
    const stem = match[1]!
    if (!SOURCE_ID.test(stem)) {
      throw new Error(`Invalid source config filename in ${sourcesDir}: ${entry.name} (source id must match ${SOURCE_ID})`)
    }
    if (stem === 'github') continue
    if (seenSourceStems.has(stem)) {
      throw new Error(`Duplicate configuration files for source ${stem} in ${sourcesDir}`)
    }
    seenSourceStems.add(stem)
    const path = join(sourcesDir, entry.name)
    sources[stem] = validateSourceInstance(stem, readYamlObject(path, `sources/${entry.name}`), path)
  }

  // Validate merged settings with `SettingsSchema`.
  const parsedSettings = SettingsSchema.parse({ paused: false, eval: evalConfig, executor, policy, sources })
  const { paused: _paused, ...settings } = parsedSettings

  // Load prompts: required team sections + optional skills & overrides.
  const skills: Record<string, string> = {}
  const skillsDir = join(promptsDir, 'skills')
  if (existsSync(skillsDir) && statSync(skillsDir).isDirectory()) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || !entry.isFile() || !entry.name.endsWith('.md')) continue
      const name = entry.name.slice(0, -3)
      if (!SKILL_NAME.test(name)) {
        throw new Error(`Invalid prompt skill filename in ${skillsDir}: ${entry.name}`)
      }
      skills[name] = readMarkdown(join(skillsDir, entry.name))
    }
  }

  const overrides: Record<string, { text: string; base?: string }> = {}
  const overridesDir = join(promptsDir, 'overrides')
  if (existsSync(overridesDir) && statSync(overridesDir).isDirectory()) {
    for (const rel of listMarkdownFiles(overridesDir)) {
      const partKey = rel.slice(0, -3)
      const fullPath = join(overridesDir, ...rel.split('/'))
      const parsed = parseOverrideMarkdown(readFileSync(fullPath, 'utf8'), fullPath)
      const part = builtInPart(partKey)
      if (part) {
        if (!parsed.text.trim()) throw new Error(`Invalid prompt override (${fullPath}): part "${partKey}" cannot be empty`)
        const missingPlaceholders = (part.placeholders ?? []).filter(placeholder => !parsed.text.includes(placeholder))
        if (missingPlaceholders.length) {
          throw new Error(`Invalid prompt override (${fullPath}): part "${partKey}" must keep ${missingPlaceholders.join(', ')}`)
        }
      }
      overrides[partKey] = parsed
    }
  }

  const prompts = parseZod(PromptConfigSchema, {
    communication: readMarkdown(teamPaths.communication),
    scope: readMarkdown(teamPaths.scope),
    delivery: readMarkdown(teamPaths.delivery),
    skills,
    ...(Object.keys(overrides).length ? { overrides } : {}),
  }, 'prompts', promptsDir)

  return { settings, prompts }
}

/** Write a complete configuration (all settings blocks + prompts) into `dir`. */
export function writeConfigDir(dir: string, settings: ConfigSettings, prompts: PromptConfig): void {
  mkdirSync(dir, { recursive: true })
  writeFileAtomic(writableYamlPath(dir, 'eval'), serializeEval(settings.eval))
  writeFileAtomic(writableYamlPath(dir, 'executor'), serializeExecutor(settings.executor))
  writeFileAtomic(writableYamlPath(dir, 'policy'), serializePolicy(settings.policy))
  const sourcesDir = join(dir, 'sources')
  mkdirSync(sourcesDir, { recursive: true })
  for (const [id, instance] of Object.entries(settings.sources)) {
    writeFileAtomic(writableYamlPath(sourcesDir, id), serializeSource(instance))
  }
  writePromptFiles(dir, prompts)
}

/** Write all prompt Markdown files (`communication`, `scope`, `delivery`, `skills`, `overrides`), removing deleted optional files. */
export function writePromptFiles(dir: string, config: PromptConfig): void {
  const promptsDir = join(dir, 'prompts')
  mkdirSync(promptsDir, { recursive: true })
  for (const section of TEAM_SECTIONS) {
    writeFileAtomic(join(promptsDir, `${section}.md`), formatMarkdown(config[section]))
  }

  // Sync optional skills directory.
  const skillsDir = join(promptsDir, 'skills')
  const desiredSkills = new Set(Object.keys(config.skills))
  if (desiredSkills.size > 0) {
    mkdirSync(skillsDir, { recursive: true })
    for (const [name, text] of Object.entries(config.skills)) {
      writeFileAtomic(join(skillsDir, `${name}.md`), formatMarkdown(text))
    }
  }
  if (existsSync(skillsDir) && statSync(skillsDir).isDirectory()) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || !entry.isFile() || !entry.name.endsWith('.md')) continue
      const name = entry.name.slice(0, -3)
      if (!desiredSkills.has(name)) unlinkSync(join(skillsDir, entry.name))
    }
    pruneEmptyDirs(skillsDir, promptsDir)
  }

  // Sync optional overrides directory.
  const overridesDir = join(promptsDir, 'overrides')
  const desiredOverrides = new Map(Object.entries(config.overrides ?? {}))
  if (desiredOverrides.size > 0) {
    mkdirSync(overridesDir, { recursive: true })
    for (const [partKey, override] of desiredOverrides) {
      const target = join(overridesDir, ...partKey.split('/')) + '.md'
      writeFileAtomic(target, formatOverrideMarkdown(override))
    }
  }
  if (existsSync(overridesDir) && statSync(overridesDir).isDirectory()) {
    for (const rel of listMarkdownFiles(overridesDir)) {
      const partKey = rel.slice(0, -3)
      if (!desiredOverrides.has(partKey)) {
        const fullPath = join(overridesDir, ...rel.split('/'))
        unlinkSync(fullPath)
        pruneEmptyDirs(dirname(fullPath), overridesDir)
      }
    }
    pruneEmptyDirs(overridesDir, promptsDir)
  }
}

/** Check whether `dir` already contains any core configuration file (used by `--init` / `--write` to avoid clobbering). */
export function hasConfigFiles(dir: string): boolean {
  if (!existsSync(dir)) return false
  return Boolean(
    resolveYamlPath(dir, 'eval')
    || resolveYamlPath(dir, 'executor')
    || resolveYamlPath(dir, 'policy')
    || (existsSync(join(dir, 'sources')) && resolveYamlPath(join(dir, 'sources'), 'github'))
    || TEAM_SECTIONS.some(section => existsSync(join(dir, 'prompts', `${section}.md`))),
  )
}

/**
 * In-memory holder and atomic file writer for settings blocks and prompt files loaded from `configDir`.
 * Tracks per-block optimistic-concurrency revisions for the process lifetime and blocks every write when read-only.
 */
export class ConfigStore {
  readonly dir: string
  readonly readOnly: boolean
  readonly readOnlyReason: ReadOnlyReason | null
  private currentSettings: ConfigSettings
  private currentPrompts: PromptConfig
  private readonly revisions = new Map<string, number>()
  private promptRev = 0

  constructor(dir: string, options: { readOnly?: boolean } = {}) {
    const loaded = loadConfigDir(dir)
    this.dir = dir
    this.currentSettings = loaded.settings
    this.currentPrompts = loaded.prompts
    if (options.readOnly) {
      this.readOnly = true
      this.readOnlyReason = 'configured'
    } else if (!checkWritable(dir)) {
      this.readOnly = true
      this.readOnlyReason = 'unwritable'
    } else {
      this.readOnly = false
      this.readOnlyReason = null
    }
  }

  /** Configuration directory and read-only status metadata for views and API responses. */
  info(): ConfigInfo {
    return { dir: this.dir, readOnly: this.readOnly, readOnlyReason: this.readOnlyReason }
  }

  /** Returns the current settings from `configDir` merged with operational `paused` state from SQLite. */
  settings(paused: boolean): Settings {
    return { paused, ...this.currentSettings }
  }

  /** Returns the current prompt configuration loaded from `configDir`. */
  prompts(): PromptConfig {
    return this.currentPrompts
  }

  /** Current in-memory optimistic-concurrency revision for a settings block (starts at `0`). */
  blockRevision(block: SettingsBlock | 'pause'): number {
    return this.revisions.get(block) ?? 0
  }

  /** Current in-memory optimistic-concurrency revision for prompts (starts at `0`). */
  promptRevision(): number {
    return this.promptRev
  }

  /** Atomically write one modified settings block to `configDir`, update in-memory state, and advance its block revision. */
  saveBlock(block: SettingsBlock, next: ConfigSettings): number {
    if (this.readOnly) throw new UserError('configReadOnly')
    const validated = SettingsSchema.parse({ paused: false, ...next })
    const { paused: _paused, ...clean } = validated
    if (block === 'eval') {
      writeFileAtomic(writableYamlPath(this.dir, 'eval'), serializeEval(clean.eval))
    } else if (block === 'executor') {
      writeFileAtomic(writableYamlPath(this.dir, 'executor'), serializeExecutor(clean.executor))
    } else if (block === 'policy') {
      writeFileAtomic(writableYamlPath(this.dir, 'policy'), serializePolicy(clean.policy))
    } else if (block.startsWith('source:')) {
      const id = block.slice('source:'.length)
      const instance = clean.sources[id]
      if (!instance) throw new UserError('unknownBlock', { block })
      const sourcesDir = join(this.dir, 'sources')
      mkdirSync(sourcesDir, { recursive: true })
      writeFileAtomic(writableYamlPath(sourcesDir, id), serializeSource(instance))
    } else {
      throw new UserError('unknownBlock', { block })
    }
    this.currentSettings = clean
    const revision = this.blockRevision(block) + 1
    this.revisions.set(block, revision)
    return revision
  }

  /** Atomically write all prompt Markdown files to `configDir`, update in-memory state, and advance the prompt revision. */
  savePrompts(config: PromptConfig): number {
    if (this.readOnly) throw new UserError('configReadOnly')
    const validated = PromptConfigSchema.parse(config)
    writePromptFiles(this.dir, validated)
    this.currentPrompts = validated
    this.promptRev += 1
    return this.promptRev
  }
}
