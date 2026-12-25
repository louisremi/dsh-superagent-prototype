# Changelog

All notable changes in this fork (`augmented` branch, diverged from upstream `main`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Releases use the `v<upstream>-augmented.<n>` tag convention so fork releases stay distinct from upstream `main` while leaving `package.json` at upstream's version.

## [Unreleased]

### Changed

- **File-backed YAML/Markdown configuration folder and read-only mode:** Runtime settings (`eval.yaml`, `executor.yaml`, `policy.yaml`, `sources/<id>.yaml`) and prompts (`prompts/communication.md`, `prompts/scope.md`, `prompts/delivery.md`, `prompts/skills/<name>.md` and `prompts/overrides/<part>.md`, each only for text that differs from the built-in one) now live in a dedicated config folder (`src/app/config-store.ts`) instead of SQLite history snapshots. Operational `paused` state stays in SQLite (`KV.runtime.paused`), and machine limits stay in `cordis.patch.yml`. Configure the folder with `configDir` (`cordis.patch.yml`) or `DSH_SUPERAGENT_CONFIG_DIR` (defaulting to `<stateDir>/config`), and disable UI/tool/policy-sync edits for git-versioned setups with `configReadOnly: true` or `DSH_SUPERAGENT_CONFIG_READONLY=true` (read-only mode also activates automatically if `configDir` or a config file in it is not writable, while operational pause/resume stays enabled). `dsh-superagent` loads the config folder strictly at startup without auto-writing missing files or taking an empty settings file for defaults; panel edits write files atomically and apply live when writable, and disk edits apply on restart, when open Tickets and the main Session are told of them as for a panel save. Revisions survive restarts, so a page opened before one cannot save over newer settings, and a save or Policy sync over a file edited since startup is refused until `dsh-superagent` restarts, and so is a save or **Check again** that would restart it into a folder that does not load. A save whose effects cannot be recorded changes nothing. An override file that names no built-in part is unused, logged at startup, and kept over saves; one that lacks a placeholder of its template is used as it is and logged, and prompt saves are refused until it has it. A team section without a file follows the built-in text, in later versions too; a save or `seed.js` writes its file only when it differs. Startup no longer adds the fork's Policy rules to an existing Policy: add rules of later versions yourself. Agents read only the current prompts (`prompts/current`), and start a read again when a save interrupts it. A Ticket shows whether the Policy version it was accepted under is still the current one, instead of linking to it. Config files may be symlinks, which saves write through, and new files are readable by their owner only (`0600`, folders `0700`). SQLite settings/prompt history and its panel UI (`ConfigHistory`, Prompts `History` tab, `GET policy/history`) were removed in favor of git history. `src/seed.ts` now writes YAML/Markdown config files (`--write`), scaffolds fresh defaults including `pr-review` + `observePulls` (`--init <config-dir>`), and migrates legacy SQLite settings and prompts without deleting legacy KV rows (`--export <db-path> [--config-dir <dir>]`). These refuse a folder that already holds config files, write nothing if the result would not load, and overwrite under `--force`, when `--export` also deletes the skills, overrides and Sources the database does not have and lists them. Upgrading: before starting this version against an existing `orchestrator.sqlite`, run `node lib/seed.js --export <stateDir>/orchestrator.sqlite` (or pass `--config-dir <dir>`) to export your existing settings and prompts into the config folder, as the user `dsh-superagent` runs as and with the service stopped (see Upgrade in `docs/006-deployment.md`); a paused deployment stays paused. What an update changes, what to review after one and how to roll back are described there too ([#20](https://github.com/louisremi/dsh-superagent-prototype/issues/20), [#22](https://github.com/louisremi/dsh-superagent-prototype/pull/22), [`b22cb24`](https://github.com/louisremi/dsh-superagent-prototype/commit/b22cb24), [`aecde30`](https://github.com/louisremi/dsh-superagent-prototype/commit/aecde30), [`c0e9bc0`](https://github.com/louisremi/dsh-superagent-prototype/commit/c0e9bc0), [`889723f`](https://github.com/louisremi/dsh-superagent-prototype/commit/889723f), [`4569038`](https://github.com/louisremi/dsh-superagent-prototype/commit/4569038), [`1122414`](https://github.com/louisremi/dsh-superagent-prototype/commit/1122414)).

### Fixed

- **Main Session model catalog:** `orchestrator_read` for `models` and `models/<provider>` (`src/app/resources.ts`) failed on DSH 0.2.3 and later, where `sessionController.modelCatalog()` is gone. It now reads `modelController.catalog()`, as `GET /orchestrator/api/models` does ([#27](https://github.com/louisremi/dsh-superagent-prototype/issues/27), [#30](https://github.com/louisremi/dsh-superagent-prototype/pull/30), [`659e5de`](https://github.com/louisremi/dsh-superagent-prototype/commit/659e5de), [`c68b1a2`](https://github.com/louisremi/dsh-superagent-prototype/commit/c68b1a2)).

### Build & Compatibility

- **DSH 0.4 required, DSH 0.2 and 0.3 no longer supported:** `engines.dsh` in `package.json` is now `^0.4.0-alpha.1`, and the `@deepseek-ai/*` peer and dev dependencies moved to the 0.4 releases, with `@deepseek-ai/dsh-api-settings-controller` new among them. Upgrading: install DSH `0.4.0-alpha.1` or later 0.4 (`npm install -g @deepseek-ai/dsh@0.4.0-alpha.1`) together with this version; stay on `v0.1.0-augmented.6` to keep an older DSH. On DSH 0.4, `dsh-superagent` stops a worker's subagents with `interrupt` and waits with `waitForTreeWork` (`src/executor/background.ts`), reads worker transcripts from `sessionPersistence` (`src/app/resources.ts`), and sets per-role models with `agent.model.select()` (`src/app/role-models.ts`). The management API relies on DSH to authenticate requests and answers only the owner; its own login check through the `connection` service was removed (`src/app/http.ts`) ([#30](https://github.com/louisremi/dsh-superagent-prototype/pull/30), [`659e5de`](https://github.com/louisremi/dsh-superagent-prototype/commit/659e5de), [`c68b1a2`](https://github.com/louisremi/dsh-superagent-prototype/commit/c68b1a2)).

## [v0.1.0-augmented.6] - 2026-12-17

### Fixed

- **Worker `job_output(wait: true)` busy-polling:** Workers no longer loop on `job_output(wait: true)` against the `dsh-superagent-worker` preset's 5-second `maxWaitTimeoutMs` cap (`cordis.patch.yml`). A worker-side tool guard in `src/app/sessions.ts` now refuses every `job_output(wait: true)` call, whatever its `timeout_ms`, since even short waits repeated against a running job make the same loop; its message tells the worker to read output with `job_output` without `wait`, or end its turn so completion wakes it (spawned subagents may still wait, as their jobs are killed on turn end). `prompts/work.md` now documents the 5-second `bash` cap and the refused `job_output(wait: true)` (overriding the generic `tool:jobs` instruction), tells workers to end their turn rather than poll while waiting on background jobs (noting the 30-minute idle limit), and reminds them not to run `gh pr checks --watch` on bound ticket PRs since the host delivers CI updates directly. Upgrading: no action required unless your deployment overrode the `runtime/work` prompt part in the panel ([#17](https://github.com/louisremi/dsh-superagent-prototype/issues/17), [#18](https://github.com/louisremi/dsh-superagent-prototype/pull/18), [`fa82239`](https://github.com/louisremi/dsh-superagent-prototype/commit/fa82239), [`a547f71`](https://github.com/louisremi/dsh-superagent-prototype/commit/a547f71)).

## [v0.1.0-augmented.5] - 2026-12-17

### Added

- **Contributor instructions (`AGENTS.md`):** Rules for people and coding agents. Changes reach `augmented` only through pull requests, every pull request adds its own entry to this changelog, and every release moves `[Unreleased]` into a dated, tagged version ([#13](https://github.com/louisremi/dsh-superagent-prototype/pull/13), [`ecee204`](https://github.com/louisremi/dsh-superagent-prototype/commit/ecee204)).

### Changed

- **Default ticket branch prefix (`superagent/`):** Declarative first-start seeding (`src/seed.ts`, `defaultPrepareCommand`) and the deployment/setup guides now use the `superagent/` branch prefix (`DEFAULT_BRANCH_PREFIX`) instead of `agent/`, avoiding Git `directory file conflict` rejections on repositories that already have a branch named `agent` (louisremi/dsh-software-factory#366). PR-to-ticket matching still keys off the branch's last path segment, so existing `agent/*` branches keep working and existing databases are not changed ([#15](https://github.com/louisremi/dsh-superagent-prototype/pull/15), [`97a6e62`](https://github.com/louisremi/dsh-superagent-prototype/commit/97a6e62)).

### Fixed

- **Mentions announced by a late GitHub notification:** A comment that mentions the agent was lost when GitHub showed its notification more than about 5 s after the comment and a poll round started in between. The next round's cursor (round start − 5 s) was then already past the comment, and nothing read it again. The comments of a notified Issue or PR are now read from 10 minutes before the notification's `updated_at`; stable Trigger IDs make the overlap a no-op. An Issue or PR body opened in that window is taken in only while nothing has changed it since it was opened (`updated_at` equal to `created_at`), so a mention added by a later edit is still never credited to the author ([#10](https://github.com/louisremi/dsh-superagent-prototype/issues/10), [#11](https://github.com/louisremi/dsh-superagent-prototype/pull/11), [`9cd560d`](https://github.com/louisremi/dsh-superagent-prototype/commit/9cd560d)).

### Security

- **Follow-ups need an allowed sender:** A person's message on a Thread now reaches a live Ticket, resumes an ended Ticket, or attaches to a Ticket only when its sender is on the Source's allowed list (including `login:id` pinning), or when the admission table explicitly admits unlisted senders who address the agent. Unlisted commenters on a Thread with Tickets are governed by the admission table (`ignore` by default) in every accept mode. Explicit follow-up mandates are checked again against the allowed list, so removing or pinning an account revokes them. Bot and CI messages still reach live Tickets as context. Executor messages carry the sender's numeric id and whether the sender is allowed ([#8](https://github.com/louisremi/dsh-superagent-prototype/issues/8), [#9](https://github.com/louisremi/dsh-superagent-prototype/pull/9), [`d15cb8b`](https://github.com/louisremi/dsh-superagent-prototype/commit/d15cb8b)).
- **Main Session restricted:** The main Session and the `dsh-superagent-router` preset no longer have shell, job or filesystem tools, and only worker Sessions get `danger-full-access`. Changes to the allowed list, bots, admission table and rules, to `eval.mode`, and persistent prompt saves are accepted only from the panel; tools can still preview prompts. Upgrading: keep the `cordis.patch.yml` from this release, since it changes the router preset ([#9](https://github.com/louisremi/dsh-superagent-prototype/pull/9), [`d15cb8b`](https://github.com/louisremi/dsh-superagent-prototype/commit/d15cb8b)).
- **Links and trusted origins:** Feishu message links and the panel's links accept only `http(s)` URLs. A bare host in `DSH_SUPERAGENT_TRUSTED_HOSTS` now matches only an `https://` `Origin`. Upgrading: a proxy served over plain HTTP must be listed with an explicit `http://` prefix ([#9](https://github.com/louisremi/dsh-superagent-prototype/pull/9), [`d15cb8b`](https://github.com/louisremi/dsh-superagent-prototype/commit/d15cb8b)).

### Build & Compatibility

- **Pull request checks:** GitHub Actions now run `pnpm check` (typecheck, tests, build) on Node 24 for every pull request to `augmented` and every push to it (`check`). A second check (`changelog`) fails a pull request that does not change `CHANGELOG.md`, unless it carries the `no-changelog` label. Both are required to merge into `augmented`, which accepts changes only through pull requests merged with a merge commit; `main` accepts no updates ([#14](https://github.com/louisremi/dsh-superagent-prototype/pull/14), [`2426e11`](https://github.com/louisremi/dsh-superagent-prototype/commit/2426e11)).

## [v0.1.0-augmented.4] - 2026-12-15

### Added

- **Pinned GitHub accounts (`login:id`):** A GitHub allowed-list entry (the panel's Policy tab, `policy.sources.github.allowed`, `DSH_SUPERAGENT_GITHUB_ALLOWED`, seed files) may be written `login:id` with the account's numeric GitHub id. It then admits only that login with that id, so a released or renamed login cannot inherit it; unpinned entries still match by login alone, case-insensitively. GitHub actors now carry the numeric id (`ActorRef.uid`); a request stored without one never matches a pinned entry (fails closed). The numeric id must be a positive integer without leading zeros, and the list refuses two entries for the same login (pinned or not), so the service does not start with such a list ([#7](https://github.com/louisremi/dsh-superagent-prototype/pull/7), [`f4b03fb`](https://github.com/louisremi/dsh-superagent-prototype/commit/f4b03fb), [`da65d61`](https://github.com/louisremi/dsh-superagent-prototype/commit/da65d61)).

## [v0.1.0-augmented.3] - 2026-12-14

### Changed

- **Ticket directories under the workspace:** Declarative first-start seeding (`src/seed.ts`) now sets the Execution settings' ticket directory root to `/workspace/.superagent-tickets` (beside the repository checkout) instead of leaving the plugin's default `<stateDir>/work`, which lies in the Harness home. A Docker daemon attached to the container mounts only the workspace, so `docker run -v <ticket dir>` mounted nothing and a ticket worktree could not be used in a container (louisremi/deepseek-harness-docker-augmented#341). New `DSH_SUPERAGENT_TICKET_ROOT` (absolute path) chooses another root; the seed file's `executor.directory` still wins over the default, and an empty value keeps `<stateDir>/work`. Existing databases are not changed ([#6](https://github.com/louisremi/dsh-superagent-prototype/pull/6), [`a1855f3`](https://github.com/louisremi/dsh-superagent-prototype/commit/a1855f3)).

## [v0.1.0-augmented.2] - 2026-12-12

### Fixed

- **Seed `observePulls` alongside the `pr-review` rule:** Automatically enable `observePulls: true` on the GitHub Source whenever the fork's `pr-review` rule is seeded (in both declarative first-start seeding and runtime seeding of existing deployments) and advance the `source:github` block revision so stale panel saves cannot overwrite it. Explicit `observePulls` values from seed files, `DSH_SUPERAGENT_GITHUB_OBSERVE_PULLS`, or later panel edits are preserved, and seed files that override `policy.rules` are left untouched. Also typed `FORK_RULE_GITHUB_CONFIG` as `Partial<GithubConfig>` and expanded test coverage ([#4](https://github.com/louisremi/dsh-superagent-prototype/pull/4), [`0c9bde4`](https://github.com/louisremi/dsh-superagent-prototype/commit/0c9bde4), [`a42b918`](https://github.com/louisremi/dsh-superagent-prototype/commit/a42b918)).

### Build & Compatibility

- **DSH 0.3.0 support:** Widen `engines.dsh` in `package.json` to include `^0.3.0-alpha.1` so `dsh-superagent` loads on DSH 0.3.0 prereleases and releases ([#5](https://github.com/louisremi/dsh-superagent-prototype/pull/5), [`086187e`](https://github.com/louisremi/dsh-superagent-prototype/commit/086187e)).

## [v0.1.0-augmented.1] - 2026-12-12

Initial tagged release of the `augmented` fork, summarizing all changes since upstream `main` (`8c32a9d`).

### Added

- **Declarative first-start seeding (`src/seed.ts`, `./seed` export & CLI):** Seed `orchestrator.sqlite` on first start from `DSH_SUPERAGENT_*` environment variables and an optional JSON seed file, reusing the plugin's own Zod schemas (`Store`, `SourceRegistry`, `Policy`, `Eval`, `Executor`, `Prompts`) so seeded databases match panel saves and fail closed on invalid configuration ([`fa40465`](https://github.com/louisremi/dsh-superagent-prototype/commit/fa40465)).
- **OpenCodeReview PR-review policy rule (`src/fork-rules.ts`):** Seed a `pr-review` rule once on plugin startup so new pull requests receive a GitHub `COMMENT` review built from `ocr delegate` file selection and rules, while preserving later edits or deletions made in the panel ([#1](https://github.com/louisremi/dsh-superagent-prototype/pull/1), [`8893d56`](https://github.com/louisremi/dsh-superagent-prototype/commit/8893d56)).
- **Automatic issue closing in agent PRs:** Append `Closes #<issue>` to an agent pull request's description when its ticket originated from a GitHub Issue, leaving descriptions untouched if they already close the issue or mark the PR as partial (`Refs #n` / `Part of #n`) ([`2c2dcff`](https://github.com/louisremi/dsh-superagent-prototype/commit/2c2dcff)).
- **Container-published loopback port support (`DSH_SUPERAGENT_PUBLIC_PORT`):** Accept panel API requests whose `Host` header uses a container-published loopback port, combined with `DSH_SUPERAGENT_TRUSTED_HOSTS` in `sameOrigin()` and documented in [docs/006-deployment.md](docs/006-deployment.md) ([`b2526e9`](https://github.com/louisremi/dsh-superagent-prototype/commit/b2526e9)).

### Fixed

- **Management API owner authentication:** Require the DSH `owner` principal (on DSH 0.2.3+) or verify the login cookie through the connection service on older hosts instead of relying solely on same-origin headers, returning `503` when neither check is available ([`256374b`](https://github.com/louisremi/dsh-superagent-prototype/commit/256374b)).
- **Trusted proxy hosts (`DSH_SUPERAGENT_TRUSTED_HOSTS`):** Accept panel API requests arriving through configured reverse-proxy hostnames ([`a4a1f5d`](https://github.com/louisremi/dsh-superagent-prototype/commit/a4a1f5d)).
- **DSH 0.2.3 runtime compatibility:** Support DSH 0.2.3's `modelController.catalog()` API and register the default workspace at runtime ([`bb6175a`](https://github.com/louisremi/dsh-superagent-prototype/commit/bb6175a)).
- **Seeding edge cases:** Lexically normalize explicit repository directories (`DSH_SUPERAGENT_REPO_DIR` / `workspace.directory`) with `path.resolve`, and apply custom `DSH_SUPERAGENT_DISCLOSURE_LINE` values through a replacer function so `$&`, `$$`, and other replacement patterns stay literal ([#3](https://github.com/louisremi/dsh-superagent-prototype/pull/3), [`a81c6e3`](https://github.com/louisremi/dsh-superagent-prototype/commit/a81c6e3)).
- **Feishu consumer test race:** Assert that the malformed-line error report was emitted rather than racing `stdout` events against `stderr` readiness ([`95a1246`](https://github.com/louisremi/dsh-superagent-prototype/commit/95a1246)).

### Build & Compatibility

- **DSH 0.2.2 and 0.2.3 prerelease support:** Widen `engines.dsh` in `package.json` to `^0.2.1-alpha.2 || ^0.2.2-alpha.2 || ^0.2.3-alpha.1` so the plugin loads without version exemptions on newer DSH prereleases ([`7cad13d`](https://github.com/louisremi/dsh-superagent-prototype/commit/7cad13d)).
- **Corepack pnpm verification:** Pin `packageManager` in `package.json` to `pnpm@11.7.0` with its `+sha512` integrity hash so Corepack verifies downloads during container builds ([`c4bad78`](https://github.com/louisremi/dsh-superagent-prototype/commit/c4bad78)).

[Unreleased]: https://github.com/louisremi/dsh-superagent-prototype/compare/v0.1.0-augmented.6...augmented
[v0.1.0-augmented.6]: https://github.com/louisremi/dsh-superagent-prototype/compare/v0.1.0-augmented.5...v0.1.0-augmented.6
[v0.1.0-augmented.5]: https://github.com/louisremi/dsh-superagent-prototype/compare/v0.1.0-augmented.4...v0.1.0-augmented.5
[v0.1.0-augmented.4]: https://github.com/louisremi/dsh-superagent-prototype/compare/v0.1.0-augmented.3...v0.1.0-augmented.4
[v0.1.0-augmented.3]: https://github.com/louisremi/dsh-superagent-prototype/compare/v0.1.0-augmented.2...v0.1.0-augmented.3
[v0.1.0-augmented.2]: https://github.com/louisremi/dsh-superagent-prototype/compare/v0.1.0-augmented.1...v0.1.0-augmented.2
[v0.1.0-augmented.1]: https://github.com/louisremi/dsh-superagent-prototype/compare/main...v0.1.0-augmented.1
