---
status: accepted
---

# The HIS is read through a script on a host the hospital allows

ADR 0019 had the coordinator service connect to the HIS's MariaDB with a read-only user. Hospital policy does not allow that: no outside system connects to the HIS's database directly. What policy allows is a script placed on a host that may read it. So the service now asks **the appointments script**, `coordinator/his-script/appointments.php`, over HTTP. The script takes an HN and answers with that HN's appointments of today. Everything else in ADR 0019 stands: which patients are looked up and when, the appointment's key as the visit number, the clinic from `hisCodes`, and what the screen shows.

The script is one PHP file with its settings at the top. Those settings are the HIS user's password, the shared secret and the addresses allowed to ask, and they are filled on the host only. It is written for PHP 5.3 and later with `mysqli`, because the host's PHP version is not ours to choose.

- **Only today, only four columns.** The script reads `DATE_AP`, `TIME_AP`, `CODE_AP` and `C_DOCT` of `Appoint`, for the HN and today in its own time zone. The caller cannot name another day. So someone with the secret learns no more than a patient's clinic and doctor codes for today. The service keeps only the rows of its own today.
- **The service is the only caller.** It sends a shared secret in `X-Coordinator-Secret`, compared in constant time. The script can also take a list of allowed addresses. A custom header is used rather than `Authorization`, which some PHP setups (CGI, FastCGI) do not pass to the script.
- **The HN is not logged.** It travels in a POST body, not in the address, so no access log on the way keeps it. The script logs error numbers only. Error texts can name the HIS's host and user, so they are not logged.
- **Read only twice over.** The user has `SELECT` on `Appoint` alone. The script also sets `SET SESSION TRANSACTION READ ONLY` where the server knows the statement, and skips it on an older one.
- **The service parses.** The script returns the rows under the HIS's own column names. The service trims the codes and reads the time, as it did with the rows from the database. So the logic stays in the service's tested code, and the script stays small enough for the hospital to review.

## Considered options

- **The HIS's own team pushes appointments to the service** (`POST /encounters`). This was rejected for the same reason as in ADR 0019: it needs work on the HIS side.
- **A script that answers for any day the caller names.** This was rejected: the service only ever asks about today, and a fixed day limits what a leaked secret exposes.
- **`Authorization: Bearer`.** This was rejected because the header can be lost on the script's host (see above).

## Consequences

- The service no longer connects to any HIS database, and has no HIS credentials. `COORDINATOR_HIS_HOST` and its siblings are gone. The service refuses to start with `COORDINATOR_HIS_HOST` set, so that a deployment does not quietly lose its encounters from appointments. It is set with `COORDINATOR_HIS_URL` and `COORDINATOR_HIS_SECRET` instead.
- Someone with access to the script's host must place the script, fill its settings and keep the secret the same as the deployment's. A new secret means changing both sides.
- If the script's host or the network to it is down, rooms show `unreadable`, as they did when the database could not be read. Coordinators can still start encounters by hand.
- The script answers in its time zone's today. For the moments around midnight when that day and the service's day differ, the service finds no appointment, and finds it again on its next look a minute later.
