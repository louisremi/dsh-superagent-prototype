/**
 * Fork-only Policy rules (louisremi/dsh-superagent-prototype, branch `augmented`), kept in one module so upstream rebases
 * touch nothing else. Included when scaffolding or seeding a new config folder (`src/seed.ts`); startup never mutates
 * an existing config folder automatically.
 */
import type { Rule, Settings } from './policy.ts'
import type { GithubConfig } from './sources/github.ts'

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
 * GitHub Source switches that a fork rule needs to see what it governs, seeded together with the rule. A newly opened PR
 * reaches the Source only through the repository-wide `issues` stream, which `observePulls` turns on
 * (`src/sources/github.ts`), so `pr-review` without it only sees PRs that mention the agent
 * (louisremi/deepseek-harness-docker-augmented#307). This changes the Source's config only: whether the Source runs is
 * still the operator's setting.
 */
export const FORK_RULE_GITHUB_CONFIG: Readonly<Record<string, Readonly<Partial<GithubConfig>>>> = {
  [PR_REVIEW_RULE.id]: { observePulls: true },
}

/** Merge the GitHub switches required by `ruleIds` into `settings`; `ruleIds` not in the map change nothing. */
function withForkRuleGithubConfig(settings: Settings, ruleIds: Iterable<string>): Settings {
  const config: Record<string, unknown> = {}
  for (const id of ruleIds) Object.assign(config, FORK_RULE_GITHUB_CONFIG[id])
  const github = settings.sources.github
  const changed = Object.keys(config).some(field => github?.config[field] !== config[field])
  if (!github || !changed) return settings
  return { ...settings, sources: { ...settings.sources, github: { ...github, config: { ...github.config, ...config } } } }
}

/**
 * Add any fork rules not already present in `settings` along with the GitHub Source switches they require.
 * Used when scaffolding or seeding a fresh config folder (`src/seed.ts`).
 */
export function applyForkRules(settings: Settings, rules: readonly Rule[] = FORK_RULES): Settings {
  const added = rules.filter(rule => !settings.policy.rules.some(existing => existing.id === rule.id))
  if (!added.length) return settings
  return withForkRuleGithubConfig(
    { ...settings, policy: { ...settings.policy, rules: [...settings.policy.rules, ...added] } },
    added.map(rule => rule.id),
  )
}
