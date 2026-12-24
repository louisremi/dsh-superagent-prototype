/** Fork-only: applying the fork's Policy rules when scaffolding or seeding a fresh config folder. */
import { expect, it } from 'vitest'
import { FORK_RULES, PR_REVIEW_RULE, applyForkRules } from '../src/fork-rules.ts'
import { RuleSchema, SettingsSchema } from '../src/policy.ts'

it('defines valid rules', () => {
  for (const rule of FORK_RULES) expect(RuleSchema.parse(rule)).toEqual(rule)
})

it('appends the fork rules keeping existing rules and settings, and is idempotent', () => {
  const before = SettingsSchema.parse({ eval: { mode: 'auto' } })
  const after = applyForkRules(before)
  expect(after.policy.rules).toEqual([...before.policy.rules, PR_REVIEW_RULE])
  expect(after.eval).toEqual(before.eval)
  expect(applyForkRules(after)).toEqual(after)
})

it('does not replace an existing rule with the same id', () => {
  const edited = { ...PR_REVIEW_RULE, enabled: false, instruction: 'Mine.' }
  const before = SettingsSchema.parse({ policy: { rules: [edited] }, sources: { github: { enabled: false, config: { repository: 'acme/widgets' } } } })
  const after = applyForkRules(before)
  expect(after.policy.rules).toEqual([edited])
  expect(after.sources.github?.config.observePulls).toBeUndefined()
})

it('enables observePulls on an existing GitHub Source without enabling the Source itself', () => {
  for (const config of [{ repository: 'acme/widgets' }, { repository: 'acme/widgets', observePulls: false }]) {
    const before = SettingsSchema.parse({ sources: { github: { enabled: false, config } } })
    const after = applyForkRules(before)
    expect(after.policy.rules).toContainEqual(PR_REVIEW_RULE)
    expect(after.sources.github).toMatchObject({ enabled: false, config: { repository: 'acme/widgets', observePulls: true } })
  }
})

it('does not materialize an unconfigured GitHub Source to set its switch', () => {
  const before = SettingsSchema.parse({})
  const after = applyForkRules(before)
  expect(after.policy.rules).toContainEqual(PR_REVIEW_RULE)
  expect(after.sources.github).toBeUndefined()
})
