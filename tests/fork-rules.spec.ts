/** Fork-only: seeding the fork's Policy rules into a deployment once. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { FORK_RULES, PR_REVIEW_RULE, seedForkRules } from '../src/fork-rules.ts'
import { RuleSchema, SettingsSchema, policyVersion } from '../src/policy.ts'

const fresh = () => new Store(join(mkdtempSync(join(tmpdir(), 'fork-rules-')), 'orchestrator.sqlite'))

it('defines valid rules', () => {
  for (const rule of FORK_RULES) expect(RuleSchema.parse(rule)).toEqual(rule)
})

it('appends the rules to the existing Policy once, as a policy revision, keeping the other rules and settings', () => {
  const store = fresh()
  store.saveSettings(SettingsSchema.parse({ eval: { mode: 'auto' } }))
  const before = store.settings(), revision = store.blockRevision('policy')
  expect(seedForkRules(store)).toEqual(['pr-review'])
  const after = store.settings()
  expect(after.policy.rules).toEqual([...before.policy.rules, PR_REVIEW_RULE])
  expect(after.eval).toEqual(before.eval)
  expect(store.blockRevision('policy')).toBe(revision + 1)
  expect(store.settingsHistory(1)[0]).toMatchObject({ source: 'internal', block: 'policy', policyChanged: true, policyVersion: policyVersion(after) })
  expect(seedForkRules(store)).toEqual([])
  expect(store.blockRevision('policy')).toBe(revision + 1)
})

it('does not bring back a rule the operator deleted or replace one they edited', () => {
  const store = fresh()
  seedForkRules(store)
  const settings = store.settings()
  store.saveSettings({ ...settings, policy: { ...settings.policy, rules: settings.policy.rules.filter(rule => rule.id !== 'pr-review') } })
  expect(seedForkRules(store)).toEqual([])
  expect(store.settings().policy.rules.some(rule => rule.id === 'pr-review')).toBe(false)

  const other = fresh()
  const edited = { ...PR_REVIEW_RULE, enabled: false, instruction: 'Mine.' }
  other.saveSettings(SettingsSchema.parse({ policy: { rules: [edited] }, sources: { github: { enabled: false, config: { repository: 'acme/widgets' } } } }))
  const otherSourceRevision = other.blockRevision('source:github')
  expect(seedForkRules(other)).toEqual([])
  expect(other.settings().policy.rules).toEqual([edited])
  // The operator's own rule and switch stay as saved.
  expect(other.settings().sources.github?.config.observePulls).toBeUndefined()
  expect(other.blockRevision('source:github')).toBe(otherSourceRevision)
})

it('seeds the GitHub switch the PR review rule needs, and advances its block revision, without enabling the Source', () => {
  for (const config of [{ repository: 'acme/widgets' }, { repository: 'acme/widgets', observePulls: false }]) {
    const store = fresh()
    store.saveSettings(SettingsSchema.parse({ sources: { github: { enabled: false, config } } }))
    const sourceRevision = store.blockRevision('source:github')

    expect(seedForkRules(store)).toEqual(['pr-review'])
    expect(store.settings().policy.rules).toContainEqual(PR_REVIEW_RULE)
    expect(store.settings().sources.github).toMatchObject({ enabled: false, config: { repository: 'acme/widgets', observePulls: true } })
    expect(store.blockRevision('source:github')).toBe(sourceRevision + 1)

    // Turning the switch back off afterwards sticks across subsequent startups.
    const current = store.settings()
    store.saveSettings({
      ...current,
      sources: { ...current.sources, github: { ...current.sources.github!, config: { ...current.sources.github!.config, observePulls: false } } },
    })
    expect(seedForkRules(store)).toEqual([])
    expect(store.settings().sources.github?.config.observePulls).toBe(false)
    expect(store.blockRevision('source:github')).toBe(sourceRevision + 1)
  }
})

it('does not advance the GitHub block revision when observePulls is already enabled', () => {
  const store = fresh()
  store.saveSettings(SettingsSchema.parse({ sources: { github: { enabled: true, config: { repository: 'acme/widgets', observePulls: true } } } }))
  const sourceRevision = store.blockRevision('source:github')

  expect(seedForkRules(store)).toEqual(['pr-review'])
  expect(store.settings().sources.github?.config.observePulls).toBe(true)
  expect(store.blockRevision('source:github')).toBe(sourceRevision)
})

it('does not materialize an unconfigured GitHub Source to seed its switch', () => {
  const store = fresh()
  expect(seedForkRules(store)).toEqual(['pr-review'])
  expect(store.settings().sources.github).toBeUndefined()
})
