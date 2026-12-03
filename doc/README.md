# doc/

This folder holds a few of this fork's own documents and the files it inherited from upstream Jitsi Meet. This fork's decisions are in [docs/adr/](../docs/adr/), and the terms it uses are in [GLOSSARY.md](../GLOSSARY.md).

## This fork's documents

| File | What |
|---|---|
| [project-overview.md](project-overview.md) | How the upstream Jitsi Meet codebase is laid out, boots, builds, is tested and packaged, for contributors new to it. |
| [recorder-bot-research.md](recorder-bot-research.md) | The research into recording consultations without Jibri, which led to the recorder bot ([ADR 0001](../docs/adr/0001-custom-recorder-bot-instead-of-jibri.md)). |

## Inherited from upstream

| Path | What |
|---|---|
| [debian/](debian/) | Configuration templates (nginx, Prosody, TURN) that upstream's Debian packages under `debian/` install. This fork deploys with Docker instead; see [deploy/production/](../deploy/production/README.md). |
| [jaas/](jaas/) | How to move a deployment to 8x8's Jitsi as a Service. Not used here. |
| [examples/](examples/) | An example page that embeds Jitsi Meet through the iframe API. |
| [api.md](api.md), [quick-install.md](quick-install.md) | Stubs that point to the Jitsi Handbook. |

Upstream's documentation is in the [Jitsi Handbook](https://jitsi.github.io/handbook/).
