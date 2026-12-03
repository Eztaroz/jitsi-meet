# Telemedicine on Jitsi Meet

This fork of [Jitsi Meet](https://github.com/jitsi/jitsi-meet) runs a hospital's telemedicine service: video consultations between a patient and hospital staff, each recorded as evidence.

- Each patient has their own room, named after their hospital number (HN). The patient waits, is seen and finishes in that room, and is never moved out of it.
- Staff come to the patient. Each stage of an encounter (registration, intake, examination and so on) has a station, a team of staff who wait in their station's lounge and join each patient's room in turn.
- A coordinator steers a center's encounters from one screen: changes their stages, sets their doctors and moves staff between rooms.
- A hidden recorder bot records every consultation. While a patient waits, a video player plays a waiting video into their room.
- Participants use the web client only, in a desktop or mobile browser. Patients and staff join with a token (JWT) issued by the hospital's system.

The words above have exact meanings. They are defined in [GLOSSARY.md](GLOSSARY.md).

## How it fits together

| Part | Where | What it does |
|---|---|---|
| Web client | `react/`, `static/`, `css/` | Jitsi Meet's web client, changed for this service. It obeys move commands, and staff cannot end the meeting in a patient's room or kick or demote anyone there. |
| Prosody modules | [`resources/prosody-plugins/`](resources/prosody-plugins/) | `mod_coordinator_api` lets the coordinator service list rooms and move participants. `mod_muc_patient_never_moderator` keeps patients out of the moderator role. `mod_muc_require_move_support` refuses clients that cannot be moved. |
| Coordinator service | [`coordinator/`](coordinator/) | Encounters, stages, queues and moves, and the coordinator's screen. It reads today's appointments from the hospital information system (HIS), and gives each consultation and waiting video to a worker. |
| Recorder bot | [`recorder-bot/`](recorder-bot/README.md) | Records every consultation as an evidence recording: one file per track plus a timeline. |
| Video player | [`video-player/`](video-player/) | Plays a waiting video into a patient's room as a visible participant. |
| Production deployment | [`deploy/production/`](deploy/production/README.md) | The whole stack on one Docker host. The recorder bots and video players run as workers on their own VMs. |
| Pipeline | [`.gitlab-ci.yml`](.gitlab-ci.yml), [`deploy/pipeline/`](deploy/pipeline/) | Tests, builds the images, redeploys the workers after every build, and redeploys the central services at night. |

Each service has its own `deploy/README.md`, which lists its settings.

## What differs from upstream Jitsi Meet

- Peer-to-peer mode is off, so all media goes through the videobridge, where the recorder bot receives it ([ADR 0002](docs/adr/0002-disable-p2p.md)).
- Consultations are recorded by our own recorder bot, not by Jibri ([ADR 0001](docs/adr/0001-custom-recorder-bot-instead-of-jibri.md)).
- Breakout rooms are off. Participants change rooms only through moves issued by the server ([ADR 0007](docs/adr/0007-disable-breakout-rooms.md), [ADR 0008](docs/adr/0008-moves-through-a-prosody-module-and-coordinator-service.md)).
- The deployment supports the web client only. The mobile apps' code is still in the repo, but those apps are refused at join ([ADR 0010](docs/adr/0010-web-only-mobile-apps-refused.md)).

## Where to read next

- [GLOSSARY.md](GLOSSARY.md): the words this project uses, and the ones to avoid.
- [docs/adr/](docs/adr/): every design decision, with the reasons behind it. Read these before changing how a part behaves.
- [doc/project-overview.md](doc/project-overview.md): how the upstream Jitsi Meet codebase is laid out, boots and builds.
- [deploy/production/JWT-CONTRACT.md](deploy/production/JWT-CONTRACT.md): what the hospital's token issuer must put in a token.

## Development

The web client needs Node.js 24 or later. The coordinator service, recorder bot and video player need Node.js 22.18 or later.

```bash
npm install
make dev              # development server at https://localhost:8080/
npm run lint:ci       # ESLint, 0 warnings allowed
npm run tsc:ci        # TypeScript, web and native
```

Each service (`coordinator/`, `recorder-bot/`, `video-player/`) is a separate package, and nothing in it goes into the web bundle. From that package's directory:

```bash
npm install
npm test
npm run typecheck
```

The end-to-end specs for this service are in `tests/specs/coordinator/` and `tests/specs/recorderBot/`. They run against a local test deployment. See [coordinator/test-deployment/README.md](coordinator/test-deployment/README.md) and [recorder-bot/test-deployment/README.md](recorder-bot/test-deployment/README.md).

[CLAUDE.md](CLAUDE.md) has the full list of commands and the code conventions.

## Contributing

- The hospital's GitLab is the primary home of the code, and issues and merge requests live there. The GitHub repository is a public mirror of the same branches, and it keeps the issues opened before the move to GitLab.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org) with a scope, for example `fix(coordinator): ...`.
- Never put patient data in a commit, an issue or a log you share. Never commit secrets (passwords, tokens, private keys, webhook URLs). They belong in the CI/CD variables and in each deployment's `.env`.
- Code must pass `npm run lint:ci` and `npm run tsc:ci`, and the tests of every service it touches.

## Based on Jitsi Meet

This repository is forked from [jitsi/jitsi-meet](https://github.com/jitsi/jitsi-meet), built by the Jitsi team at 8x8 and its community. Upstream's documentation is in the [Jitsi Handbook](https://jitsi.github.io/handbook/). It is licensed under the Apache License 2.0; see [LICENSE](LICENSE).
