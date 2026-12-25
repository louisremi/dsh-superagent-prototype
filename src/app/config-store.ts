/**
 * File-backed configuration store for dsh-superagent: reads and writes YAML settings blocks and Markdown prompt files
 * from `configDir`, holds the loaded configuration in memory with optimistic-concurrency revisions that outlive a restart,
 * and refuses every write that is read-only or would undo an edit made on disk.
 */
import { randomBytes } from 'node:crypto'
import { accessSync, closeSync, constants, existsSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { z } from 'zod'
import { UserError, key } from '../core/index.ts'
import { EvalConfigSchema, ExecutorConfigSchema, PolicyConfigSchema, SettingsSchema, SourceInstanceSchema,
  type Settings, type SettingsBlock } from '../policy.ts'
import { feishuKind } from '../sources/feishu.ts'
import { githubKind } from '../sources/github.ts'
import type { SourceKind } from '../sources/kind.ts'
import { slackKind } from '../sources/slack.ts'
import { PromptConfigSchema, SKILL_NAME, TEAM_SECTIONS, builtInPart, defaultPrompts, missingPlaceholders, type PromptConfig, type TeamSection } from './prompts.ts'

/** Why configuration writes are disabled, or `null` when writable. */
export type ReadOnlyReason = 'configured' | 'unwritable'
/** Configuration metadata exposed to views and HTTP routes. */
export interface ConfigInfo {
  readonly dir: string
  readonly readOnly: boolean
  readonly readOnlyReason: ReadOnlyReason | null
}
/** A unit of configuration that is saved, and has a revision, as one: a settings block, or all prompts. */
type ConfigPart = SettingsBlock | 'prompts'
/** Settings fields stored in the config folder (`paused` lives in SQLite as operational state). */
export type ConfigSettings = Omit<Settings, 'paused'>

const SOURCE_ID = /^[a-z][a-z0-9-]*$/
/** The Source kinds this package ships, known before their plugins register. */
export const BUILTIN_SOURCES: Readonly<Record<string, SourceKind<Record<string, unknown>>>> = {
  github: githubKind as unknown as SourceKind<Record<string, unknown>>,
  feishu: feishuKind as unknown as SourceKind<Record<string, unknown>>,
  slack: slackKind as unknown as SourceKind<Record<string, unknown>>,
}
const YAML_FILE = /\.ya?ml$/, MARKDOWN_FILE = /\.md$/
/** Keys an override file may be named by: path segments that cannot leave the overrides folder. */
const OVERRIDE_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]*(\/[A-Za-z0-9][A-Za-z0-9_-]*)*$/
/** Modes of files and folders dsh-superagent creates: allowed lists and the prepare command are for their owner only. */
const FILE_MODE = 0o600, DIR_MODE = 0o700
/** What replacing a file fails with when it, its folder or its filesystem is write-protected, or when it is a mount of its own. */
const UNWRITABLE: ReadonlySet<string> = new Set(['EACCES', 'EPERM', 'EROFS', 'EBUSY'])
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

