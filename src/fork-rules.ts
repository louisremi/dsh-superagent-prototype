/**
 * Fork-only Policy rules (louisremi/dsh-superagent-prototype, branch `nasbrico`), kept in one module so upstream rebases touch
 * nothing else. `seedForkRules` adds each rule to an existing deployment once: a rule the operator later edits, disables or
 * deletes in the panel stays as they left it.
 */
import { policyVersion, type Rule } from './policy.ts'
import { family } from './kv.ts'
import type { Store } from './app/store.ts'

/** Marks a fork rule as already offered to this database, by rule id. */
const SEEDED = family<true>('fork-rule-seeded:')

export const PR_REVIEW_RULE: Rule = {
  id: 'pr-review',
  name: 'PR review',
  enabled: true,
  instruction: [
    'A pull request newly opened in the repository by a person on the allowed list: review it.',
    'For this rule, opening the PR is the requested work and its diff is the specified target, so no design decision is open;',
    'a review changes nothing in the repository, so it fits the ticket scope whatever the PR\'s size.',
    'Skip draft PRs and PRs whose description asks for no review.',
    'Accept silently, without an acknowledgement.',
    'Procedure: fetch the head with `git fetch origin pull/<n>/head` in the ticket directory;',
    'run OpenCodeReview in delegation mode with `ocr delegate preview --format json --from origin/<base> --to FETCH_HEAD`,',
    'then `ocr delegate rule --format json` with the same flags and the reviewable paths;',
    'review each diff with your own model against those rules and the repository AGENTS.md.',
    'Report concrete defects, risks and missing tests, not style the rules do not require.',
    'Post exactly one GitHub review with `gh api repos/$DSH_SUPERAGENT_GITHUB_REPOSITORY/pulls/<n>/reviews --method POST`,',
    'event COMMENT: a short summary body plus one inline comment per finding on its changed line, each with its reason;',
    'with no material finding, the body says so in one sentence.',
    'Never push, open a PR, approve, request changes, merge or enable auto-merge: the review is the whole deliverable.',
    'Then report dropped with the review URL in the summary, which closes the ticket without another message.',
    'A later comment on the PR resumes the ticket: review again, only the commits since your last review, when it asks for one;',
    'otherwise report dropped again without replying.',
  ].join(' '),
}

export const FORK_RULES: readonly Rule[] = [PR_REVIEW_RULE]

/**
 * Add each fork rule this database has not been offered yet to the current Policy, as one internal settings revision.
 * A rule whose id the operator already uses is left as it is and only marked as offered.
 * @returns the ids of the rules added.
 */
export function seedForkRules(store: Store, rules: readonly Rule[] = FORK_RULES): string[] {
  return store.atomic(() => {
    const pending = rules.filter(rule => !store.get(SEEDED(rule.id)))
    if (!pending.length) return []
    const settings = store.settings()
    const added = pending.filter(rule => !settings.policy.rules.some(existing => existing.id === rule.id))
    if (added.length) {
      const next = { ...settings, policy: { ...settings.policy, rules: [...settings.policy.rules, ...added] } }
      store.saveSettings(next, { source: 'internal', block: 'policy', policyVersion: policyVersion(next), policyChanged: true, notified: [] })
    }
    for (const rule of pending) store.set(SEEDED(rule.id), true)
    return added.map(rule => rule.id)
  })
}
