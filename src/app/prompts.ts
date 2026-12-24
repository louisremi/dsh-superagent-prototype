/** Manages versioned role prompts, behavioral policies, and operational skills independently of access settings. */
import { z } from 'zod'
import { UserError, key } from '../core/index.ts'
import { policyVersion, type Settings, type SettingsOrigin } from '../policy.ts'
import { masterPrompt, workerPrompt, sharedPrompt, guides, mainAdmissionPolicy, handoffPolicy, teamDefaults, sourceSkills, cliNotes } from './context.ts'
import { environmentLines, type Variable } from './execution-environment.ts'
import { promptsNotice } from './notices.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'

/** Prompt sections the team writes; the built-in parts follow dsh-superagent's text until the team overrides them. */
export const TEAM_SECTIONS = ['communication', 'scope', 'delivery'] as const
export type TeamSection = typeof TEAM_SECTIONS[number]
/** Markdown headings for each team section; fixed prompt sections refer to them by these exact names. */
const TEAM_HEADINGS: Record<TeamSection, string> = { communication: 'Communication', scope: 'Ticket scope', delivery: 'Delivery requirements' }
export const SKILL_NAME = /^[a-z][a-z0-9-]*$/
/** Prefix prepended to skill names when registering them in DSH Sessions. */
export const SKILL_PREFIX = 'dsh-superagent-'
const SkillNameSchema = z.string().regex(SKILL_NAME).refine(name => !(Object.keys(sourceSkills) as string[]).includes(name),
  'This name belongs to a built-in skill')
/** The built-in parts a team may override, by key: both roles' parts, the Source skills, and the generated parts' templates. */
const PART_KEYS = ['runtime/shared', 'runtime/orchestrator', 'runtime/worker', 'runtime/subscriptions', 'runtime/replies',
  'runtime/dispatch', 'runtime/work', 'runtime/admission', 'runtime/handoff/orchestrator', 'runtime/handoff/worker', 'runtime/environment',
  'runtime/policy', 'runtime/policy/none', 'skill/feishu', 'skill/slack', 'skill/github'] as const
export type PartKey = typeof PART_KEYS[number]
/** A team's text for a built-in part, and `base`, the key of the built-in text it was edited from. */
const OverrideSchema = z.object({ text: z.string(),
  base: z.string().optional().describe('Key of the built-in text it was edited from; copy as read, or omit.') }).strict()
/**
 * A configuration, whose overrides may name a part this version does not have, which `Prompts.validate` keeps when the saved
 * version holds it and refuses otherwise.
 */
export const PromptConfigSchema = z.object({ communication: z.string(), scope: z.string(), delivery: z.string(),
  skills: z.record(SkillNameSchema, z.string()), overrides: z.record(z.string(), OverrideSchema).optional()
    .describe('Text in place of a built-in part, by its key in prompts/defaults; a part not named follows its built-in text.') }).strict()
export type PromptConfig = z.infer<typeof PromptConfigSchema>
export interface PromptVersion { revision: number; previousRevision: number | null; savedAt: string; source: string; config: PromptConfig;
  /** Original unmigrated config preserved when differences cannot be compared across schema versions. */
  legacy?: { config: unknown } }
export const defaultPrompts = (): PromptConfig => ({ ...teamDefaults, skills: {} })

const ENVIRONMENT_HEADING = 'Execution environment (from this installation\'s settings; it takes precedence over any repository or account named elsewhere in these instructions; an empty value means that part is not configured here). The prepare command of a ticket directory reads the same variables:'
const POLICY_HEAD = '## Policy\nPolicy version {version}; accept mode {mode}. The accept mode and the rules decide proactive candidates only: an explicit request is routed as dispatch says, in any mode and whatever the rules.'
type Role = 'orchestrator' | 'worker'
/** A built-in part a team may override: the roles that read it, its text, and the placeholders a template's override keeps. */
interface BuiltInPart { roles: readonly Role[]; text: string; placeholders?: readonly string[] }
const BOTH: readonly Role[] = ['orchestrator', 'worker'], MAIN: readonly Role[] = ['orchestrator'], WORKER: readonly Role[] = ['worker']
let parts: Readonly<Record<PartKey, BuiltInPart>> | undefined
/**
 * The built-in parts of both roles' prompts, the Source skills, and the templates of the generated parts, whose data the
 * system fills in, by the key an override names them by. Built on first use, as the texts it reads are imported in a cycle.
 */