function parseYamlObject(raw: string, path: string, label: string): Record<string, unknown> {
  let parsed: unknown
  try { parsed = parseYaml(raw, { strict: true }) }
  catch (error) { throw new Error(`Invalid YAML in ${label} (${path}): ${error instanceof Error ? error.message : String(error)}`, { cause: error }) }
  // A truncated file would otherwise pass for one that takes every default, with nobody allowed and no command blocked.
  if (parsed === null || parsed === undefined) throw new Error(`Invalid ${label} (${path}): the file is empty; restore it, or write {} to take every default`)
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

/** The file a write to `path` changes: the one a symlink names, so a linked config folder stays linked. */
function realTarget(path: string): string {
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? realpathSync(path) : path
}

/** Write a new file and have it on the disk, so that no power loss leaves its name on an empty file. */
function writeDurably(path: string, content: string | Buffer, mode: number): void {
  const file = openSync(path, 'wx', FILE_MODE)
  try {
    writeFileSync(file, content)
    fchmodSync(file, mode)
    fsyncSync(file)
  } finally { closeSync(file) }
}
/** Have the renames, new files and deletions in `dir` on the disk. */
function syncDirectory(dir: string): void {
  let folder: number
  try { folder = openSync(dir, 'r') } catch { return /* The folder is gone, or this system opens none. */ }
  try { fsyncSync(folder) }
  catch (error) { if (['EIO', 'ENOSPC', 'EDQUOT'].includes(String((error as NodeJS.ErrnoException).code))) throw error /* Others: a filesystem that syncs no folders. */ }
  finally { closeSync(folder) }
}

/** A file to write, or to delete when `content` is `null`. */
interface FileChange { path: string; content: string | null }

/**
 * Apply `changes` together, then run `verify`: every new content is staged beside its file before the first rename, and a
 * failure of any step, `verify` included, puts back every file and folder as it was. Files already holding their content are
 * left alone, an overwritten file keeps its mode, and a symlink is written through. All of it is on the disk before `verify`,
 * and a file that is itself write-protected is refused, though its folder would allow replacing it.
 */
function applyChanges(changes: readonly FileChange[], verify: () => void): void {
  const touched = new Set<string>()
  const scratch: string[] = [], commits: (() => void)[] = [], undo: (() => void)[] = [], removeDirs: (() => void)[] = []
  const sibling = (path: string) => {
    const name = join(dirname(path), `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
    scratch.push(name)
    return name
  }
  const cleanUp = () => { for (const path of scratch) { try { unlinkSync(path) } catch { /* Renamed into place, or never written. */ } } }
  try {
    for (const { path, content } of changes) {
      if (content === null) {
        if (!lstatSync(path).isSymbolicLink()) accessSync(path, constants.W_OK)
        const backup = sibling(path)
        touched.add(dirname(path))
        commits.push(() => { renameSync(path, backup); undo.push(() => { renameSync(backup, path) }) })
        continue
      }
      const target = realTarget(path), dir = dirname(target)
      const created = mkdirSync(dir, { recursive: true, mode: DIR_MODE })
      if (created) {
        removeDirs.push(() => { pruneEmptyDirs(dir, dirname(created)) })
        for (let path = dir; path !== dirname(created); path = dirname(path)) touched.add(dirname(path))
      }
      const exists = existsSync(target)
      if (exists && readFileSync(target, 'utf8') === content) continue
      if (exists) accessSync(target, constants.W_OK)
      const mode = exists ? statSync(target).mode & 0o777 : FILE_MODE
      const next = sibling(target)
      writeDurably(next, content, mode)
      touched.add(dir)
      // The backup is staged too, so restoring it is a rename, which needs no space on a full disk.
      const backup = exists ? sibling(target) : undefined
      if (backup) writeDurably(backup, readFileSync(target), mode)
      commits.push(() => { renameSync(next, target); undo.push(() => { if (backup) renameSync(backup, target); else unlinkSync(target) }) })
    }
    for (const commit of commits) commit()
    for (const dir of touched) syncDirectory(dir)
    verify()
  } catch (error) {
    const kept: string[] = []
    for (const restore of undo.reverse()) { try { restore() } catch (failure) { kept.push(String(failure)) } }
    // A backup that could not be put back stays on disk for the operator.
    if (kept.length) throw new Error(`${error instanceof Error ? error.message : String(error)}; restoring the previous files failed too: ${kept.join('; ')}`, { cause: error })
    cleanUp()
    for (const remove of removeDirs.reverse()) remove()
    for (const dir of undo.length ? touched : []) { try { syncDirectory(dir) } catch { /* The first error says more. */ } }
    throw error
  }
  cleanUp()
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

const isDirectory = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false

/**
 * List the visible files of `dir` whose name matches `pattern`, following symlinks, as `/`-separated paths relative to `dir`;
 * with `nested`, those of its subfolders too.
 * @throws On a matching symlink that names nothing, or a folder that links back to one above it, rather than skipping it.
 */
function listFiles(dir: string, pattern: RegExp, nested = false, above: readonly string[] = []): string[] {
  if (!isDirectory(dir)) return []
  const real = realpathSync(dir)
  if (above.includes(real)) throw new Error(`${dir} links back to a folder that holds it`)
  return readdirSync(dir).filter(name => !name.startsWith('.')).sort().flatMap(name => {
    const path = join(dir, name), stats = statSync(path, { throwIfNoEntry: false })
    if (!stats) {
      if (pattern.test(name)) throw new Error(`${path} is a symlink to a file that does not exist`)
      return []
    }
    if (stats.isDirectory()) return nested ? listFiles(path, pattern, true, [...above, real]).map(file => `${name}/${file}`) : []
    return stats.isFile() && pattern.test(name) ? [name] : []
  })
}
/** Refuse a symlink that names nothing, where a missing file or folder would mean the default. */
function refuseDangling(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false }) && !existsSync(path)) throw new Error(`${path} is a symlink to a file that does not exist`)
}
const sectionOf = (dir: string, section: TeamSection) => join(dir, 'prompts', `${section}.md`)
const skillsOf = (dir: string) => join(dir, 'prompts', 'skills'), overridesOf = (dir: string) => join(dir, 'prompts', 'overrides')

/** The files that hold a settings block, `<stem>.yaml` or `<stem>.yml`, or, for `prompts`, every prompt file. */
function filesOf(dir: string, name: ConfigPart): string[] {
  if (name === 'prompts') {
    return [...TEAM_SECTIONS.map(section => sectionOf(dir, section)),
      ...listFiles(skillsOf(dir), MARKDOWN_FILE).map(file => join(skillsOf(dir), file)),
      ...listFiles(overridesOf(dir), MARKDOWN_FILE, true).map(file => join(overridesOf(dir), file))].filter(path => existsSync(path))
  }
  const stem = name.startsWith('source:') ? join(dir, 'sources', name.slice('source:'.length)) : join(dir, name)
  return [`${stem}.yaml`, `${stem}.yml`].filter(path => existsSync(path))
}
/** The parts whose files `dir` holds now. */
function partsOf(dir: string): ConfigPart[] {
  const sources = new Set(listFiles(join(dir, 'sources'), YAML_FILE).map(file => file.replace(YAML_FILE, '')))
  return ['policy', 'eval', 'executor', ...[...sources].map(id => `source:${id}` as const), 'prompts']
}

/** Whether every config file, and every folder a save may write to, is writable, following the symlinks among them. */
function checkWritable(dir: string): boolean {
  const files = partsOf(dir).flatMap(part => filesOf(dir, part))
  const folders = new Set([dir, join(dir, 'sources'), join(dir, 'prompts'), skillsOf(dir), overridesOf(dir),
    ...files.flatMap(path => [dirname(path), dirname(realpathSync(path))])].filter(path => existsSync(path)))
  for (const path of [...folders, ...files]) {
    try { accessSync(path, constants.W_OK) }
    catch { return false }
  }
  return true
}

/** Hash of a value that ignores the order of its keys, which a file may write in any. */
function fingerprint(value: unknown): string {
  const sorted = (_name: string, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item
  return key('config', JSON.stringify(value, sorted) ?? '')
}
/** Hash of a part's files as they are on disk, which changes with any edit to them. */
function diskState(dir: string, name: ConfigPart): string {
  // A part that cannot be read now matches no state recorded when it could.
  try { return fingerprint(filesOf(dir, name).map(path => [path, readFileSync(path, 'utf8')])) }
  catch (error) { return `unreadable: ${String(error)}` }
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
    selfReviewRounds: value.selfReviewRounds,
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
      const { name, ...rest } = entry as Record<string, unknown>
      return name === undefined || name === '' ? rest : entry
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

/** Validate `raw`, the text of the file at `path` that holds `block`. */
function parseBlock(block: SettingsBlock, raw: string, path: string): unknown {
  if (block === 'eval') return parseZod(EvalConfigSchema, parseYamlObject(raw, path, 'eval.yaml'), 'eval.yaml', path)
  if (block === 'executor') return parseZod(ExecutorConfigSchema, parseYamlObject(raw, path, 'executor.yaml'), 'executor.yaml', path)
  if (block === 'policy') return validatePolicyFile(parseYamlObject(raw, path, 'policy.yaml'), path)
  const id = block.slice('source:'.length)
  return validateSourceInstance(id, parseYamlObject(raw, path, `sources/${id}.yaml`), path)
}
const readBlock = (block: SettingsBlock, path: string): unknown => parseBlock(block, readFileSync(path, 'utf8'), path)

const blocksOf = (settings: ConfigSettings): SettingsBlock[] =>
  ['eval', 'executor', 'policy', ...Object.keys(settings.sources).map(id => `source:${id}` as const)]

/**
 * `settings` as the config folder reads them back once saved: the one form of settings that mean the same, whose keys are in
 * one order and whose empty optional fields are gone. Every copy in memory has it, since `policyVersion` hashes the text.
 */
export function canonicalSettings(settings: ConfigSettings): ConfigSettings {
  const read = Object.fromEntries(blocksOf(settings).map(block => [block, parseBlock(block, serializeBlock(block, settings), block)]))
  const { paused: _paused, ...canonical } = SettingsSchema.parse({ paused: false, eval: read.eval, executor: read.executor, policy: read.policy,
    sources: Object.fromEntries(Object.keys(settings.sources).map(id => [id, read[`source:${id}`]])) })
  return canonical
}

/** Read and validate the team sections, skills and overrides under `<dir>/prompts`; a section without a file takes the built-in text. */
function readPrompts(dir: string): PromptConfig {
  const promptsDir = join(dir, 'prompts'), defaults = defaultPrompts()
  for (const path of [promptsDir, skillsOf(dir), overridesOf(dir)]) refuseDangling(path)
  const skills: Record<string, string> = {}
  for (const file of listFiles(skillsOf(dir), MARKDOWN_FILE)) {
    const name = file.slice(0, -3)
    if (!SKILL_NAME.test(name)) throw new Error(`Invalid prompt skill filename in ${skillsOf(dir)}: ${file}`)
    skills[name] = readMarkdown(join(skillsOf(dir), file))
  }
  const overrides: Record<string, { text: string; base?: string }> = {}
  for (const file of listFiles(overridesOf(dir), MARKDOWN_FILE, true)) {
    const partKey = file.slice(0, -3), path = join(overridesOf(dir), file)
    const parsed = parseOverrideMarkdown(readFileSync(path, 'utf8'), path)
    if (builtInPart(partKey) && !parsed.text.trim()) throw new Error(`Invalid prompt override (${path}): part "${partKey}" cannot be empty`)
    overrides[partKey] = parsed
  }
  const section = (name: TeamSection) => {
    const path = sectionOf(dir, name)
    refuseDangling(path)
    return existsSync(path) ? readMarkdown(path) : defaults[name]
  }
  return parseZod(PromptConfigSchema, { communication: section('communication'), scope: section('scope'), delivery: section('delivery'), skills,
    ...(Object.keys(overrides).length ? { overrides } : {}) }, 'prompts', promptsDir)
}

/**
 * Load and strictly validate all settings and prompts from `dir`.
 * Requires `dir` and all core files (`eval.yaml`, `executor.yaml`, `policy.yaml`, `sources/github.yaml`) to exist; optional
 * files (`sources/feishu.yaml`, other `sources/<id>.yaml`, and `communication.md`, `scope.md`, `delivery.md`, `skills/*.md` and
 * `overrides/**\/*.md` in `prompts/`) are loaded when present.
 * Any of them may be a symlink. Unrelated files such as `.git/` or `README.md` are ignored.
 */
export function loadConfigDir(dir: string): { settings: ConfigSettings; prompts: PromptConfig } {
  if (!isDirectory(dir)) {
    throw new Error(`Configuration directory does not exist: ${dir}. To upgrade a deployment that kept its settings in orchestrator.sqlite, run "node lib/seed.js --export <db-path> --config-dir ${dir}"; for a new one, "node lib/seed.js --init ${dir}".`)
  }
  const sourcesDir = join(dir, 'sources')
  const paths = { eval: resolveYamlPath(dir, 'eval'), executor: resolveYamlPath(dir, 'executor'), policy: resolveYamlPath(dir, 'policy'),
    github: resolveYamlPath(sourcesDir, 'github') }
  const missing = [...(['eval', 'executor', 'policy'] as const).filter(name => !paths[name]).map(name => `${name}.yaml`),
    ...paths.github ? [] : ['sources/github.yaml']]
  if (missing.length) {
    throw new Error(`Configuration directory ${dir} is missing required file(s): ${missing.join(', ')}. Run "node lib/seed.js --init ${dir}" or "node lib/seed.js --export <db-path> --config-dir ${dir}".`)
  }
  const sources: Record<string, unknown> = {}
  for (const file of listFiles(sourcesDir, YAML_FILE)) {
    const id = file.replace(YAML_FILE, '')
    if (!SOURCE_ID.test(id)) throw new Error(`Invalid source config filename in ${sourcesDir}: ${file} (source id must match ${SOURCE_ID})`)
    if (id in sources) throw new Error(`Duplicate configuration files for source ${id} in ${sourcesDir}`)
    sources[id] = readBlock(`source:${id}`, join(sourcesDir, file))
  }
  const { paused: _paused, ...settings } = SettingsSchema.parse({ paused: false, eval: readBlock('eval', paths.eval!),
    executor: readBlock('executor', paths.executor!), policy: readBlock('policy', paths.policy!), sources })
  return { settings: canonicalSettings(settings), prompts: readPrompts(dir) }
}

/** The YAML text of `block` under `settings`. */
function serializeBlock(block: SettingsBlock, settings: ConfigSettings): string {
  if (block === 'eval') return serializeEval(settings.eval)
  if (block === 'executor') return serializeExecutor(settings.executor)
  if (block === 'policy') return serializePolicy(settings.policy)
  const instance = block.startsWith('source:') ? settings.sources[block.slice('source:'.length)] : undefined
  if (!instance) throw new UserError('unknownBlock', { block })
  return serializeSource(instance)
}
/** The file `block` is saved to, and its content under `settings`. */
function blockChange(dir: string, block: SettingsBlock, settings: ConfigSettings): FileChange {
  const content = serializeBlock(block, settings)
  return { path: block.startsWith('source:') ? writableYamlPath(join(dir, 'sources'), block.slice('source:'.length)) : writableYamlPath(dir, block), content }
}

/**
 * The prompt files of `config`: `skills`, `overrides`, and those of `communication`, `scope` and `delivery` that differ from
 * the built-in text. The others get no file, so they follow the built-in text of later versions.
 */
function promptChanges(dir: string, config: PromptConfig): FileChange[] {
  const override = (part: string) => {
    if (!OVERRIDE_KEY.test(part)) throw new Error(`Invalid prompt override part: ${part}`)
    return `${join(overridesOf(dir), ...part.split('/'))}.md`
  }
  const defaults = defaultPrompts()
  const sections = TEAM_SECTIONS.filter(section => formatMarkdown(config[section]) !== formatMarkdown(defaults[section]))
  return [...sections.map(section => ({ path: sectionOf(dir, section), content: formatMarkdown(config[section]) })),
    ...Object.entries(config.skills).map(([name, text]) => ({ path: join(skillsOf(dir), `${name}.md`), content: formatMarkdown(text) })),
    ...Object.entries(config.overrides ?? {}).map(([part, value]) => ({ path: override(part), content: formatOverrideMarkdown(value) }))]
}

/**
 * Write a complete configuration (all settings blocks and prompts) into `dir` and check that it loads; when it does not, or
 * `record` fails, `dir` is left as it was. The file of a team section this configuration leaves at the built-in text is deleted.
 * @param options.record - Runs after that check, for what belongs with the folder.
 * @param options.replace - Deletes the config files this configuration does not have, such as skills of an earlier export;
 *   without it they stay and are loaded too. Other files stay either way.
 * @returns The deleted files, relative to `dir`.
 */
export function writeConfigDir(dir: string, settings: ConfigSettings, prompts: PromptConfig,
  options: { record?: () => void; replace?: boolean } = {}): string[] {
  const writes = [...blocksOf(settings).map(block => blockChange(dir, block, settings)), ...promptChanges(dir, prompts)]
  const wanted = new Set(writes.map(change => change.path))
  const sections = new Set(TEAM_SECTIONS.map(section => sectionOf(dir, section)))
  const removed = partsOf(dir).flatMap(part => filesOf(dir, part)).filter(path => !wanted.has(path) && (options.replace || sections.has(path)))
  applyChanges([...writes, ...removed.map(path => ({ path, content: null }))], () => { loadConfigDir(dir); options.record?.() })
  for (const path of removed) pruneEmptyDirs(dirname(path), dir)
  return removed.map(path => relative(dir, path)).sort()
}

/** Check whether `dir` already holds any file dsh-superagent would load (used by `--init`, `--write` and `--export` to avoid clobbering). */
export function hasConfigFiles(dir: string): boolean {
  return partsOf(dir).some(part => filesOf(dir, part).length > 0)
}

/** A revision and the fingerprint of the content saved or loaded under it. */
export interface RevisionMark { revision: number; hash: string }
/** Where revisions outlive the process: the Store keeps them in SQLite. */
export interface RevisionLedger {
  get(name: string): RevisionMark | undefined
  set(name: string, mark: RevisionMark): void
  /** The revision and content of a part as versions before the config folder last saved it in SQLite. */
  legacy(name: string): { revision: number; content: unknown } | undefined
}

/** Runs `record`, which stores the new revision, in one transaction with what else a save records; a failure undoes the save. */
export type SaveTransaction = (record: () => void) => void

/**
 * In-memory holder and atomic file writer for settings blocks and prompt files loaded from `configDir`.
 * Tracks a revision per block and for the prompts, which only grows: over restarts through the ledger the Store attaches, and
 * when a file was edited while dsh-superagent was stopped. Refuses every write when read-only, and those over files edited
 * since they were loaded.
 */
export class ConfigStore {
  readonly dir: string
  readonly readOnly: boolean
  readonly readOnlyReason: ReadOnlyReason | null
  private currentSettings: ConfigSettings
  private currentPrompts: PromptConfig
  /** Each part's files as they were when loaded or last saved here; a part without an entry had none. */
  private readonly disk: Map<ConfigPart, string>
  private readonly marks = new Map<ConfigPart, RevisionMark>()
  private readonly edited = new Set<ConfigPart>()
  private ledger: RevisionLedger | undefined

  constructor(dir: string, options: { readOnly?: boolean } = {}) {
    // Recorded before loading, so an edit in between refuses a later save instead of being undone by it.
    const disk = new Map(isDirectory(dir) ? partsOf(dir).map(part => [part, diskState(dir, part)] as const) : [])
    const loaded = loadConfigDir(dir)
    this.dir = dir
    this.disk = disk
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

  /** Continue the revisions `ledger` keeps, advancing those of parts whose content changed since; the Store calls it once, on opening. */
  attachLedger(ledger: RevisionLedger): void {
    this.ledger = ledger
    for (const part of partsOf(this.dir)) this.mark(part)
  }
  /** Whether the prompts differ from those of the last run, having been edited on disk since. */
  promptsEdited(): boolean { return this.edited.has('prompts') }

  private content(part: ConfigPart): unknown {
    if (part === 'prompts') return this.currentPrompts
    if (part === 'policy' || part === 'eval' || part === 'executor') return this.currentSettings[part]
    return this.currentSettings.sources[part.slice('source:'.length)]
  }
  /**
   * The part's revision; the first read after a start compares its content with what the ledger has. An earlier version that
   * ran again after a rollback counted on by itself, so the higher of its revision and this version's is the last one.
   */
  private mark(part: ConfigPart): RevisionMark {
    const current = this.marks.get(part)
    if (current) return current
    const hash = fingerprint(this.content(part))
    const stored = this.ledger?.get(part), legacy = this.ledger?.legacy(part)
    const known = [...stored ? [stored] : [], ...legacy ? [{ revision: legacy.revision, hash: fingerprint(legacy.content) }] : []]
    const last = Math.max(0, ...known.map(mark => mark.revision))
    const changed = known.some(mark => mark.revision === last && mark.hash !== hash)
    if (changed) this.edited.add(part)
    const mark = { revision: last + (changed ? 1 : 0), hash }
    if (stored?.revision !== mark.revision || stored.hash !== hash) this.ledger?.set(part, mark)
    this.marks.set(part, mark)
    return mark
  }
  /**
   * Write `changes`, take over what they read back as with `adopt`, and record it as the part's next revision in
   * `transaction`. A failure of any of these, the transaction's commit included, restores the files and what is in memory.
   */
  private write(part: ConfigPart, changes: readonly FileChange[], adopt: () => void, transaction: SaveTransaction): number {
    this.refuseOverEdits(part)
    const last = this.mark(part), settings = this.currentSettings, prompts = this.currentPrompts, disk = this.disk.get(part)
    try {
      applyChanges(changes, () => {
        adopt()
        const mark = { revision: last.revision + 1, hash: fingerprint(this.content(part)) }
        this.disk.set(part, diskState(this.dir, part))
        this.marks.set(part, mark)
        transaction(() => { this.ledger?.set(part, mark) })
      })
    } catch (error) {
      this.currentSettings = settings
      this.currentPrompts = prompts
      this.marks.set(part, last)
      if (disk === undefined) this.disk.delete(part)
      else this.disk.set(part, disk)
      const { code, message } = error as NodeJS.ErrnoException
      if (UNWRITABLE.has(String(code))) throw new UserError('configUnwritable', { error: message })
      throw error
    }
    return last.revision + 1
  }
  /** Refuse to restart into a folder that does not load, which would take the panel down with it. */
  assertLoadable(): void {
    try { loadConfigDir(this.dir) }
    catch (error) { throw new UserError('configUnloadable', { error: error instanceof Error ? error.message : String(error) }) }
  }
  /** Override files that name no built-in part, misspelled or of a part an earlier version had, which no prompt uses. */
  unusedOverrides(): string[] {
    return Object.keys(this.currentPrompts.overrides ?? {}).filter(part => !builtInPart(part)).sort()
  }
  /**
   * Overrides that lack placeholders of their template, which only a save refuses: a later version may add a placeholder,
   * and refusing to start over one would take the panel down with it.
   */
  incompleteOverrides(): { part: string; missing: string[] }[] {
    return Object.entries(this.currentPrompts.overrides ?? {}).flatMap(([name, { text }]) => {
      const part = builtInPart(name), missing = part ? missingPlaceholders(part, text) : []
      return missing.length ? [{ part: name, missing }] : []
    })
  }
  /** Refuse to write over files edited since they were loaded: only a restart reads such an edit, which the save would undo. */
  private refuseOverEdits(part: ConfigPart): void {
    if (diskState(this.dir, part) !== (this.disk.get(part) ?? fingerprint([]))) {
      throw new UserError('configChangedOnDisk', { files: part === 'prompts' ? 'prompts/' : part.startsWith('source:') ? `sources/${part.slice('source:'.length)}.yaml` : `${part}.yaml` })
    }
  }

  /** Optimistic-concurrency revision of a settings block: `0` at first, and never lower than one it had before. */
  blockRevision(block: SettingsBlock | 'pause'): number {
    // Pausing is a switch in SQLite that every request sets outright, so it has no revision.
    return block === 'pause' ? 0 : this.mark(block).revision
  }

  /** Optimistic-concurrency revision of the prompts, like `blockRevision`. */
  promptRevision(): number {
    return this.mark('prompts').revision
  }

  /**
   * Atomically write one modified settings block to `configDir`, update in-memory state to what it reads back as, and advance
   * its revision.
   * @param transaction - Records the revision together with the effects of the save.
   * @throws UserError when read-only (`configReadOnly`) or when the block's file was edited since it was loaded (`configChangedOnDisk`).
   */
  saveBlock(block: SettingsBlock, next: ConfigSettings, transaction: SaveTransaction = record => { record() }): number {
    if (this.readOnly) throw new UserError('configReadOnly')
    const clean = canonicalSettings(next)
    const change = blockChange(this.dir, block, clean)
    return this.write(block, [change], () => { readBlock(block, change.path); this.currentSettings = clean }, transaction)
  }

  /**
   * Atomically write all prompt Markdown files to `configDir`, delete those of removed skills and overrides and of team
   * sections back at the built-in text, update in-memory state to what they read back as, and advance the prompt revision. The file of an unused override that `config` still holds
   * stays as it is.
   * @param transaction - Records the revision together with the effects of the save.
   * @throws UserError like `saveBlock`.
   */
  savePrompts(config: PromptConfig, transaction: SaveTransaction = record => { record() }): number {
    if (this.readOnly) throw new UserError('configReadOnly')
    const { overrides = {}, ...rest } = PromptConfigSchema.parse(config)
    const unused = new Set(this.unusedOverrides().filter(part => Object.hasOwn(overrides, part)))
    const writes = promptChanges(this.dir, { ...rest, overrides: Object.fromEntries(Object.entries(overrides).filter(([part]) => !unused.has(part))) })
    const wanted = new Set([...writes.map(change => change.path), ...[...unused].map(part => join(overridesOf(this.dir), `${part}.md`))])
    const removed = filesOf(this.dir, 'prompts').filter(path => !wanted.has(path))
    const revision = this.write('prompts', [...writes, ...removed.map(path => ({ path, content: null }))],
      () => { this.currentPrompts = readPrompts(this.dir) }, transaction)
    for (const path of removed) pruneEmptyDirs(dirname(path), join(this.dir, 'prompts'))
    return revision
  }
}
