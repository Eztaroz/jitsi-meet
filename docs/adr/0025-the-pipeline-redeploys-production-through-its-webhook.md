---
status: accepted
---

# The pipeline redeploys production through its stack's webhook, and checks the build that runs

ADR 0021 had the pipeline redeploy production's stack through Portainer's API, because production's Portainer was Community Edition, which has no stack webhooks. Production's Portainer now runs Business Edition, so its stack has a webhook made with "re-pull images", and the pipeline calls it, as it already called the test stack's (ADR 0017). The API path is removed: the pipeline no longer holds a Portainer user's token that can update the stack, only the webhook's URL, which can do nothing but redeploy that one stack as it is.

The API path did two checks a webhook cannot, as the webhook neither shows the stack nor answers what it pulled:

- **A stack pinned to a commit.** With `IMAGE_TAG` set to a commit (the way to roll back by hand), a redeploy pulls that commit's images again and passes every health check without deploying anything. The API path read `IMAGE_TAG` and refused. Now the coordinator image carries the commit it was built from, its health check names it, and the night pipeline requires it to be that night's build. A pinned stack, or one Portainer did not redeploy, fails there. The stack's images share one `IMAGE_TAG`, so the coordinator's build stands for all of them. A rollback does not check the build: it runs the previous one.
- **The webhook turned off by an API update.** The API path resent the webhook and read the stack again. Now a webhook that is gone answers `404`, and the night pipeline fails and says so.

Production is one host: the recorder bot and the video player run in the central stack, on its `IMAGE_TAG`, and there are no worker VMs for the workers' deployment to move their `production` tag. So, while there are no worker VMs (no `COORDINATOR_URL`), the night pipeline moves and rolls back the `production` tag of the recorder bot and the video player with the central images'. With worker VMs, it moves the central images' only, as before.

## Considered options

- **Keep the API path beside the webhook.** Rejected: it is the larger of the two, it needs a Portainer user and a token that can update the stack, and nothing uses it now.
- **Check the build of every image.** Rejected: only the coordinator service and the workers report a build, and the images share one tag, so one is enough.
- **Pass the build to the webhook**, as a stack variable in the webhook's query, if Portainer takes one. Rejected: the stack would follow the pipeline's commit instead of `production`, and the rollback, which moves the tag back, would no longer roll it back.

## Consequences

- The production stack's webhook and `IMAGE_TAG=production` are set once, by hand, in the Portainer UI (`deploy/production/README.md`): the stack's environment holds secrets, and an update through the API without the webhook turns it off.
- Until the coordinator image of a build carries its commit, the check fails; the first night with the webhook must deploy a build made after this change.
- Rolling back by hand (pinning `IMAGE_TAG`) makes every night pipeline fail on the coordinator's build, until the stack follows `production` again: the same as before, with a different message.
- Workers on their own VMs still use webhooks (`WEBHOOK_<ID>`), which the workers' deployment already calls.
