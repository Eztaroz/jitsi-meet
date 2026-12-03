# Security

This repository is a hospital's telemedicine service, built on Jitsi Meet. Its security issues are handled by the hospital's development team alone.

## Reporting a vulnerability

- Report it as an issue on the [hospital's GitLab project](https://git.medicine.psu.ac.th/ppapop/jitsi-meet/issues), which only the hospital's development team can open, and mark the issue **confidential**.
- Do not report it in a GitHub issue, a pull request or anywhere else public. The GitHub repository is a public mirror, and nobody triages security reports there.
- Never put patient data in the report: no HNs, names, recordings or screenshots of a consultation. Never put a secret in it either (passwords, tokens, private keys, webhook URLs). Describe how to reproduce the problem with test data instead.

## Vulnerabilities in code inherited from Jitsi Meet

Report these the same way, on the hospital's GitLab. We do not forward them to the Jitsi project. Upstream does not build on this repository, and it may already have fixed the problem in its own code. Before you fix one, check upstream's current code and releases, and take their fix if there is one.
