# Instructions for contributors and coding agents

These rules apply to everyone who changes this repository, people and coding agents alike.

## Branches and pull requests

- Work happens on the `augmented` branch. `main` follows upstream and does not receive fork changes.
- Every change reaches `augmented` through a pull request with `augmented` as its base. Do not push to `augmented` or `main` directly, and that includes release commits.
- Create your branch without an upstream, then push it under its own name:

  ```sh
  git switch --no-track -c fix/short-name origin/augmented
  git push -u origin fix/short-name:refs/heads/fix/short-name
  ```

  A branch created from `origin/augmented` normally tracks it. With `push.default=upstream`, a plain `git push` then sends your commits to `augmented`, not to your branch.
- Before you open a pull request, run `pnpm check` (typecheck, tests, build). Name the issue it resolves in the description, for example `Fixes #10`.
- GitHub enforces these rules. The `augmented` ruleset accepts changes only through pull requests, and refuses force pushes, deletion and merge methods other than a merge commit. That keeps the commits linked in the changelog on `augmented`. A pull request merges only once two checks pass: `check` runs `pnpm check`, and `changelog` requires a change to `CHANGELOG.md`. `main` accepts no updates; to sync it from upstream, the repository owner turns its ruleset off for that push.

## Changelog on every pull request

Each pull request adds its own entry to [CHANGELOG.md](CHANGELOG.md), in the pull request itself and not later. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/):

- Add the entry under `## [Unreleased]`, in the section that fits, in this order: `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, `Security`, `Build & Compatibility`. Create the section if it does not exist yet.
- Write one bullet per change: a bold title, then what changed and why, as a user or operator of the fork sees it. Name the settings, environment variables and files involved. Say what someone upgrading has to do, if anything.
- End the bullet with links to the issue, the pull request and the commits that make the change:

  ```markdown
  - **Short title:** What changed and why ([#10](https://github.com/louisremi/dsh-superagent-prototype/issues/10), [#11](https://github.com/louisremi/dsh-superagent-prototype/pull/11), [`9cd560d`](https://github.com/louisremi/dsh-superagent-prototype/commit/9cd560d)).
  ```

  The pull request number exists only once the pull request is open, so add that link in a commit pushed right after you open it.
- If pull requests merged earlier are missing an entry, add theirs in a separate pull request. Don't mix them into an unrelated change.
- A change that no user or operator would notice, such as a test-only change or a CI tweak, can go without an entry. Label its pull request `no-changelog` so the `changelog` check passes.

## Changelog on every release

Releases are tagged `v<upstream version>-augmented.<n>`, for example `v0.1.0-augmented.5`. `package.json` keeps upstream's version.

1. Open a pull request named `docs: update CHANGELOG.md for v0.1.0-augmented.<n>` that:
   - renames `## [Unreleased]` to `## [v0.1.0-augmented.<n>] - YYYY-MM-DD`, using the release date, and adds a new empty `## [Unreleased]` above it;
   - updates the links at the bottom of the file: `[Unreleased]` compares the new tag with `augmented`, and the new version compares the previous tag with the new one.
2. Once it is merged, tag the merge commit and push the tag:

   ```sh
   git tag -a v0.1.0-augmented.<n> -m v0.1.0-augmented.<n> <merge commit>
   git push origin v0.1.0-augmented.<n>
   ```

3. Create the GitHub release from that tag. Its notes are that version's section of `CHANGELOG.md`, followed by a `**Full Changelog**` link that compares the previous tag with the new one.