export const builtInParts = (): Readonly<Record<PartKey, BuiltInPart>> => parts ??= {
  'runtime/shared': { roles: BOTH, text: sharedPrompt }, 'runtime/orchestrator': { roles: MAIN, text: masterPrompt },
  'runtime/worker': { roles: WORKER, text: workerPrompt },
  'runtime/subscriptions': { roles: BOTH, text: `## subscriptions\n${guides.subscriptions}` },
  'runtime/replies': { roles: BOTH, text: `## replies\n${guides.replies}` },
  'runtime/dispatch': { roles: MAIN, text: `## dispatch\n${guides.dispatch}` }, 'runtime/work': { roles: WORKER, text: `## work\n${guides.work}` },
  'runtime/admission': { roles: MAIN, text: mainAdmissionPolicy },
  'runtime/handoff/orchestrator': { roles: MAIN, text: handoffPolicy('orchestrator') },
  'runtime/handoff/worker': { roles: WORKER, text: handoffPolicy('worker') },
  'runtime/environment': { roles: BOTH, text: `${ENVIRONMENT_HEADING}\n{variables}`, placeholders: ['{variables}'] },
  'runtime/policy': { roles: MAIN, text: `${POLICY_HEAD} The enabled rules, by name and id:\n{rules}`, placeholders: ['{version}', '{mode}', '{rules}'] },
  'runtime/policy/none': { roles: MAIN, text: `${POLICY_HEAD} No rule is enabled: a proactive candidate can only be ignored.`,
    placeholders: ['{version}', '{mode}'] },
  'skill/feishu': { roles: BOTH, text: `${sourceSkills.feishu}\n\n## CLI usage\n${cliNotes}` },
  'skill/slack': { roles: BOTH, text: `${sourceSkills.slack}\n\n## CLI usage\n${cliNotes}` },
  'skill/github': { roles: BOTH, text: `${sourceSkills.github}\n\n## CLI usage\n${cliNotes}` },
}
/** The key of a built-in text, which an override's `base` records. */
export const builtInBase = (text: string): string => key('prompt-built-in', text)
/** The built-in part a key names, if any; a name an object's prototype has names none. */
export const builtInPart = (part: string): BuiltInPart | undefined =>
  Object.hasOwn(builtInParts(), part) ? builtInParts()[part as PartKey] : undefined
/** The text of a built-in part: the team's override, else the built-in one. */
const builtIn = (config: PromptConfig, part: PartKey): string =>
  (config.overrides && Object.hasOwn(config.overrides, part) ? config.overrides[part]!.text : undefined) ?? builtInParts()[part].text
/** The placeholders of the template `part` that an override's `text` lacks. */
export const missingPlaceholders = (part: BuiltInPart, text: string): string[] => (part.placeholders ?? []).filter(placeholder => !text.includes(placeholder))
/** Fill a template's placeholders in one pass, so text filled in is not read for placeholders again. */
const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (match, name: string) => Object.hasOwn(values, name) ? values[name]! : match)
/** The execution environment part: its template with the variables, or, while setup waits, that it waits. */
export function environmentSection(config: PromptConfig, variables: Variable[] | undefined): string {
  return variables ? fill(builtIn(config, 'runtime/environment'), { variables: environmentLines(variables) })
    : 'Execution environment: dsh-superagent is waiting for setup; the management panel names what is missing.'
}
/**
 * The main Session's Policy section: the Policy version and accept mode it judges proactive candidates by, and every enabled
 * rule, as the settings hold them, each on one line, so a line of an instruction reads as no rule or heading of its own; the
 * settings bound each instruction (`LIMITS.ruleInstruction`). `key` names the template it was filled from.
 */
export function policySection(settings: Settings, config: PromptConfig = defaultPrompts()): { key: string; text: string } {
  const line = (text: string) => text.replace(/\s*\n\s*/g, ' ')
  const rules = settings.policy.rules.filter(rule => rule.enabled).map(({ id, name, instruction }) => `- ${line(name)} (${id}): ${line(instruction)}`)
  const part = rules.length ? 'runtime/policy' : 'runtime/policy/none'
  return { key: part, text: fill(builtIn(config, part), { version: policyVersion(settings), mode: settings.eval.mode, rules: rules.join('\n') }) }
}
/**
 * Assemble a role's system prompt sections in order from fixed templates, team sections, the generated execution environment
 * and, last, the main Session's generated Policy section, which nothing follows, and whose change leaves the rest unchanged.
 */
