# 006 Deployment

Use this guide to install, configure and operate dsh-superagent. It covers accounts, startup checks, upgrades and troubleshooting, building on [001 Domain model](001-domain.md) through [005 Panel](005-panel.md).

## What runs

- **A dedicated DeepSeek Harness profile**, called `superagent` in this guide. Create it from the Web profile template. It loads the bundle and serves its panel on `127.0.0.1`. Keep it separate from the profile you work in: the plugin changes process-wide `PATH` and git settings, and its process needs independent restarts and upgrades.
- **An agent GitHub account.** The agent comments, pushes branches and opens pull requests as this account, through a GitHub CLI signed in only as that account.
- **Optional:** a Feishu bot, a Slack app, or both, for chat requests.

Plugin configuration holds the state directory and machine limits. Use the panel for everything else: Sources for the repository and accounts, Policy for allowed lists, and Execution for worker directories and commands.

### Permissions and isolation

The bundle defines `dsh-superagent-worker` for Executors and `dsh-superagent-router` for the main Session. They appear in the DeepSeek Harness preset list but are intended only for dsh-superagent. Do not select them for personal Sessions or disable their configuration rows. The application needs them to create and resume its Sessions.

Opening a blank managed Session in the Web UI can select the profile's default preset. dsh-superagent restores its role-specific preset before the first turn.

Worker sessions run with `danger-full-access` as the operator's OS user and read messages from subscribed Threads; the main Session does not receive `danger-full-access` and has no shell or filesystem tools. Account wrappers choose the agent's credentials by default; they do not isolate the process. A worker can execute programs by path and read the operator's home directory. For isolation, use a dedicated OS account containing only the agent's credentials.

## Prerequisites

- Node.js 22.19+ or 24+, pnpm, git 2.32+, Python 3.8+ and tmux
- GitHub CLI (`gh`) 2.48 or later. Source CLI fields must point to `gh` or `lark-cli` wrappers; the host relies on their subcommands and output formats.
- A repository on github.com; GitHub Enterprise Server is not supported. To create a checkout per Ticket, keep a local clone from which the prepare command can add worktrees. Install `git-lfs` if that repository uses Git LFS.
- A model provider configured for DeepSeek Harness. dsh-superagent uses the profile's default model unless the Eval or Execution settings name another.
- For Feishu: `lark-cli` (tested with 1.0.90) and a Feishu or Lark app with a bot
- For Slack: permission to install an app in the workspace. No CLI and no public address are needed.

## Accounts

### Agent GitHub account

1. Create a GitHub user account for the agent and give it write access to the repository. A GitHub App cannot be the agent, because dsh-superagent reads the account's notifications.
2. Give it a GitHub CLI that uses only its own credentials:

   ```sh
   mkdir -p ~/.local/bin
   cat > ~/.local/bin/gh-agent <<'EOF'
   #!/bin/sh
   GH_CONFIG_DIR="$HOME/.config/gh-agent" exec gh "$@"
   EOF
   chmod +x ~/.local/bin/gh-agent
   gh-agent auth login
   gh-agent api user --jq .login
   ```

   Sign in as the agent account; the last command prints its login. dsh-superagent reads the login the same way.

### Feishu bot (optional)

1. Create a self-built app with the bot capability. Grant it the permissions to receive message events, read and send chat messages, and read chat members, then publish the app version.
2. Give the bot its own `lark-cli` configuration, restricted to the bot identity, and a wrapper:

   ```sh
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config init --app-id <cli_…> --app-secret-stdin
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config strict-mode bot --global
   cat > ~/.local/bin/lark-bot <<'EOF'
   #!/bin/sh
   export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent"
   exec lark-cli "$@"
   EOF
   chmod +x ~/.local/bin/lark-bot
   ```

   The first command reads the app secret from standard input. Use a separate configuration directory: `lark-cli` allows one profile per app id, and your personal configuration may already contain a user login for that app.

   The host refuses a CLI that can act as a user. It reads the app id, Feishu/Lark brand and bot `open_id` from the bot configuration.

   Both configurations share the keychain entry for the app secret. To remove only the bot configuration, delete its directory; do not run `lark-cli config remove`, which would affect the shared secret.

### Slack app (optional)

