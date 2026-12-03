# Contributing

This repository is a hospital's telemedicine service, built on Jitsi Meet. The [README](README.md#contributing) gives the short version of the rules below; this file says how the work flows.

## Where the work happens

- The hospital's GitLab is the primary home of the code. Issues and merge requests are opened there.
- The GitHub repository is a public mirror of the same branches. It keeps the issues opened before the move to GitLab, which are cited as `GitHub #n`.
- Push each branch to both remotes. Because GitHub is public, check the new commits for secrets before pushing.

[docs/agents/issue-tracker.md](docs/agents/issue-tracker.md) describes how issues, labels and merge requests work on this GitLab, and [docs/agents/triage-labels.md](docs/agents/triage-labels.md) lists the triage labels.

## Before you change something

- Use the words defined in [GLOSSARY.md](GLOSSARY.md).
- Read the ADRs in [docs/adr/](docs/adr/) that cover the part you are changing. A change that goes against one needs a new ADR that supersedes or amends it.

## What a change must meet

- Commit messages and merge request titles follow [Conventional Commits](https://www.conventionalcommits.org) with a scope, for example `fix(coordinator): ...`.
- Code passes `npm run lint:ci` and `npm run tsc:ci` with no warnings, and `npm test` and `npm run typecheck` pass in each service (`coordinator/`, `recorder-bot/`, `video-player/`) that the change touches.
- No patient data goes in a commit, an issue, a merge request or a log you share.
- No secrets (passwords, tokens, private keys, webhook URLs) go in the repository. They belong in the CI/CD variables and in each deployment's `.env`.

[CLAUDE.md](CLAUDE.md) has the full list of commands and the code conventions.

## Changes to upstream Jitsi Meet

A bug or feature in Jitsi Meet itself, not in this fork's changes, belongs upstream: see the [Jitsi Handbook's contributing guide](https://jitsi.github.io/handbook/docs/dev-guide/dev-guide-contributing/).