export function promptParts(config: PromptConfig, role: Role, environment?: string, policy?: { key: string; text: string }) {
  // A built-in part names the key its text is overridden by, which for the handoff names the role.
  const fixed = (name: string, part = name) => ({ name, kind: 'fixed' as const, key: part, text: builtIn(config, part as PartKey) })
  const team = (name: TeamSection) => ({ name, kind: 'team' as const, heading: `## ${TEAM_HEADINGS[name]}`,
    text: config[name] ? `## ${TEAM_HEADINGS[name]}\n${config[name]}` : '' })
  return [
    fixed('runtime/shared'), fixed(`runtime/${role}`),
    ...TEAM_SECTIONS.map(team),
    ...['subscriptions', 'replies', role === 'orchestrator' ? 'dispatch' : 'work'].map(name => fixed(`runtime/${name}`)),
    ...role === 'orchestrator' ? [fixed('runtime/admission')] : [],
    fixed('runtime/handoff', `runtime/handoff/${role}`),
    ...environment ? [{ name: 'runtime/environment', kind: 'generated' as const, key: 'runtime/environment', text: environment }] : [],
    ...role === 'orchestrator' && policy ? [{ name: 'runtime/policy', kind: 'generated' as const, ...policy }] : [],
  ].filter(part => part.text)
}
export function composePrompt(config: PromptConfig, role: Role, environment?: string, policy?: { key: string; text: string }): string {
  return promptParts(config, role, environment, policy).map(part => part.text).join('\n\n')
}
/** Whether a skill is one of the built-in Source skills. */
export const isSourceSkill = (name: string): name is keyof typeof sourceSkills => Object.hasOwn(sourceSkills, name)
export function composeSkill(config: PromptConfig, name: string): string {
  return isSourceSkill(name) ? builtIn(config, `skill/${name}`) : config.skills[name] ?? ''
}

/**
 * Parse a configuration: an override names a built-in part, holds text and keeps its template's placeholders, and records the
 * built-in text it was edited from: the saved override's unless it names one, else the current one. It goes once its text is
 * the built-in text again. One the saved version holds that names no built-in part stays as saved: a person wrote it, and may
 * have misspelled the part or need the text of one this version no longer has.
 * @param saved - Overrides of the saved configuration; empty when there is none, as when seeding.
 * @param limit - Largest configuration, in characters.
 */
export function validatePrompts(value: unknown, saved: NonNullable<PromptConfig['overrides']>, limit: number): PromptConfig {
  const { overrides, ...config } = PromptConfigSchema.parse(value)
  const kept = Object.entries(overrides ?? {}).flatMap(([name, override]) => {
    const part = builtInPart(name)
    if (!part && Object.hasOwn(saved, name)) return [[name, saved[name]!] as const]
    if (!part) throw new UserError('unknownPromptPart', { part: name })
    if (!override.text.trim()) throw new UserError('promptPartEmpty', { part: name })
    const missing = missingPlaceholders(part, override.text)
    if (missing.length) throw new UserError('promptPlaceholders', { part: name, placeholders: missing.join(', ') })
    const base = override.base ?? (Object.hasOwn(saved, name) ? saved[name]!.base : undefined) ?? builtInBase(part.text)
    return override.text === part.text ? [] : [[name, { text: override.text, base }] as const]
  })
  const result: PromptConfig = { ...config, ...kept.length ? { overrides: Object.fromEntries(kept) } : {} }
  if (JSON.stringify(result).length > limit) throw new UserError('promptTooLong', { limit: String(limit) })
  return result
}

/** An override whose built-in text changed since its `base`, with that text when kept, or whose part this version no longer has. */
export interface DefaultChange { part: string; base?: string; previous?: string; removed?: true }
/**
 * Indicates an optimistic concurrency conflict when saving a prompt configuration against a stale base revision.
 * Thrown by `Prompts.save` and translated into an HTTP 409 response by the management routes.
 */
export class PromptConflict extends Error {}
/**
 * Manages the active prompt configuration backed by `ConfigStore` (or in-memory state in standalone tests),
 * composes role system prompts and skills with the execution environment, and enforces read-only and panel-only guards.
 */