1. At <https://api.slack.com/apps>, choose **Create New App**, then **From a manifest**, pick the workspace and paste:

   ```yaml
   display_information:
     name: superagent
   features:
     app_home:
       messages_tab_enabled: true
       messages_tab_read_only_enabled: false
     bot_user:
       display_name: superagent
       always_online: true
   oauth_config:
     scopes:
       bot:
         - channels:history
         - channels:read
         - chat:write
         - files:read
         - groups:history
         - groups:read
         - im:history
         - im:read
         - mpim:history
         - mpim:read
         - users:read
   settings:
     event_subscriptions:
       bot_events:
         - message.channels
         - message.groups
         - message.im
         - message.mpim
     socket_mode_enabled: true
     token_rotation_enabled: false
   ```

   Keep it an app of your own workspace: Slack limits apps distributed outside the Marketplace to one history read a minute.
2. Under **Basic Information**, create an app-level token with the scope `connections:write`. Under **Install App**, install the app and copy the **Bot User OAuth Token**.
3. Save each token in a file of its own, readable only by the user dsh-superagent runs as. Each command waits for you to paste the token and press Enter, then Ctrl-D:

   ```sh
   mkdir -p ~/.config/slack-superagent && chmod 700 ~/.config/slack-superagent
   (umask 077; cat > ~/.config/slack-superagent/bot-token)   # xoxb-…
   (umask 077; cat > ~/.config/slack-superagent/app-token)   # xapp-…
   ```

4. Invite the bot to each channel with `/invite @superagent`.

The settings hold only the paths. dsh-superagent reads the files on each use, so a renewed token needs no restart. It refuses a user token (`xoxp-…`), which would act as that person. Worker shells get `slack-bot`, which reads Slack and downloads files as the bot and posts nothing.

## Install

Run this block once, on a machine that has no `superagent` profile yet:

```sh
npm install -g @deepseek-ai/dsh@0.4.0-alpha.1
git clone <this repository> dsh-superagent && cd dsh-superagent
pnpm install && pnpm build
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

The pinned version above is public; other versions must satisfy `engines.dsh` in `package.json`.

The fourth command creates `~/.dsh/profiles/superagent` from the DeepSeek Harness Web template. The fifth installs this bundle. Set `DSH_HOME` to relocate the default `~/.dsh` directory.

Run the profile-creation command only for a new installation. If the profile already exists, that command replaces it and deletes its `cordis.patch.yml`, including machine configuration. Do not use it for upgrades.

## Machine configuration

Copy [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) to `~/.dsh/profiles/superagent/cordis.patch.yml`, replacing that file, and replace every `<placeholder>`. For Feishu or Slack, also enable the `dsh-superagent-feishu` or `dsh-superagent-slack` entry there. The `webserver` entry sets the panel's port.

| Key | Required | Meaning |
| --- | --- | --- |
| `stateDir` | yes | Absolute path: the database, the lock, the command shims in `worker-bin`, the agent's git configuration and, by default, the Ticket directories in `work` and default config folder `config`. Back it up before upgrades |
| `configDir` | no | Absolute path to the folder holding YAML settings (`eval.yaml`, `executor.yaml`, `policy.yaml`, `sources/*.yaml`) and Markdown prompts (`prompts/`, only for texts that differ from the built-in ones). Defaults to `<stateDir>/config`; overridden by `DSH_SUPERAGENT_CONFIG_DIR` |
| `configReadOnly` | no | Boolean (default `false`; overridden by `DSH_SUPERAGENT_CONFIG_READONLY`). Disables editing settings and prompts from the web panel, tools, and Policy sync so the folder can be versioned in Git. Also activates automatically if `configDir` is not writable |
| `promptMaxChars`, `admissionContextMaxPages`, `admissionContextTimeoutMs` | no | The largest saved prompt configuration, and how many Thread pages one assessment reads within what time |

Initialize a new config folder before first start with `node lib/seed.js --init <configDir>`, or migrate an existing pre-YAML `orchestrator.sqlite` database with `node lib/seed.js --export <stateDir>/orchestrator.sqlite [--config-dir <configDir>]`; `--write <db-path>` seeds both from a seed file and the environment. A deployment paused before the migration stays paused. Add `--keep-config` to `--write` when you supply the folder yourself, for example from a Git checkout mounted read-only: it checks the folder, leaves it as it is and creates only the database, unpaused unless `DSH_SUPERAGENT_PAUSED` or the seed file says otherwise. `node lib/seed.js --check <configDir>` checks a folder as startup does, for example in CI: it exits with 1 and names the file that would stop startup, and lists under `warnings` the overrides that startup only logs. Otherwise all three refuse a folder that already holds config files; `--force` overwrites the files they write. `--init` and `--write` keep the others; `--export` deletes the skills, overrides and Sources that the database does not have, added by hand or left from an earlier export, and lists them as `removed`. Files that are not configuration, such as a README, stay. They check that the result loads and otherwise leave the folder as it was. New files and folders are readable by their owner only (modes `0600` and `0700`), so run the command as the user `dsh-superagent` runs as; a file keeps its mode when it is rewritten.

`dsh-superagent` reads the config folder at startup and never auto-writes missing files. It does not start without `eval.yaml`, `executor.yaml`, `policy.yaml` and `sources/github.yaml`. Prompt files are optional: a team section or built-in part without one follows the built-in text (see [004 Prompts](004-prompts.md)), so a prompt file deleted by mistake does not stop startup. Editing files on disk takes effect on restart, and then has the effects of a save in the panel: open Tickets hear of a Policy change that bears on them, and the main Session of every changed block. Until that restart, a panel save or Policy sync that would overwrite an edited file is refused. So is a save or **Check again** that has to restart `dsh-superagent` while a file in the folder is invalid; the message names the file. Config files may be symlinks, for example into a Git checkout: saves write to the file a link names, and a link to a missing file stops startup. So does an empty settings file, which would otherwise pass for one that takes every default; write `{}` to mean that. If any config file or folder that holds one, linked ones included, is not writable, the whole configuration is read-only. In a container, mount the whole folder: a file mounted on its own cannot be replaced, so saves to it are refused.

After the first start, edit machine limits in **Settings → Deployment** or the DeepSeek Harness Plugin Manager. Changes apply without restart. `stateDir`, `configDir`, and `configReadOnly` cannot be changed there. Invalid values or unknown configuration keys prevent startup; the log identifies the key.

## Start and stop

```sh
scripts/dsh-superagent start
scripts/dsh-superagent status
```

`start` runs `dsh --profile superagent` in tmux session `dsh-superagent`, or `dsh-<profile>` for another profile. It waits up to one minute for the runtime to become ready or report a setup requirement. On a first run it prints the missing setup information. It refuses duplicate instances, including ones started outside this script.

`stop` and `restart` request graceful shutdown and wait up to five minutes for Executors. They never force-kill the process or touch other tmux sessions.

`status` prints process ids, health and setup problems. DeepSeek Harness asks for a login, so the script signs in with the URL that the service prints in its startup log. It cannot do that for a service started outside the script: `status` then exits 2 with a `login` entry under `errors`, and `stop` still works. Run `restart` when no Executor is in the middle of a turn to put the service under the script.

For a different profile or port, use `--profile` and `--url`, or set `DSH_SUPERAGENT_PROFILE` and `DSH_SUPERAGENT_URL`.

`status`, `start` and `restart` exit with one of four codes:

| Code | Meaning |
| --- | --- |
| 0 | The service runs normally |
| 1 | It does not run, runs twice, does not answer, or its runtime reports an error; a restart may fix it |
| 2 | It runs, but a part other than the runtime, such as a Source or a Policy sync (`sync:<source id>`), reports an error, which a restart does not fix; or the script cannot sign in to read its health (`login`) |
| 3 | It runs and waits for setup; a restart does not fix it |

A Source that is still starting counts as normal operation. So does a Feishu or Slack bot that setup could not check.

`status` returns failed parts and their details under `errors`, and setup requirements under `setup`. `start` and `restart` print those problems as lines; they exit 1 if the service never comes up. Only an intentional `stop` pauses automatic recovery.

Each profile stores logs and control files under `.artifacts/`:

- Startup logs: `dsh-superagent-<profile>-<date>-<time>-<pid>.log`, where the pid belongs to the script. The newest 20 are kept. They hold the login URL and are readable by their owner only.
- Control files: `control/profiles/<profile>/`, containing the stop marker, lock and process id.

Open the URL printed in the log, then choose **Superagent** in the sidebar.

### Hourly check

Create the hourly check in the DeepSeek Harness profile you normally use, not in `superagent`. It must keep running when the agent service is down. Ask an agent in that profile to create an hourly schedule using this prompt, with the checkout path filled in:

```text
Check dsh-superagent: run `scripts/dsh-superagent --profile superagent status` in <checkout>. Exit 0: do nothing and say nothing. Exit 2: do not restart; tell me each part under `errors` with its detail, unless you already told me about the same ones. Exit 3: do not restart; tell me what `setup` says setup needs, unless you already told me. If it reports manually_stopped: true, leave it stopped. Otherwise (exit 1) run `scripts/dsh-superagent --profile superagent --respect-stop restart`, which exits the same way: 0 means it recovered, so say nothing; 2 and 3 are reported as above; if it exits 1 or fails otherwise, read the newest .artifacts/dsh-superagent-superagent-*.log and the Troubleshooting section of docs/006-deployment.md, fix what you can, and tell me what was wrong and what you did.
```

`--respect-stop` preserves an intentional stop. Only `stop` writes the marker; `start` clears it. `restart` writes no marker, so the check can recover a restart whose shutdown timed out.

## Settings

Setup must succeed before polling or work starts. Overview lists missing requirements and links to their settings. A settings change runs setup again. If you fix something outside the application, such as CLI authentication, choose **Check again**.

1. **Sources.** Set the GitHub repository (`owner/name`) and agent CLI, for example `/home/me/.local/bin/gh-agent`. Requests normally arrive through the agent account's notifications. A new Issue or comment mentioning the account arrives on the next poll; adding a mention by editing an existing Issue body does not. Post a new comment instead. For Feishu, set the bot CLI, chats, each chat's receive-all or mentions-only mode, and whether to receive direct messages. For Slack, set the two token files, the channels and the same choices; messages sent while dsh-superagent was not connected are recovered in the listed channels, direct messages and subscribed threads, not in other channels. A channel you list again, or a Source you switch on again, starts from then, also in subscribed threads; to hold work without missing messages, pause processing instead.
2. **Policy.** The two example rules can be edited or removed. Under **On each Source**, add the GitHub accounts and Feishu or Slack users who may ask for work; until a list has someone, no request can become a Ticket. With Feishu or Slack, a chat or channel can be chosen to sync the list from, at startup and on **Sync now**. A Slack sync leaves out bots, deactivated users, guests and people from other organizations in shared channels. You can add a guest by hand, who then stays on the list while in the channel; so does a member who later becomes a guest, until you remove them.
3. **Execution.** The directory root and a prepare command. To give each Ticket a checkout of the repository:

   ```sh
   git -C /home/me/src/widgets fetch --no-tags "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" "${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
   git -C /home/me/src/widgets worktree add -b "superagent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
   ```

   List personal CLIs, such as one signed in to your own account, as blocked commands.

   Executors have their own changes reviewed before reporting `ready`, for at most **Self-review rounds per pull request** (`selfReviewRounds`, or `DSH_SUPERAGENT_MAX_SELF_REVIEW_ROUNDS` when seeding); 0 turns this off ([003 Execution](003-execution.md#self-review)). For this, install [OpenCodeReview](https://github.com/alibaba/open-code-review) and configure its model, then check it with `ocr llm test` as the user and in the environment Executors run in. GNU `timeout` (coreutils) must be there too, which macOS and Alpine do not include: without it, a review that runs past 30 minutes leaves its Ticket waiting. DeepSeek Harness removes variables that look like credentials from their shell, so the key must come from a file. The changed code and the text of the request go to that model's provider. A subagent on the Executor's model reviews the code files `ocr` leaves out, such as tests, and the whole change without a working `ocr`. An override of `runtime/work` replaces these instructions: take them over from the new default to get the review.
4. **Prompts.** Set the team sections: the GitHub disclosure line, review bots, the commit author and the auto-merge condition.

### Management API

The panel uses a local HTTP API that agents can also call. `SETUP.md` uses it to save settings, and the service script reads `GET state`.

Send requests to `http://127.0.0.1:<port>/orchestrator/api/` with `x-orchestrator-request: 1`, signed in to DeepSeek Harness as its owner (the panel's login cookie). The host must be `127.0.0.1:<port>` or `localhost:<port>`. Missing headers or an `Origin` from another site receive 403; a request without a valid login receives 401, and one from a signed-in principal other than the owner, such as a share viewer, receives 403.

Two environment variables of the dsh process admit other hosts, each with an `Origin` that matches it or none:

- `DSH_SUPERAGENT_PUBLIC_PORT`: the port a container publishes the Web server on, when it differs from `<port>` (for example `3082` for `-p 127.0.0.1:3082:3080`). It admits `127.0.0.1` and `localhost` on that port. A value that is not a port is ignored.
- `DSH_SUPERAGENT_TRUSTED_HOSTS`: comma-separated hosts a reverse proxy presents for the panel, such as `panel.example.ts.net`, with an `http://` or `https://` `Origin`.

API saves have the panel's permissions. They can change execution environment and setup account fields, unlike saves made through the main Session's tools.

Agents may rely on these routes and fields. The other routes in `src/app/api.ts` serve the panel and change with it.

| Request | Answer |
| --- | --- |
| `GET state` | What every page reads: `setup`, with `problem`, `feishuProblem` and `slackProblem`, each `null` or a setup problem with `place`, `code`, `values` and `detail`, and `accounts` once setup resolved them; `health`, an entry per part, below, with `state` (`starting`, `ready`, `paused` or `error`), `detail` and `at`; `load`, the Executor Sessions `running`, the Tickets `queued` and `maxWorkers`; `paused`; and `masterId` |
| `GET settings` | `blocks`: `policy`, `eval` and `executor`, each with its `value` and its `revision`; `sources`: the Source instances, each with `id`, `kind`, `installed`, its block's `value`, `{"enabled": …, "config": {…}}`, and `revision`, its kind's form, and its setup `problem` when it has one; `policyVersion`; and `environment`, the execution environment's `root` and `variables` |
| `GET sources` | Each Source's status: `state` (`missing`, `off`, `error`, `setup`, `starting`, `paused` or `ready`), the `health` of its parts, its setup `problem`, the last day's `stats`, the Triggers it `filtered` in that day, and the messages it `dropped` in that day, newest drop first, each with its `channel`, `preview`, `ticket` (`id` and `title`) when it was for one, its `thread` when the store has it, and `dropped.at` and `dropped.reason`, `channelGone` or `channelIgnored` |
| `PUT settings/<block>` with `{"value": …, "revision": n}` | Saves one block: `saved`, the block's new `revision`, `policy_changed` and `restarting`. `value` is the whole block, as `GET settings` holds it; a missing key takes its default |
| `POST executor/pause` with `{"paused": true}` or `false` | Pauses or resumes processing: `paused` |
| `POST setup/check` | Runs setup again by restarting dsh-superagent: `restarting: true`. Refused when setup has nothing to fix |
| `POST policy-sync/<source id>` | Syncs that Source's allowed list now: `policy`, the Source's part as saved |
| `GET prompts`, `PUT prompts` with `{"config", "baseRevision"}` | Reads the prompt configuration: `current`, with its `revision` and `config`, `defaults`, `sections`, the team sections in the order Sessions read them, `parts`, the built-in parts, each with its `key`, `text` and `base`, `skillName`, the pattern of a team skill's name, `builtin`, the names a team skill cannot take, and `skillPrefix`, which Sessions load a skill's name under. Or saves it: the new `revision` |
| `POST tickets/<id>/retry`, `POST tickets/<id>/stop` | Retries or stops a Ticket, as the panel does |

Health entries are grouped by responsibility:

| Entry | Reports |
| --- | --- |
| `runtime` | The application itself |
| `models` | Sessions waiting on a model-budget retry |
| `evals` | Unavailable Evals from the last hour with no later judgement or dismissal |
| `assessment`, `launch`, `delivery`, `relay`, `notice`, `reply` | Stored work described in [003 Execution](003-execution.md); delivery counts waiting work, while reply covers Channel messages |
| `worker` | Executor Session event handling; appears after its first failure |
| `github`, `feishu`, `history`, `slack`, `slack-history` | Source polling, events and history recovery; `history` is Feishu's |
| `sync:<source id>` | Allowed-list synchronization |

A refusal has a status and `error`, its English text:

- 400: an invalid value (`issues`, each with its `path`), a failed account check (`setup`), a fixed refusal (`code` and `values`), or a body that is not JSON or is too large.
- 401 and 403: see above; 503 when the host offers no way to check the login.
- 404: something that does not exist.
- 409: a stale revision.
- 500: anything else.

The blocks:

- `source:github`, `source:feishu`, `source:slack`: `{"enabled": true, "config": {…}}`. GitHub's config has `repository` and `cli`, and the switches `observeIssues`, `observePulls`, `observeComments` and `observeCi`, off by default, which receive every new Issue, new pull request and comment in the repository and the default branch's CI; Feishu's has `cli`, `chats` as `[{"chatId": "oc_…", "name": "…", "listen": "mentions"}]` (or `"all"`), `directMessages`, and `otherChats` as `"none"` or `"mentions"`; Slack's has `botTokenFile` and `appTokenFile`, both absolute paths, `channels` as `[{"channelId": "C…", "name": "…", "listen": "mentions"}]` (or `"all"`), `directMessages`, `otherChannels` as `"none"` or `"mentions"`, and `readPageSize`. Seeding the fork's `pr-review` rule also turns `observePulls` on, because a newly opened pull request reaches the Source only through that switch. A declarative seed keeps an explicit `observePulls` from the seed file or environment, and a seed file that supplies its own `policy.rules` replaces the fork rules.
- `policy`: `{"rules": […], "sources": {"github": {"allowed": [{"id": "<login>"}], "bots": [{"id": "dependabot[bot]"}]}, "feishu": {"allowed": [{"id": "ou_…", "name": "…"}], "syncChat": "oc_…", "admission": {"oc_…": {"unlistedAddressed": "explicit"}}}}}`. Slack's part has `allowed` with member ids (`U…`), `syncChannel`, `bots` and `admission`. A GitHub `id` is a login, or `login:id` (for example `alice:123456`, the numeric account id from `gh api users/alice --jq .id`) to pin the account: a renamed or re-registered login then no longer matches, and an entry whose login and id do not both match fails closed. Request records stored before ids were recorded do not match a pinned entry. `bots` lists the bots whose messages may become inferred candidates. An `admission` row is keyed by chat or channel id, `other` or `direct` for Feishu and Slack, and by `issues`, `pulls`, `comments` or `ci` for GitHub; an unset cell takes its default (see [002 Authorization](002-authorization.md)).
- `eval`: `mode`, `timeoutSeconds` and `model`.
- `executor`: `model`, `maxWorkers`, `selfReviewRounds` (0 to 5, default 3; 0 turns the self-review off), `directory`, `prepare` and `blockedCommands`. The processing pause is a setting of its own, `paused`, which `POST executor/pause` sets.

Changing a repository, CLI or token file runs the corresponding setup check first. A failed check returns 400 with details in `setup`. A successful account change, or any save while setup is pending, returns `restarting: true`. The API is temporarily unavailable while the application restarts.

```sh
api=http://127.0.0.1:3082/orchestrator/api
rev=$(curl -s -H 'x-orchestrator-request: 1' $api/settings | jq '.sources[] | select(.id == "github") | .revision')
curl -s -X PUT -H 'x-orchestrator-request: 1' -H 'content-type: application/json' $api/settings/source:github \
  -d "{\"value\": {\"enabled\": true, \"config\": {\"repository\": \"acme/widgets\", \"cli\": \"$HOME/.local/bin/gh-agent\"}}, \"revision\": $rev}"
```

## Setup checks

Setup uses the DeepSeek Harness subprocess service, as worker shells do. It removes environment variables whose names contain KEY, PASSWORD, SECRET or TOKEN.

Setup verifies the GitHub repository and the agent's push access, writes the worker environment, and checks that git uses only the agent credentials for github.com. A Feishu or Slack setup failure disables only that Source. While Slack cannot be reached, setup goes on with the bot it found before by the same token, and the Source connects once Slack answers.

The process environment that setup writes:

- **Command shims** in `<stateDir>/worker-bin`, first on `PATH`: `gh` runs the agent's CLI; `lark-cli` runs the bot's CLI; `slack-bot` reads Slack with the bot token file; blocked commands fail. A shim removes its own directory from `PATH` before it runs its target.
- **git configuration** in `<stateDir>/worker-gitconfig`: replaces the operator's global and system git configuration. It selects the agent CLI as the github.com credential helper, rewrites GitHub SSH addresses to HTTPS and defines Git LFS filters. Personal git settings such as an HTTP proxy do not apply. No commit identity is set here, git never prompts for credentials, and `GH_TOKEN` and `GITHUB_TOKEN` are removed.

A file in `worker-bin` or `worker-gitconfig` that dsh-superagent did not write stops setup. A Ticket directory inside a git repository whose own configuration adds credentials fails the Ticket.

## Try it

From an allowed GitHub account, open an Issue or post a comment containing `@<agent login> <request>`. Within a polling interval (one minute by default), Overview should show a Ticket. The agent acknowledges the request, works in its own Session and directory, and delivers in the original conversation. For Feishu or Slack, mention the bot in a configured chat or channel.

## Upgrade

Read the entries of the new versions in `CHANGELOG.md` first: each says what someone upgrading has to do.

1. Wait until no Executor is in the middle of a turn, then run `scripts/dsh-superagent stop`.
2. Back up `<stateDir>/orchestrator.sqlite` and, if there is one, the config folder. Note the installed commit, `git rev-parse HEAD`, as `<old commit>`.
3. Run `git pull && pnpm install && pnpm build`.
4. Only when upgrading from `v0.1.0-augmented.6` or earlier, which kept settings and prompts in the database, export them to the config folder. Without it this version does not start, and `--init` would create default settings in their place. Run the command as the user `dsh-superagent` runs as, with the service still stopped:

   ```sh
   node lib/seed.js --export <stateDir>/orchestrator.sqlite --config-dir <configDir>
   ```

   `<configDir>` is `<stateDir>/config` unless `configDir` or `DSH_SUPERAGENT_CONFIG_DIR` names another folder. If the earlier version ran again after an export, export once more with `--force`: settings saved since are not in the folder. This replaces the folder's configuration with the database's, so first copy any edit you made there by hand.
5. Run `scripts/dsh-superagent start` and inspect its status.
6. Go through [After an update](#after-an-update).

### What an update changes

An update replaces the program and its built-in texts. It never writes to the config folder or to the profile's `cordis.patch.yml`: what a file there says stays in force, and what it leaves out follows the new version.

| What | On the first start of the new version |
| --- | --- |
| Tickets, Threads, Decisions, the pause | Kept in `orchestrator.sqlite`. A new database schema is migrated once, at start |
| Running Assignments | Ended by the stop, and replaced with new ones that carry a recovery note |
| A built-in prompt part or Source skill without an override | The new text |
| A built-in part the team overrides | The team's text. The panel marks the part **Default updated** when its default changed |
| A team section (`communication`, `scope`, `delivery`) without a file | The new text |
| A team section with a file | The team's text. Nothing tells when its default changed |
| Team skills | Unchanged |
| A setting that a YAML file names | The file's value, also when the default changed. The panel and `seed.js` write most settings out, defaults included |
| A setting that a YAML file leaves out, such as a new one | The new version's default |
| Policy rules | Those in `policy.yaml`. Rules a version adds or rewrites are not copied into it |

New prompt texts apply from the next model request of every Session, existing ones included. When the text of a team section changed, the main Session is told, and a panel page opened before the update cannot save over it: the page moves its draft onto the new text.

A team section can have a file though nobody edited it: before the config folder, saving any prompt saved all three sections, and `--export` writes those that differ from its version's defaults. To make a section follow the built-in text again, choose **Restore this section default** in the panel and save, or delete the file and restart.

### After an update

Most updates need nothing more than the steps above. Check these places, in this order:

| Look at | When | What to do |
| --- | --- | --- |
| `scripts/dsh-superagent status` | It exits with 1 and the log names a config file | The new version no longer accepts a key or value in it. Correct the file and start again |
| `scripts/dsh-superagent status` | It exits with 1 and the log names keys `dsh-superagent` does not use | Remove them from `cordis.patch.yml`; the message says where each value lives now |
| `scripts/dsh-superagent status` | It exits with 2 or 3 | See [Troubleshooting](#troubleshooting) |
| The log, `does not use the prompt override` | The new version has no part of that name, so agents no longer get that text | Move what still matters to another part, a team section or a skill, then delete the file and restart |
| The log, `The prompt override … lacks` | The part's template has a new placeholder, and agents are not told what belongs there | Add the placeholder to the file and restart, or edit the part in the panel. Until then, the panel refuses every prompt save |
| **Settings → Prompts**, **Default updated** | The default of a part the team overrides changed | Compare, then choose **Keep my text**, **Use the new default**, or edit. An old override can contradict new built-in instructions |
| **Settings → Prompts**, team sections marked **Changed** | Always, as nothing marks a new default there | Compare with the default under **Full prompt**, and take over what helps |
| `policy.yaml` and other settings | The changelog names a new rule or a changed default | Add it in the panel or the file |

To see every built-in text an update changed, whatever the team overrides, run this in the checkout:

```sh
git diff <old commit> HEAD -- prompts skills src/app/prompts.ts src/fork-rules.ts
```

When the config folder is read-only or kept in Git, make these changes in the files and restart `dsh-superagent`. An override written by hand is marked **Default updated** only if its file records the text it was based on: start it with the `base` that `GET prompts` lists for the part under `parts`, and set the new one after each review.

```md
---
base: <base of the part>
---
The team's text.
```

### Rollback

A database migrated by a newer version cannot be opened by an older one, and an older version may refuse settings that a newer one wrote. To go back, stop the service, restore the database and the config folder from the backup, then run `git checkout <old commit> && pnpm install && pnpm build` and start. What happened since the backup is lost. Before the next update, run `git switch augmented`, or the branch you follow. Versions up to `v0.1.0-augmented.6` do not read the config folder.

After upgrading DeepSeek Harness itself, restart the running instance so the panel loads matching artifacts.

### Agent presets

The worker preset moves shell commands to the background after 5 seconds, and the router preset omits shell, job, and filesystem tools. A Session cannot load without its preset. Keep the `dsh-superagent-worker` and `dsh-superagent-router` rows in `cordis.patch.yml` while their Sessions are in use; otherwise resume fails with `agent-preset/not-found`.

## Troubleshooting

Setup problems appear on the overview with a link to the fix, in the panel's language; the log and the API show the English text below.

| Symptom | Cause and fix |
| --- | --- |
| `The agent GitHub CLI is not set.` | Set the agent's CLI on the GitHub card |
| `The agent GitHub CLI was not found.` | Set the wrapper's absolute path, or a command name on `PATH` |
| `The agent GitHub CLI cannot read its account` | Sign the wrapper in with `auth login` |
| `@… cannot read …` or `@… cannot push to …` | Give the agent account write access to the repository |
| `The GitHub Source names no repository.` | Set the repository, `owner/name`, on the GitHub card |
| A Ticket fails with `The prepare command failed: …` | The output names the cause, such as a wrong clone path; fix the command, then retry the Ticket |
| `git does not read the github.com credential configuration dsh-superagent writes` | Install git 2.32 or later |
| A Ticket fails with `The git configuration of the repository in … sets …` | Remove the named credential or `http.*.extraheader` settings from the clone's `.git/config` |
| `… was not written by dsh-superagent` | Move the named file out of `<stateDir>/worker-bin` or `<stateDir>/worker-gitconfig`, or choose another `stateDir` |
| `The bot lark-cli allows user identities` | Point the Feishu Source at a bot-only configuration, as in Feishu bot above |
| `The bot lark-cli does not work.` or `The bot identity of app … is …` | Check the configuration's app id and secret |
| `The Feishu bot is not a member of the chat.` | Add the bot to the chat in the chat's settings; the next attempt succeeds |
| `The Slack token file … does not hold the token it should.` | Check that the file is readable, and that the bot token (`xoxb-…`) and the app-level token (`xapp-…`) are not swapped |
| `Slack could not be reached to check the bot token.` | Nothing, if the network comes back: setup checks again every minute, and restarts once to take the Slack Source in |
| `Slack refused the bot token.` | Reinstall the app and save its new bot token; the text ends with Slack's reason |
| `Slack opened no Socket Mode connection for the app-level token.` | Switch Socket Mode on, and create the app-level token with `connections:write` |
| `slack-history` reports `not_in_channel` or `channel_not_found` | Invite the bot to the channel; the next round recovers what it missed |
| `status` exits 2 | A part reports an error, which a restart does not fix: `errors` names each part, as listed under Management API, with its detail; each part clears its own entry once it works again |
| `status` exits 3 | Setup waits: `setup` says what is missing, and the overview links to the setting that fixes it |
| `status` exits 1 | The service does not run, runs twice, does not answer, or its runtime reports an error; the output and the newest log say which |
| `… timed out after 90 s`, `… was stopped by …`, `… exited with code …` or `… could not run: …` | A CLI failed without printing why; run the named program by hand as the operator's user to see its own message |
| `Configuration directory does not exist` (log) | After an upgrade, run the export step of Upgrade above; for a new deployment, run `node lib/seed.js --init <configDir>` |
| The panel says dsh-superagent is not answering | It is restarting, or did not start because of its configuration; the DeepSeek Harness log names the cause |
| `dsh-superagent configuration has keys it does not use` (log) | Remove the named keys; the message says where each value lives now |
| The log says the plugin is incompatible with the running dsh | Install a DeepSeek Harness version within the `engines.dsh` range |
| The panel shows "Failed to load plugins" after a DeepSeek Harness upgrade | Restart the running instance |
| Nothing happens after a mention | Check that the author is on the Source's allowed list, the Source is on, and processing is not paused. On GitHub, a mention added by editing an Issue's body is not received; mention the agent in a comment |
