---
status: accepted
---

# Reopening takes the done out of an encounter's history

A coordinator who marks an encounter done by mistake, or too early, can now reopen it until the day closes (`close_day`), whoever marked it done. It goes back to the stage it was in before done; the coordinator does not choose. **Reopening removes the `done` entry from the encounter's history**, as though it had never been done: `stageStartedAt` goes back to the time of the entry before it, so the encounter returns to its old place in that stage's queue, and in examination to the same doctor. Who marked it done and who reopened it are kept in the audit log, reopening as an entry kind of its own (`reopen`), and on the encounter only `doneBy` while it is done.

Reopening is its own event in the rules (`reopen_encounter`), not a stage change, because `change_stage` refuses a done encounter. It needs the role's Acting on `done` in the encounter's center (ADR 0030). It is refused when the patient's HN has another open encounter, since every lookup by HN takes the first open one, and when the stage before done has left the clinic's pathway since (ADR 0029). The service never closes the other encounter itself.

## Considered options

- **Append a re-entry to the history** and count only an encounter's last done in today's figures. Rejected: every reader of the history (today's figures, waits per stage, exports to come) would need to know the rule, and the stretch while done would read as a wait in the stage.
- **Let the coordinator choose the stage to reopen into.** Rejected: the mistake to undo is the done; once open, the stage changes as usual.
- **Close the HN's other open encounter on reopening.** Rejected: the service would end a patient's live attendance on its own.

## Consequences

- An encounter's history no longer shows that it was once done. Ask the audit log, not the history, whether an encounter was reopened.
- Today's figures count a reopened encounter's done once, with nothing to change in how they are computed.
- A card done long ago comes back late: its wait counts from the restored `stageStartedAt`, the time while done included.
- A known limit with ADR 0019: when a patient stays in their room after a mistaken done and their next telemed appointment today starts its encounter by itself within the minute, reopening is refused until that encounter is dealt with.
- Marking done stops nothing (no recording, video, move or HIS write), so reopening restarts nothing.