export class Prompts {
  private memoryConfig: PromptConfig = defaultPrompts()
  private memoryRevision = 0
  constructor(private readonly store: Store, private readonly maxChars: () => number, private readonly environment: () => Variable[] | undefined,
    private readonly bots: { feishu(): boolean; slack(): boolean }) {}
  /** Returns whether prompt writes are disabled (read-only mode). */
  readOnly(): boolean { return this.store.config?.readOnly ?? false }
  /** A role's prompt; the main Session's Policy section follows the settings as they are now, at each model request. */
  compose(config: PromptConfig, role: Role, variables = this.environment()): string {
    return composePrompt(config, role, environmentSection(config, variables), role === 'orchestrator' ? policySection(this.store.settings(), config) : undefined)
  }
  /** Returns skills to register in every Session: built-in Source skills (`feishu` and `slack` only when their bot is configured) followed by team skills. */
  skills(config: PromptConfig): [string, string][] {
    return [...this.bots.feishu() ? ['feishu'] : [], ...this.bots.slack() ? ['slack'] : [], 'github', ...Object.keys(config.skills)].map(name => [name, composeSkill(config, name)])
  }
  current(): PromptVersion {
    const config = this.store.config ? this.store.config.prompts() : this.memoryConfig
    const revision = this.store.config ? this.store.config.promptRevision() : this.memoryRevision
    return { revision, previousRevision: revision > 0 ? revision - 1 : null, savedAt: '', source: this.store.config ? 'config' : 'defaults', config }
  }
  /** Parse a configuration against the saved one and the size limit; see `validatePrompts`. */
  validate(value: unknown): PromptConfig { return validatePrompts(value, this.current().config.overrides ?? {}, this.maxChars()) }
  /**
   * The overrides of `config` whose built-in part changed since the team edited it, by the `base` they were edited from,
   * and those of a part this version no longer has.
   */
  defaultChanged(config: PromptConfig): DefaultChange[] {
    return Object.entries(config.overrides ?? {}).flatMap(([part, { base }]): DefaultChange[] => {
      const now = builtInPart(part)
      if (!now) return [{ part, ...base === undefined ? {} : { base }, removed: true as const }]
      if (base === undefined || base === builtInBase(now.text)) return []
      return [{ part, base }]
    })
  }
  preview(value: unknown) {
    const config = this.validate(value)
    const environment = environmentSection(config, this.environment()), policy = policySection(this.store.settings(), config)
    return { orchestrator: composePrompt(config, 'orchestrator', environment, policy), worker: composePrompt(config, 'worker', environment),
      parts: { orchestrator: promptParts(config, 'orchestrator', environment, policy), worker: promptParts(config, 'worker', environment) },
      skills: Object.fromEntries(this.skills(config)), scope: 'Team sections, skills, and overrides of built-in parts, which follow their built-in text until overridden. Workers additionally inherit the host prompt and repository AGENTS.md. Prompt text changes what the agents are told, not what dsh-superagent allows: tool permissions, the gate and account wrappers stay.' }
  }
  /**
   * Save a configuration edited from `baseRevision`.
   * @param effects - Records what the save causes, in its transaction; when it fails, nothing is saved.
   */
  save(value: unknown, baseRevision: number, source: SettingsOrigin, effects: (revision: number) => void = () => {}): PromptVersion {
    if (this.readOnly()) throw new UserError('configReadOnly')
    if (source !== 'panel') throw new UserError('panelOnlyPrompts')
    const previous = this.current()
    if (previous.revision !== baseRevision) throw new PromptConflict(`Prompt version changed to ${previous.revision}; compare the latest version before saving`)
    const config = this.validate(value)
    const revision = previous.revision + 1
    const { config: files } = this.store
    if (files) files.savePrompts(config, record => { this.store.atomic(() => { record(); effects(revision) }) })
    else {
      this.store.atomic(() => { effects(revision) })
      this.memoryRevision = revision
      this.memoryConfig = config
    }
    return { revision, previousRevision: previous.revision, savedAt: new Date().toISOString(), source, config }
  }
}
/** Save a new prompt revision and notify the main Session when the change originated outside its own tool call. */
export async function savePrompts(host: { prompts: Pick<Prompts, 'save'>; sessions: Pick<Sessions, 'notify' | 'delivery'> },
  config: unknown, baseRevision: number, origin: SettingsOrigin) {
  const version = host.prompts.save(config, baseRevision, origin, revision => {
    if (origin !== 'tool') host.sessions.notify(...promptsNotice(revision))
  })
  return { revision: version.revision, effect: 'next-request' as const, context_delivery: await host.sessions.delivery('prompts') }
}
