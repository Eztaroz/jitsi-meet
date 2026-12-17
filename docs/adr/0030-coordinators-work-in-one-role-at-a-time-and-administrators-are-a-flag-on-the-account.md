---
status: accepted
---

# Coordinators work in one role at a time, and administering is a flag on the account

Every coordinator account has seen and steered every center. Access is now carried by **coordinator roles**. A role is a name with **Viewing** and **Acting**, each a list of centers times a list of stage ids, Acting always within Viewing. An encounter is covered when both its center and its current stage are listed. An account holds any number of roles but **works in one at a time**: after signing in it picks one on a page of its own (skipped when it holds one), and the header shows the role and switches it without signing in again. An action needs the role's Acting on the encounter's center and current stage, not on the stage it goes to. The coordinator service enforces the role, and sends nothing beyond Viewing; the screen's locks only mirror it.

The session token names only the role's id. Every request reads from the database whether the account still holds the role and what the role's Viewing and Acting are now, so an administrator's edit takes effect at the next request, and a withdrawn or deleted role sends the screen back to the role picker (`403 role_withdrawn`).

**Administrator is a flag on the account, not a role.** An administrator manages coordinator accounts, roles, who holds which, the layout (ADR 0029), and who else is an administrator, themselves included. It does not depend on the role the account works in, and an administrator may hold no role. There is one flat level: every administrator administers everything. The admin page and its API refuse any change that would leave no administrator.

`coordinatorAccountsMain.ts` keeps `add`, `remove` and `list` and gains `admin` and `unadmin`. It is the bootstrap and break-glass path: it makes the first administrator of a fresh deployment, it always works, the last-administrator rule does not bind it (it warns instead), and its changes go to the same audit log, named as the command line.

The accounts that exist when this lands get one role, `All centers and stages`, built by the migration from every center and stage the layout then has, in both Viewing and Acting. It is a snapshot with no wildcard: a center or stage added later is covered only when an administrator adds it to a role. Those accounts do not become administrators.

## Considered options

- **Grants per account**, with no roles. Rejected: the same access is given to many coordinators, and changing it would mean editing each account.
- **The union of all an account's roles at once.** Rejected: the screen and the audit log would not say in what capacity someone acted, and a coordinator covering another center for a morning would see both at once.
- **Separate center and stage grants that combine freely** (centers from one place, stages from another). Rejected: an encounter's center and stage would have to be read against two lists that need not agree, and the screen could not say plainly what a role covers.
- **Administering as a role, or as a stage-shaped grant.** Rejected: administering is not about encounters, someone in IT may administer and see no patient, and switching roles to administer would be a trap.
- **Per-center administrators.** Ruled out of scope: every administrator administers everything.
- **A wildcard "every center" in the migration's role.** Rejected: a new center would be visible to every old account before anyone decided it should be.

## Consequences

- A role can be deleted while accounts hold it, after a confirmation naming them; their sessions in it are refused at the next request.
- Refusals: beyond Viewing is `404 unknown_encounter`, so a role cannot learn that an encounter exists; within Viewing but beyond Acting is `403 not_acting`. Access is checked before the action's own checks. Access refusals go to the service log, not the audit log; every action in the audit log carries the role it was done in, and choosing or switching a role is audited.
- The state the screen reads carries the whole layout's names, beyond Viewing too, so the screen keeps its shape and draws what is outside the role as locked, without its patients or figures.
- Staff and the hospital's system (`system`) are not limited by roles.
- ADR 0013's "later, a coordinator sees only their own center" is done by roles, by stage as well as by center.
