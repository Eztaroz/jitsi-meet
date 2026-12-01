---
status: accepted
---

# The HIS is read through a script on a host the hospital allows

ADR 0019 had the coordinator service connect to the HIS's MariaDB with a read-only user. Hospital policy does not allow that: no outside system connects to the HIS's database directly. What policy allows is a script placed on a host that may read it. So the service now asks **the appointments script**, `coordinator/his-script/appointments.php`, over HTTP. The script takes an HN and answers with that HN's appointments of today. Everything else in ADR 0019 stands: which patients are looked up and when, the appointment's key as the visit number, the clinic from `hisCodes`, and what the screen shows.

The script is one PHP file. It goes on the host that already serves the hospital's other HIS scripts, and it follows their conventions:

- It connects the same way: through that host's `config.php` and `mysql.php` (`mysql::connectSQL()`), with the read-only replica entry `HIS_REPLICATION_READONLY`. So the file holds no database password.
- It takes a JSON body.
- It answers `{"statusCode": ..., "data" | "message": ...}`.

Its own settings are the shared secret and the addresses allowed to ask, and they are filled on the host only. It is written for PHP 5.3 and later with `mysqli`, because the host's PHP version is not ours to choose and is likely PHP 5. It was checked on 5.3, 5.4, 5.5, 5.6 and 8.3. The script uses the connection that `connectSQL()` returns, but not that file's `run_sql_return_array()`. It runs a prepared statement instead, so the HN is a parameter and is never pasted into the SQL. It also turns off mysqli's exceptions before connecting. From PHP 8.1 they would end the script before `mysql.php` can answer a failed connection.

- **Only today, only four columns.** The script reads `DATE_AP`, `TIME_AP`, `CODE_AP` and `C_DOCT` of `Appoint`, for the HN and today in its own time zone. The caller cannot name another day. So someone with the secret learns no more than a patient's clinic and doctor codes for today. The service keeps only the rows of its own today.
- **The service is the only caller.** Every request carries a new HS256 JWT signed with the shared secret. Its claims are `iss`, `iat` and an `exp` a minute later. The script refuses any other `alg`. It checks the signature in constant time before it reads the claims, then checks `iss` and `exp` with a minute's leeway for the clocks. A token that lasts longer than five minutes is refused. So a token caught on the way is of use for a minute, and the secret itself never travels. The verification is a few lines of `hash_hmac`, with no library, because the host's PHP may be PHP 5. The token goes in `Authorization: Bearer` and again in `X-Coordinator-Token`, because some PHP setups (CGI, FastCGI) do not pass `Authorization` to the script. The script can also take a list of allowed addresses.
- **The HN is not logged.** It travels in a POST body, not in the address, so no access log on the way keeps it. The script logs error numbers only. Error texts can name the HIS's host and user, so they are not logged.
- **Read only twice over.** The connection is the read-only replica's, and its user should have nothing that writes. The script also sets `SET SESSION TRANSACTION READ ONLY` where the server knows the statement, and skips it on an older one.
- **Failures.** The service treats any answer but HTTP `200` with `statusCode` `200` as a failure. That includes `mysql.php`'s failed connection, which says `500` in the body under an HTTP `200`.
- **The service parses.** The script returns the rows under the HIS's own column names. The service trims the codes and reads the time, as it did with the rows from the database. So the logic stays in the service's tested code, and the script stays small enough for the hospital to review.

## Considered options

- **The HIS's own team pushes appointments to the service** (`POST /encounters`). This was rejected for the same reason as in ADR 0019: it needs work on the HIS side.
- **A script that answers for any day the caller names.** This was rejected: the service only ever asks about today, and a fixed day limits what a leaked secret exposes.
- **The shared secret itself in a header.** This was the first version. It was replaced by the JWT: a secret caught on the way would be good forever, and a token is good for a minute.
- **A JWT library** (such as `firebase/php-jwt`). This was rejected: the host may run PHP 5 and has no Composer, and HS256 with fixed checks is a few lines.
- **Database settings of the script's own.** This was rejected because the host already keeps its connections in `config.php`. A second copy of the password, in a file that is also in this repository, is one more place for it to leak from.
- **`mysql.php`'s `run_sql_return_array()` with the HN escaped into the SQL**, as the host's other scripts do. This was rejected in favour of a prepared statement on the same connection.

## Consequences

- The service no longer connects to any HIS database, and has no HIS credentials. `COORDINATOR_HIS_HOST` and its siblings are gone. The service refuses to start with `COORDINATOR_HIS_HOST` set, so that a deployment does not quietly lose its encounters from appointments. It is set with `COORDINATOR_HIS_URL` and `COORDINATOR_HIS_SECRET` instead.
- Someone with access to the script's host must place the script, fill its settings and keep the secret and the issuer the same as the deployment's. A new secret means changing both sides.
- Both hosts' clocks must agree to within a minute (NTP). Otherwise every token is refused, and rooms show `unreadable`; the script's log says `expired` or `issued in the future`.
- If the script's host or the network to it is down, rooms show `unreadable`, as they did when the database could not be read. Coordinators can still start encounters by hand.
- The replica can lag behind the HIS. An appointment made at the counter while the patient waits is found once it reaches the replica, at a later look.
- The script answers in its time zone's today. For the moments around midnight when that day and the service's day differ, the service finds no appointment, and finds it again on its next look a minute later.
