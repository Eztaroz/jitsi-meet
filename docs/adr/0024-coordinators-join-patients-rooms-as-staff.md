---
status: accepted
---

# Coordinators join patients' rooms from the screen, as staff, with a token the service issues

A coordinator who is also a nurse attends to patients as well as steering them. Doing both meant two screens: the coordinator's screen, and a link from the hospital's system to enter a room. So the screen now has a **join** button wherever it shows a patient who is in their room: their card in the queue, their panel, the strip of patients in no queue, and their room's card. It opens the room in a new tab, entered with a token the coordinator service issues for that one room.

Until now the service issued tokens only for moves (ADR 0009), and only to participants already in the deployment, who had come in with the hospital issuer's token. With this button, a coordinator account signed in through AuthMedPSU (ADR 0022) is enough to enter a patient's room as staff. That is the decision recorded here.

- **As staff.** The token carries the staff role marker, and the coordinator joins to attend to the patient, not to watch. They are staff in every respect: the waiting video stops, a staff visit is recorded, "call next" passes the room by while they are in it, and they can be moved like any staff member. No special case is written for them.
- **Under their verified identity.** The token's user is the coordinator's verified identity, the id and name they signed in to the screen with. They cannot type another name.
- **One room, briefly.** The token has a destination token's shape and lifetime: it names one room and lasts only long enough to enter. A token that leaks is of no use in another room or later.
- **Only a patient's own room, only with the patient in it.** A station's lounge has no button. The service refuses a join when the patient is no longer in the room.
- **Every join is audited.** The audit log gets a `join` entry: the coordinator as issuer, the room as a keyed reference (so no HN, ADR 0005), and whether it was refused and why.
- **One tab per room.** The tab is named after the room, so a second click on the same patient brings that tab forward instead of joining a second time.

Joining is not a move: no participant is sent from one room to another.

## Considered options

- **The coordinator enters through the hospital's system**, with the hospital issuer's staff token, as before. Rejected: it keeps the two screens this change is for.
- **A role of its own for coordinators in the room**, apart from staff. Rejected: Prosody and every place that counts staff would have to learn it, and the coordinator in the room does what staff do.
- **Coordinators watch, unseen or muted.** Rejected: they join to attend to the patient, and a hidden participant in a patient's consultation is not something to build.
- **Join only rooms with an encounter, or only some coordinators.** Rejected: any patient waiting may need someone, and every coordinator account is already trusted to steer every room.

## Consequences

- A coordinator account is now as good as a staff token for any patient's room. Adding someone to the coordinator accounts gives them that, so the list is kept with that in mind.
- The coordinator joins with microphone and camera on, since the deployment turns the prejoin page off. If the room is recorded, they are in the recording, as any staff member is.
- While a coordinator is in a room, doctors calling the next patient do not get that patient. Once the coordinator leaves, the patient is back in the queue.
- The service's signing key, already able to enter any room (ADR 0009), now also issues tokens on a coordinator's request, so the screen's sign-in guards patients' rooms too.
