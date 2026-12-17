---
status: accepted
---

# The layout is kept in the coordinator's database and edited by administrators

Amends ADR 0013.

The centers, clinics, stations, pathways, questionnaires and waiting videos have lived in the rooms file named by `COORDINATOR_ROOMS_FILE`, read when the service starts. Every change then needed someone with access to the host and a restart, and coordinator roles (ADR 0030) now name centers and stages by the ids the layout gives, so a layout that changes under them by hand would change people's access by side effect. The whole **layout** moves into the coordinator's database (ADR 0015) and administrators edit it on the admin page. A change takes effect at once on the active instance: the service checks the whole new layout with the rules it checks the file with today, writes it, and swaps the layout it holds in memory. A layout that fails a rule, or a database that cannot be written, refuses the change. A standby reads the layout when it takes over.

The layout has one version number. A save carries the version it was read at and is refused with `409` when another administrator saved since. Every change is audited with the value before and after.

**Ids never change.** A part's id is fixed once it is made, and so is a station's lounge; only names and the rest of a part change. A part still in use cannot be removed: an open encounter in it, a role that names it, staff at or for a station, a stage that plays a video by default or a video playing, a questionnaire sent and not answered. A removed part is kept, marked removed, so closed encounters, the audit log and surveys still name it, and its id is never used again. A change to a part in use applies to what happens next: an open encounter keeps its pathway, a reorder applies from its next stage change.

**One list of stages.** The layout keeps a deployment-wide **stage catalog**, each stage an id and a name. A pathway picks and orders stages from it and sets each one's default video; it does not name them. Roles and the board's figures count a stage by id across centers, so a stage has one name everywhere. Centers, stations and pathways get shown names, as clinics have.

`waiting` and `done` start and end every pathway and cannot be removed or moved; only their names change. The built-in `default` pathway is written into the database like any other, and cannot be removed.

**The file goes.** A one-off command, as `copySqliteToMariadb` was, seeds the database from the rooms file and audits that as seeded from the file. It builds the stage catalog from the stages the file names, taking the first name when one id has two and saying so, and it refuses a database that already holds a layout. After that the service refuses to start while `COORDINATOR_ROOMS_FILE` is set. A new deployment starts with an empty layout, which administrators fill.

## Considered options

- **Seed from the file at every start**, keeping the file as the source. Rejected: two places would say what the layout is, and an edit on the page would be undone by the next restart.
- **Keep the file beside the database**, the file for structure and the database for names. Rejected: a change would still need the host and a restart, and roles would still change by side effect.
- **Stage names per pathway**, as the file has them. Rejected: one stage id would show under different names on the board, in roles and in the figures, which all count by id.
- **Ids that can be renamed.** Rejected: roles, encounters, the audit log, staff's links to a lounge and the HIS's clinic codes all hold ids.

## Consequences

- The deployment's rooms file stops counting once seeded. Remove `COORDINATOR_ROOMS_FILE` from the stack in the same deploy that runs the seeding, or the service will not start.
- Seeding must run before the access migration that builds the `All centers and stages` role (ADR 0030), which reads the layout.
- Video files are still placed by the deployment on the web server; the admin page edits only the list of videos.
- Tests keep the SQLite store (ADR 0015) and seed the layout in code.
- ADR 0013's refusal to start with a file that removes a stage in use becomes a refusal to save a layout that does.
