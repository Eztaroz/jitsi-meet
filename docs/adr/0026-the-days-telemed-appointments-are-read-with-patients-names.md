---
status: accepted
---

# The day's telemed appointments are read from the HIS, with the patients' names, and kept for the day

ADR 0023 has the service ask the HIS about one patient at a time, by HN, and read only four columns, never the patient's name, so that a leaked secret tells no more than a known patient's clinic and doctor codes for today. The coordinator's screen now also shows **today's telemed appointments**: every appointment of today at one of the service's own clinics, with the patient's name, and how many of them are still **outstanding** (no encounter yet). That cannot be asked one HN at a time, because the patients who have not joined their room are the ones the coordinator needs to see.

So a second script, `coordinator/his-script/telemed-appointments.php`, answers with the whole day's appointments at the clinic codes the service sends: `HN`, `PNAME`, `TIME_AP`, `CODE_AP` and `C_DOCT` of `Appoint`, for today in its own time zone. The service sends every code in its clinics' `hisCodes`, which therefore also say which appointments are telemed ones. The service asks every few minutes (`COORDINATOR_HIS_APPOINTMENTS_EVERY_MINUTES`, five by default, one at the least), and keeps the answer in its own database (ADR 0015), replacing the day's rows each time. Every coordinator's screen reads that copy, never the HIS.

The script follows ADR 0023 in everything else: the same host, connection and conventions, the same shared secret, issuer and allowed addresses, a fixed day the caller cannot choose, a prepared statement, and errors logged by number only. Each clinic code is checked against `^[0-9A-Za-z]{1,3}$` before it gets near the SQL.

## Considered options

- **Ask the existing script once per patient.** This was rejected: it only finds the patients who have already joined their room, and the view is for the ones who have not.
- **No names, HN only, as ADR 0023 chose.** This was rejected for this view: the coordinators call or look for the patients who have not arrived, and an HN alone does not let them do that. The screen is open only to coordinator accounts signed in through AuthMedPSU (ADR 0022).
- **A name shortened to its first letters.** This was rejected for the same reason.
- **A secret of its own for the new script.** This was rejected: it is one more value to keep the same on both sides, and the two scripts sit on the same host behind the same addresses.
- **A list of telemed clinic codes of its own,** in the database or the configuration. This was rejected: the clinics' `hisCodes` already map the HIS's codes to the service's clinics, and two lists drift apart. Moving that configuration into the database is a separate effort (GitLab #44).
- **Each screen asks the HIS itself.** This was rejected: the load on the script's host would grow with the number of screens open, for data that changes no faster than the replica does.

## Consequences

- Patients' names are read from the HIS and kept in the coordinator service's database for the first time. Only today's rows are kept: the rows of an earlier day are deleted at midnight, in the service's time zone, so no name stays longer than a day.
- A leaked secret now tells more than ADR 0023 allowed: the HN and name of every patient with a telemed appointment today, not only a known patient's codes. The secret must be kept as the stack's secret, and `$ALLOWED_IPS` should be filled on the script's host.
- The replica's user also reads `PNAME`, from the same `Appoint` table: it needs no new grant.
- The new script has its own address, `COORDINATOR_HIS_TELEMED_URL`, since `COORDINATOR_HIS_URL` names the appointments script's file. It shares `COORDINATOR_HIS_SECRET` and the issuer. Without it, neither the view nor its count is shown, and the per-patient lookup goes on as before.
- When the script cannot be read, the screen keeps showing the last copy, with when it was read and that the HIS could not be read.
- The screen's state, which every open screen asks for every two seconds, carries only the counts. The names come in a list of their own, which the screen asks for only while the view is open.
- A telemed appointment is only as complete as the clinics' `hisCodes`: an appointment at a code that no clinic lists is not shown, though its patient still gets an encounter when they join their room (ADR 0019).
- The per-patient lookup that starts encounters (ADR 0019, ADR 0023) does not change.
