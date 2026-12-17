# Coordinator service: operator guide

The coordinator service owns encounters, stages and queues, and moves participants between rooms (`GLOSSARY.md`, ADR 0008). This guide covers what exists so far: starting an encounter, listing the open rooms with who is in them, moving a participant, patients included, to another room, the participant cancelling it, the stages and queues, the audit log, and the coordinator screen. The hospital's system calls the service instead of the recorder bot; the service asks the recorder bot to record the patient's room.

It is for the hospital's internal network only, and is reached through the web server's TLS (see "Reaching it"). **Never publish its port.**

## Settings

| Variable | Meaning |
|---|---|
| `COORDINATOR_API_SECRET` (required) | The bearer secret the hospital's system sends. Treat it like a password. |
| `COORDINATOR_RECORDER_BOT_URL` (required, unless `COORDINATOR_WORKERS_FILE` lists recorder bots) | The recorder bot service's base URL. With one recorder bot, set this and the next. |
| `COORDINATOR_RECORDER_BOT_SECRET` (required, as above) | The recorder bot service's `RECORDER_BOT_API_SECRET`. |
| `COORDINATOR_WORKERS_FILE` | A JSON file listing the workers, for more than one of a kind: `{"recorderBots": [{"id": "bot-1", "url": "http://vm1:8090", "secret": "..."}], "videoPlayers": [{"id": "vp-1", "url": "http://vm1:8094", "secret": "..."}]}`. A kind left out keeps the single worker of the settings above. Ids are unique across both lists. Each new consultation goes to the recorder bot with the most room (its `/health` capacity minus its active consultations), and each waiting video to the video player with the most room. A worker that does not answer or answers that it is full is skipped, and tried last for 10 seconds; a request is refused with `503` only when no worker of its kind takes it. The list is read at start-up; with `COORDINATOR_WORKER_SECRETS_FILE` the workers send heartbeats instead (next row). Keep the file out of the repository: it holds the workers' secrets. |
| `COORDINATOR_PIPELINE_SECRET` | The pipeline's own secret (ADR 0014), not a worker's and not the hospital system's. With it alone, `PUT /workers/<id>/draining` with `{"draining": true}` (or `false`) sets a worker draining or taking work again: a draining worker finishes what it runs and is handed no new consultation or waiting video, and is told so in the answer to its heartbeat (`{"status": "ok", "draining": true}`). The hospital system's secret is refused with `403`, any other with `401`, an id not on the list with `404`. The same secret may `GET /workers`, to wait until a draining worker runs nothing. Unset, nothing can set a worker draining. Draining is kept in memory: after a restart of the service every worker takes work again. |
| `COORDINATOR_WORKER_SECRETS_FILE` | A JSON file of the workers' ids and their own secrets, for workers that send heartbeats (ADR 0014): `{"recorderBots": [{"id": "bot-1", "secret": "..."}], "videoPlayers": [{"id": "vp-1", "secret": "..."}]}`. It replaces `COORDINATOR_WORKERS_FILE` and the single worker settings above; the workers' addresses come from their heartbeats, and `COORDINATOR_VIDEO_BASE_URL` alone turns the video player on. The service reads the file again whenever it changes, without a restart: a line added brings its worker into service with its next heartbeat, and a line removed shuts it out at once (a file that cannot be read keeps the last good list). A worker sends `POST /workers/heartbeat` (path as the web server proxies it: `/coordinator/workers/heartbeat`) every 5 seconds with `Authorization: Bearer <its secret>` and `{id, kind: "recorder-bot"|"video-player", url, capacity, running, build}`, where `url` is the address of its control API; a wrong secret or an id not on the list is refused with `401`. A worker not heard from for 15 seconds is lost and gets no new work. After a restart the service knows its workers again within one heartbeat period, and which video player plays in which room from the video players' health reports. `GET /workers` (with the API secret) lists them: `id`, `kind`, `build`, `capacity`, `running`, `draining`, `lost` and `url`. Keep the file out of the repository: it holds secrets, and each worker's secret is also its control API's `*_API_SECRET`. |
| `COORDINATOR_PROSODY_URL` (required) | Prosody's HTTP base URL, where the coordinator API module listens (below). |
| `COORDINATOR_SIGNING_KID` (required) | The service's key id. |
| `COORDINATOR_SIGNING_KEY_FILE` (required) | The PEM private key file. Prosody must have the public key (below). Keep it like the hospital issuer's key: whoever holds it can call Prosody's coordinator API. |
| `COORDINATOR_PATIENT_MARKER`, `COORDINATOR_STAFF_MARKER` | The token claims that mark a verified identity as a patient or as staff, written `user.<claim>=<value>` or `group=<value>`, like the recorder bot's. With none, every occupant's role is `unknown`. |
| `COORDINATOR_TOKEN_SUBJECT` (required) | The `sub` claim of the tokens the service issues for a move, as your participants' tokens have it (the XMPP domain). |
| `COORDINATOR_TOKEN_ISSUER`, `COORDINATOR_TOKEN_AUDIENCE` | The `iss` and `aud` of those tokens. Defaults `coordinator` and `jitsi`. Prosody must accept them (below). |
| `COORDINATOR_ROOMS_FILE` | **Not read by the service any more: the service refuses to start while it is set** (ADR 0029). The layout is in the coordinator's database; this file is only what `node src/seedLayoutMain.ts <file>` seeds it from, once (see "The layout in the database"). The format of the file: a JSON file naming the center, its stations, each station's lounge and the pathways: `{"centers": [{"id": "center-1", "stations": [{"id": "intake", "stage": "intake", "lounge": "lounge-intake"}], "clinics": [{"id": "gyn", "name": "...", "pathway": "short"}], "pathway": "short", "pathways": [{"id": "short", "stages": [{"id": "waiting", "name": "..."}, {"id": "examination", "name": "..."}, {"id": "done", "name": "..."}]}]}]}`. There is one center for now. A station is a team of staff for one stage, any stage of the center's pathways but `waiting` and `done`, and its lounge is the room where its free staff wait (ADR 0011). A station that serves several stages names them with `"stages": ["intake", "aftercare"]` instead of `"stage"`: "next patient" in its lounge takes the patient who has waited longest in their current stage across all of them, so one nurse, or two, can share one station for the stages before and after the doctor (ADR 0018). `examination` is served alone, because its queue is per doctor. Two stations may serve the same stage. Station ids and lounges are unique. A room that is no lounge is a patient's own. The service refuses to start with a file in the old format of station rooms, with top-level `stations` and `lounges`. See "Pathways" below for `pathways`, `pathway` and `clinics`, which are all optional. |
| `COORDINATOR_HIS_URL`, `COORDINATOR_HIS_SECRET`, `COORDINATOR_HIS_TOKEN_ISSUER` (default `telemed-coordinator`), `COORDINATOR_HIS_TIMEOUT_SECONDS` (default 10) | Read each waiting patient's appointments today from the HIS, and start their encounter (ADR 0019; see "Encounters from appointments" below). The service never connects to the HIS's database: the URL is the appointments script, `coordinator/his-script/appointments.php`, placed on a host that may (ADR 0023). Each request carries an HS256 JWT signed with the secret, the script's `$JWT_SECRET`, 32 characters at least, and with the issuer as `iss`, the script's `$JWT_ISSUER`. Setting the URL turns it on, and then the secret is required. Unset, encounters start only from a coordinator or the hospital's system. `COORDINATOR_HIS_HOST`, the old direct connection, is refused. |
| `COORDINATOR_HIS_TELEMED_URL`, `COORDINATOR_HIS_APPOINTMENTS_EVERY_MINUTES` (default 5) | Keep a copy of today's telemed appointments, with the patients' names, read from the HIS every so many minutes, whole ones from 1 to 1440 (ADR 0026; see "Today's telemed appointments" below). The URL is the script `coordinator/his-script/telemed-appointments.php`. Setting it turns the reading on, with or without `COORDINATOR_HIS_URL`; it shares `COORDINATOR_HIS_SECRET` (then required), `COORDINATOR_HIS_TOKEN_ISSUER` and `COORDINATOR_HIS_TIMEOUT_SECONDS`. Unset, or with no clinic that has `hisCodes`, they are not read. |
| `COORDINATOR_TIME_ZONE` | An IANA time zone, such as `Asia/Bangkok`. Default `UTC`. At every midnight in it, the encounters still open are closed as unfinished; the survey report gives its times in it. |
| `COORDINATOR_AUDIT_KEY` | The key of the references to patients' rooms in the audit log. Defaults to the API secret. Whoever has it can tell which entries are of one room; keep it away from the people who read the log. |
| `COORDINATOR_RETENTION_DAYS` | How long encounters, satisfaction surveys and audit entries are kept: `90` by default, as for evidence recordings. Older ones are deleted. |
| `COORDINATOR_RETENTION_SWEEP_SECONDS` | How often the service deletes them: `3600` by default; it also does at start-up. |
| `COORDINATOR_ISSUER_KEYS` | Turns the coordinator screen on with the hospital issuer's tokens, and with `COORDINATOR_PATIENT_MARKER` the satisfaction survey: where the hospital issuer's public keys are, a directory or the URL of a key server, as `<source>/<SHA-256 of the key id>.pem`, the layout of the key server your participants' tokens use. Without it there is neither. |
| `COORDINATOR_ACCEPTED_ISSUERS`, `COORDINATOR_ACCEPTED_AUDIENCES` | Which `iss` and `aud` a coordinator's, or a patient's survey, token may have, comma-separated. Defaults `chat` and `jitsi`, as docker-jitsi-meet's. |
| `COORDINATOR_COORDINATOR_MARKER` | The claim that marks a coordinator, written like the role markers. Default `user.hospital_role=coordinator`. |
| `COORDINATOR_AUTHMEDPSU_CLIENT_ID`, `COORDINATOR_AUTHMEDPSU_REDIRECT_URI` | Turn on signing in to the coordinator screen with a faculty account through AuthMedPSU (ADR 0022), with or without `COORDINATOR_ISSUER_KEYS`. The client id is the one AuthMedPSU registered for this deployment, a public client with no secret; the redirect URI is `https://<deployment>/coordinator/screen/sso/callback`, exactly as registered there, and the service refuses to start with one that does not end with `/screen/sso/callback`. Only staff with a [coordinator account](#coordinator-accounts) get in. |
| `COORDINATOR_AUTHMEDPSU_BASE_URL`, `COORDINATOR_AUTHMEDPSU_LOGIN_PAGE`, `COORDINATOR_AUTHMEDPSU_SCOPES`, `COORDINATOR_AUTHMEDPSU_TIMEOUT_SECONDS` | AuthMedPSU's API and login page, defaults production's `https://auth.medicine.psu.ac.th` and `https://auth.medicine.psu.ac.th/auth/authorize` (dev: `https://medhr.medicine.psu.ac.th/auth` and `https://medhr.medicine.psu.ac.th/auth/authorize`); the scope, default `profile` (not `openid`: AuthMedPSU answers it 503 for now); and how long to wait for it, default 10 seconds. |
| `COORDINATOR_SCREEN_SESSION_HOURS`, `COORDINATOR_SCREEN_SESSION_KEY` | How long a coordinator who signed in through AuthMedPSU stays signed in, default `12`, and the key that signs their session token, by default derived from the API secret, so that rotating the secret signs everyone out. Closing the tab signs out too. |
| `COORDINATOR_VIDEO_PLAYER_URL`, `COORDINATOR_VIDEO_PLAYER_SECRET`, `COORDINATOR_VIDEO_BASE_URL`, `COORDINATOR_VIDEO_PLAYER_MARKER` | Turn the waiting videos on. The first two are the [video player service](../../video-player/deploy/README.md)'s base URL and its `VIDEO_PLAYER_API_SECRET`; set together with the base URL of the web server that hosts the video files (for example `https://meet.example/`), which each video's `file` in the rooms file is resolved against. The marker, written like the role markers, is the claim the service puts in the token the video player joins a room with (for example `user.hospital_role=video_player`); set the same in the recorder bot's `RECORDER_BOT_VIDEO_PLAYER_MARKER` and in the mod that guards the patient's room. `COORDINATOR_VIDEO_PLAY_TIMEOUT_SECONDS` (default 45) is how long to wait for the video player to start a video, which includes a Chromium cold start; when it runs out the service tells the video player to stop that room, so nothing plays unseen. Without the URL there are no videos. The rooms file lists them, see "Waiting videos" below. |
| `COORDINATOR_API_PORT` | The port the API listens on. Default 8091. |
| `COORDINATOR_DATA_DIR` | Where the SQLite database is. Default `/var/lib/coordinator`; mount a volume there. Not used when `COORDINATOR_MARIADB_HOST` is set. |
| `COORDINATOR_MARIADB_HOST`, `COORDINATOR_MARIADB_PORT` (default 3306), `COORDINATOR_MARIADB_DATABASE`, `COORDINATOR_MARIADB_USER`, `COORDINATOR_MARIADB_PASSWORD` | Keep the state in the hospital's MariaDB instead of SQLite. Setting the host turns it on, and then the other three are required. See "State in MariaDB" below. |

## State in MariaDB

By default the service keeps its encounters, moves, audit log, satisfaction surveys and consultations in SQLite, in `COORDINATOR_DATA_DIR`: enough for a deployment on one host. To keep them in the hospital's MariaDB instead, so that losing the service's VM loses nothing (ADR 0015), set `COORDINATOR_MARIADB_HOST`, `_PORT`, `_DATABASE`, `_USER` and `_PASSWORD`. The service refuses to start when the database cannot be reached.

**The database team makes the schema and the user.** It must be a schema of its own on the MariaDB of the service's own VM, never one of the hospital system's databases, and the user may change that schema and nothing else:

```sql
CREATE DATABASE coordinator CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
CREATE USER 'coordinator'@'<the service's host>' IDENTIFIED BY '<a password the team keeps in the deployment's secrets>';
GRANT ALL PRIVILEGES ON coordinator.* TO 'coordinator'@'<the service's host>';
```

The service needs no other right: not `GRANT OPTION`, not `FILE`, not `SUPER`, and nothing on any other schema. Table rights on its own schema (create, alter, index, select, insert, update, delete) are what it uses.

**Schema migrations.** The service applies its own numbered migrations (`coordinator/src/migrations.ts`) when it starts and records each one in the table `schema_migrations`, so nobody runs a script at a release. A start with nothing new applies nothing. Two instances starting together take turns, so the second finds nothing to do. MariaDB cannot roll back a schema change: a migration that fails half-way stops the start, and is not recorded.

**Moving a deployment from SQLite.** Do it once, with the service stopped, so that nothing is written to the file meanwhile:

1. Stop the coordinator service. Keep its `coordinator-data` volume: it is the way back.
2. Run the copy where the volume and the MariaDB settings are, for example from the service's own image:
   `docker run --rm -v coordinator-data:/var/lib/coordinator -e COORDINATOR_MARIADB_HOST=... -e COORDINATOR_MARIADB_PORT=3306 -e COORDINATOR_MARIADB_DATABASE=coordinator -e COORDINATOR_MARIADB_USER=coordinator -e COORDINATOR_MARIADB_PASSWORD=... <the coordinator image> node --disable-warning=ExperimentalWarning src/copySqliteToMariadb.ts`
   It applies the migrations, then copies every encounter, move, audit entry, survey and consultation, and the patients' own rooms and the staff's stations, and prints how many of each. It refuses a database that already holds any, so a second run copies nothing and cannot write the audit log twice. Without the volume's path as an argument it reads `COORDINATOR_DATA_DIR`.
3. Set the `COORDINATOR_MARIADB_*` settings of the service and start it. From then on the SQLite file is no longer read or written: keep it until the backups of the MariaDB are proven, then delete it.

The list of workers is not in the database. From then on, back up the MariaDB with the database team's backups, not the `coordinator-data` volume.

### One active instance, with a standby

With MariaDB, run the service on two VMs against the same database: only one is active. Each instance takes a named lock in MariaDB (`GET_LOCK`, named after the schema) on its one connection; the one that holds it is active, and the other waits as standby, trying every 2 seconds. A standby instance has no state in memory and answers only `GET /health` (`503`, `{active: false, status: "standby"}`) and `503` for everything else, so point the load balancer at the instance whose `/health` is `200`. When the active instance stops, or its connection to MariaDB drops, the lock is released and the standby instance becomes active, reading the state the first one wrote. An active instance that finds it no longer holds the lock exits (status 1): run the service with a restart policy, so that it comes back as standby. With SQLite there is a single instance and it is always active.

While MariaDB cannot be written, starting an encounter, changing a stage (by the system, a coordinator or staff) and a move are refused with `503` and `{"error": "the database cannot be written now; nothing was done"}`, before anything is done: the recorder bot is not asked, no participant is sent, nothing is audited.

## The layout in the database

The centers, clinics, stations, pathways, stage catalog, questionnaires and waiting videos are the **layout**, and the layout lives in the coordinator's database (ADR 0029), not in a file. The service reads it from the database when it starts, and a standby reads it when it takes over. A new deployment starts with an empty layout. Its parts are kept in the tables `layout_parts` (each part with its fixed id, its name, and when and by whom it was removed, if it was; removed parts are kept and their ids never used again) and `layout_version`.

**The production stacks seed by themselves.** `deploy/production/docker-compose.yml` and its Portainer variant have a one-off service, `coordinator-seed`, that runs the seeding command below with the stack's rooms file and the coordinator's own database settings, and the coordinator starts only once it has succeeded. Its first run seeds; every later one finds a layout and changes nothing (status 3, taken as success), so it stays in the stack. Neither stack sets `COORDINATOR_ROOMS_FILE` any more. A Portainer stack keeps its own copy of the compose file, so the new one must be pasted into it by hand (`deploy/production/README.md`, "Portainer and GitLab CI").

**Seeding any other deployment that has a rooms file.** Do it once, in this order, in the same deploy:

1. Run the seeding command where the service's database settings are, with the rooms file the stack uses, for example from the service's own image: `docker run --rm -v coordinator-data:/var/lib/coordinator -v <the rooms file>:/etc/coordinator/rooms.json:ro <the MariaDB settings, if any> <the coordinator image> node --disable-warning=ExperimentalWarning src/seedLayoutMain.ts /etc/coordinator/rooms.json`. It builds the stage catalog from the stages the file names (where one id has two names the first wins, and the command says so), writes the built-in `default` pathway like any other, writes the layout as version 1 and audits that it was seeded from the file. It prints how many centers, stations and stages it seeded, and changes nothing and exits with status 3 for a database that already holds a layout, so running it twice is safe. Any other failure (a malformed file, a rule of the layout broken) exits with status 1 and changes nothing.
2. Remove `COORDINATOR_ROOMS_FILE` (and its volume mount) from the stack, in the same deploy. The service refuses to start while it is set, and logs `refusing to start: the settings are wrong` with the reason.
3. Start the service. Its screen is the one it had with the file.

The seeding is not done by the service itself, so a deploy that only removes the setting starts with an empty layout, and one that only seeds does not start.

## Health questionnaires

A coordinator (from the screen) or the hospital's system sends a patient a short health questionnaire; the patient answers it alone in their own room. The deployment's questionnaires are in the rooms file, beside `centers`: `"questionnaires": [{"id": "lifestyle", "title": "...", "questions": [{"text": "...", "choices": ["Yes", "No"]}]}]`. Ids are unique, and every question must have exactly two non-empty choices: the service refuses to start otherwise and names the questionnaire.

- The patient's client shows the oldest unanswered questionnaire as an overlay over the call, and over any waiting video, until the patient answers it or a staff member joins the room after it was sent (a staff member who was already there when it was sent does not close it; another endpoint of theirs joining does). An unanswered questionnaire holds nobody up and is never shown again once closed.
- The client asks `GET /coordinator/questionnaire` with the patient's own token every three seconds and answers with `POST /coordinator/questionnaire` and `{"id": "<sending id>", "answers": [0, 1, ...]}`. It needs the same `COORDINATOR_ISSUER_KEYS` and `COORDINATOR_PATIENT_MARKER` as the [survey](#satisfaction-survey); a staff or coordinator token, and the shared secret, get `403`. The service finds the patient's room from Prosody, so a patient can answer only what was sent to their own open encounter: `404` for a questionnaire that is not waiting, `400` for answers that do not fit the questions, `503` if Prosody cannot be asked.
- The questions are copied into the encounter when sent, so the answers stay readable if the file changes. Answers are kept in the encounter's row, survive a restart, and are deleted with the encounter by the retention sweep. The coordinator's screen shows what each queued patient was sent and answered.

## Pathways

The stages an encounter goes through come from the configuration, not the code (ADR 0013). A pathway is an ordered list of stages `{"id", "name", "defaultVideo"?}`, each with a Thai `name` for the coordinator's screen. It must start with `waiting` and end with `done`, and its stage ids are unique. Only these have meaning in the code: `waiting` (where an encounter starts), `done` (which closes it) and `examination`. All other stages are just names.

- A center's `pathways` lists the pathways it offers, each with an `id`. A pathway with the id `default` replaces the built-in default one: waiting, registration, intake, examination, aftercare, billing, pharmacy, done.
- A center's `pathway` names the pathway its encounters follow; a clinic in the center's `clinics` (`{"id", "name"?, "pathway"?, "hisCodes"?}`) may name another. `name` is what the coordinator's screen calls the clinic, in its clinic filter and on its patients' cards; without one the screen shows the `id`. `hisCodes` are the HIS clinic codes (`CODE_AP`) of the clinic's appointments: an encounter started from an appointment is at the clinic with its code (ADR 0019). A code may be in one clinic only. An encounter follows its clinic's pathway, else its center's, else `default`, and stores the id when it starts. Without `pathways`, `pathway` and `clinics`, every encounter follows the built-in default pathway. A center, a station and a pathway may also have a `name`, which the screen shows in place of its `id` (a station's in its team strip, a center's and a pathway's in a patient's panel); without one it shows the `id`.
- Stage names are one list for the whole deployment, the stage catalog (ADR 0029): the service builds it from the stages the file names. Where one stage id has two names, the first in the file wins and the service logs the clash at `warn` (`a stage id has two names: the first is kept`), so the screen shows one name for a stage in every center and pathway.
- A stage change is checked against the encounter's own pathway.
- The service refuses to start, and says which stage holds how many open encounters, when the configuration removes a stage that still holds open encounters. Change the file back, or wait until those encounters are done. A stage that holds none can be removed. Past stages stay in an encounter's history, shown by their id.
- Encounters stored before pathways follow the default pathway after the upgrade.

## Encounters from appointments

With `COORDINATOR_HIS_URL` set, the service looks every five seconds for patients waiting in their own room without an open encounter, and asks the HIS for each one's appointments today, in `COORDINATOR_TIME_ZONE` (ADR 0019), through the appointments script (ADR 0023, below). The script reads only `DATE_AP`, `TIME_AP`, `CODE_AP` and `C_DOCT` from `Appoint`, by `HN` and today's `DATE_AP`. It never reads the patient's name and never writes. The appointment that comes first by `TIME_AP` and has not had its encounter gets one, started in `waiting` as `POST /encounters` would start it:

- The encounter keeps the appointment's `TIME_AP`, as `HH:MM` (of a range, its start; nothing when the text is not a time), and the coordinator's screen tells from it how late the patient is: on the card from 30 minutes past, until they have passed examination (not again if they are sent back). The HIS is not asked again.
- `visitNumber` is the appointment's key, `DATE_AP/CODE_AP/C_DOCT`, such as `2026-11-25/GYN/205`. With the HN it is the row's primary key. The HIS has no VN.
- `clinic` is the clinic whose `hisCodes` have `CODE_AP`. Without one, the encounter has no clinic and follows the center's pathway.
- A patient with two appointments today gets the second encounter once the first is done and they wait in the room again.

A waiting patient is asked about again a minute later at the soonest; one who leaves and comes back is asked about at once. A room the HIS gave no encounter for carries `appointment` in `GET /rooms`: `none` (no appointment today), `all_seen` (every appointment of today has had its encounter) or `unreadable` (the script could not be asked, refused, or answered something else). If the recorder bot cannot take the room, nothing is started and the room carries no `appointment`; it is tried again a minute later.

### The appointments script (ADR 0023)

Hospital policy does not let this service connect to the HIS's database. It asks a single PHP file instead, `coordinator/his-script/appointments.php`. The file goes on the host that serves the hospital's other HIS scripts, and it connects the way those scripts do. It loads that host's `config.php` and `mysql.php`, and calls `mysql::connectSQL()` with an entry of `$CONFIGS['server']`, which is `HIS_REPLICATION_READONLY`, the read-only replica, by default. So the file holds no database password. It runs on PHP 5.3 and later, with `mysqli`, as `mysql.php` does. It was checked on PHP 5.3.29 (php-fpm behind nginx), 5.4.45, 5.5.38, 5.6.40 and 8.3, with that host's `mysql.php`.

1. **Put the file in the directory that holds the host's `config.php` and `mysql.php`**, or set `$LIB_DIR` to that directory. The connection's user needs `SELECT` on `Mydata.Appoint`, and should have nothing that writes. If the database team would rather give the script a narrower user, add an entry for it to `config.php` and name it in `$HIS_CONNECTION`.
2. **Fill the settings at the top of the file on the host.**
   - `$JWT_SECRET` is the deployment's `COORDINATOR_HIS_SECRET`. `scripts/generate-secrets.sh` makes one; otherwise use `openssl rand -hex 32`.
   - `$JWT_ISSUER` is the deployment's `COORDINATOR_HIS_TOKEN_ISSUER`, `telemed-coordinator` unless it was changed.
   - `$ALLOWED_IPS` is the coordinator host's address as the script's host sees it.

   Never commit the filled file, because it holds the secret. Serve it over HTTPS if the host can.
3. **Set `COORDINATOR_HIS_URL`** to the file's address, such as `https://<host>/<path>/appointments.php`, and `COORDINATOR_HIS_SECRET`, then redeploy the coordinator.

The service asks the script like this:

```
POST <COORDINATOR_HIS_URL>
Authorization: Bearer <JWT>
X-Coordinator-Token: <the same JWT>
Content-Type: application/json

{"hn": "<HN>"}
```

The script answers in the form the host's scripts use, `{"statusCode": 200, "data": {"appointments": [{"date_ap": "2026-11-25", "time_ap": "09:30", "code_ap": "GYN", "c_doct": 205}]}}`, which holds the HN's rows of today in the script's `$TIME_ZONE`.

**The token.** The service signs a new JWT for every request. It is HS256 with the secret, and its claims are `iss`, `iat` and an `exp` 60 seconds later. It carries nothing about the patient. The script refuses any other algorithm, `none` included, and checks the signature before it reads the claims. It then requires `iss` to equal `$JWT_ISSUER`. It also requires an integer `exp` that has not passed and is no more than `$JWT_MAX_LIFETIME` (300) seconds ahead. Each of these checks allows the hosts' clocks to differ by `$JWT_LEEWAY` (60) seconds, so keep both hosts on NTP. The token goes in `Authorization` and again in `X-Coordinator-Token`, because some PHP setups (CGI, FastCGI) do not pass `Authorization` to the script. The script logs why it refused a token, such as `expired` or `bad signature`, but never the token itself.

- **Order.** The service sorts the rows by the time it reads from `TIME_AP`, because the HIS keeps that as text and `13:00` sorts before `9:30` there.
- **Today only.** No other day can be asked for. The service also keeps only the rows of its own today, so in the moments around midnight when the two days differ it finds none, and asks again a minute later.
- **No HN in logs.** The HN travels in the body, so the web server's access log does not keep it. The script logs only error numbers, never the HN.
- **No redirects.** The service follows none, because a redirect would carry the token elsewhere.
- **Failures.** When the script cannot be asked, or it answers anything but HTTP `200` with `statusCode` `200`, the room shows `unreadable`.

The script refuses with the same status in `statusCode` and in HTTP:

| Status | Why |
| --- | --- |
| `405` | not a POST |
| `403` | an address not in `$ALLOWED_IPS` |
| `401` | no token, or a refused one |
| `400` | no HN, or not one |
| `503` | the query failed |
| `500` | `$JWT_SECRET` or the `config.php` entry is missing |

`mysql.php` answers a failed connection itself, with `{"statusCode": 500, "error": "connect_error"}` and HTTP `200`.

To check the script from the coordinator's container, with a token the service signs:

```sh
docker compose exec coordinator node -e "
  import('/app/src/his.ts').then(async ({ HisAppointments }) => console.log(await new HisAppointments({
    issuer: process.env.COORDINATOR_HIS_TOKEN_ISSUER || 'telemed-coordinator', secret: process.env.COORDINATOR_HIS_SECRET,
    timeoutMs: 10000, url: process.env.COORDINATOR_HIS_URL }).appointments('<a test HN>', new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Bangkok' }))))"
```

## Today's telemed appointments

With `COORDINATOR_HIS_TELEMED_URL` set, the service reads every telemed appointment of today: those at a clinic code in some clinic's `hisCodes` in the rooms file (ADR 0026). The active instance reads at start and then every `COORDINATOR_HIS_APPOINTMENTS_EVERY_MINUTES`; a standby never reads. It keeps each one's HN, name, time, clinic code and doctor code in its own database, in `telemed_appointments`.

- A read that succeeds replaces the day's rows, so a cancelled appointment disappears and a new one appears. `telemed_reads` keeps when that was.
- A read that fails keeps the rows, sets `failed` in `telemed_reads`, and logs `could not read the telemed appointments from the HIS` with why, and no HN or name.
- The rows of earlier days are deleted at midnight in `COORDINATOR_TIME_ZONE`, and again when the service starts and at each retention sweep, whether or not the reading is still on.

The coordinator screen's header shows **นัดรอรับบริการ**: how many of the followed clinic's appointments are outstanding, with no encounter at their clinic that day, however it would have been started. Its hint says how many of those are not in their room, how many are, and how many are late (30 minutes past their time), and it carries a warning while the last read failed. `GET /screen/api/state` gives these as counts for each clinic, in `telemed`, with no HN or name; without the URL or any `hisCodes` there is no `telemed` and no figure.

Pressing the figure opens the day's appointments of the clinic followed over the board: a timeline by hour with each appointment's time and name, red with the minutes once late and faded once done, a line at the current time, and the appointments with no time last. It says when the HIS was last read and how often it is, or warns that the last read failed. Pressing an appointment goes to the patient's card: that of an encounter still open, in whichever clinic (the screen then shows every clinic), or their room in the strip of patients in no queue; without one, the screen says why.

Only the open popup asks for the list, with the state's refresh: `GET /screen/api/telemed?clinic=<id>` (every clinic without `clinic`) answers `{appointments, everyMinutes, failed, readAt}`, each appointment with `hn`, `name`, `time`, `clinic`, `doctorCode`, `status` (`absent`, `in_room`, `serving` or `done`), `stage`, `lateMinutes` and `card` (`{encounterId}` or `{room}`). It names patients, so it needs a signed-in coordinator; it answers `404` where the appointments are not read.

### The telemed appointments script

`coordinator/his-script/telemed-appointments.php` goes beside `appointments.php`, on the same host and written to the same constraints (see "The appointments script" above): the host's `config.php` and `mysql.php`, the read-only replica, PHP 5.3 and later, and no database password of its own. It was checked on PHP 8.4 only, with stand-ins for those two files; check it on the host.

1. **Put the file in the same directory as `appointments.php`.** The connection's user needs no more than it has: `SELECT` on `Mydata.Appoint`.
2. **Fill the settings at the top of the file on the host** with the same values as in `appointments.php`: `$JWT_SECRET`, `$JWT_ISSUER` and `$TIME_ZONE`, which must be the deployment's `COORDINATOR_TIME_ZONE`. Fill `$ALLOWED_IPS`: the answer holds patients' names. Never commit the filled file.
3. **Set `COORDINATOR_HIS_TELEMED_URL`** to the file's address, such as `https://<host>/<path>/telemed-appointments.php`, with `COORDINATOR_HIS_SECRET`, check that the telemed clinics have their `hisCodes` in the rooms file, and redeploy the coordinator.

The service asks with the same kind of token as for `appointments.php`:

```
POST <COORDINATOR_HIS_TELEMED_URL>
Authorization: Bearer <JWT>
X-Coordinator-Token: <the same JWT>
Content-Type: application/json

{"clinicCodes": ["GYN", "MED"]}
```

The script answers `{"statusCode": 200, "data": {"date": "2026-11-25", "appointments": [{"hn": "<HN>", "pname": "<name>", "time_ap": "09:30", "code_ap": "GYN", "c_doct": 205}]}}`: today's rows in its `$TIME_ZONE` at those codes, 5000 at most. The caller cannot choose the day. The service refuses an answer whose `date` is not its own today, as for a moment around midnight, and reads again at the next interval.

It refuses as `appointments.php` does, except that `400` means no clinic codes, a code that is not one to three letters or digits, or more than 50 codes. One such code in the rooms file fails every read, with `statusCode` 400 in the service's log. It logs error numbers only, never error texts or patient data.

## Waiting videos

The rooms file lists the deployment's waiting videos beside `centers`: `"videos": [{"id": "intro", "title": "...", "file": "videos/intro.mp4"}]`. `file` is a path under `COORDINATOR_VIDEO_BASE_URL`, hosted by the deployment's web server. A stage of a pathway names its default with `"defaultVideo": "intro"`. A coordinator plays the default of the patient's current stage into their own room from the screen ("เล่น" in the panel that opens from the patient's card), and stops it from the same button. The panel also plays any other video of the catalogue. A video plays once. It stops when a coordinator stops it, when a staff member joins the room after it started (one already in the room at the start does not stop it by leaving), and at its end, which the service notices by polling the video player's `/health` once a second while a video plays. The video is not kept over a restart of the coordinator service: the video player still ends it by itself. Every choice, play and stop, and each refusal, is in the audit log (`kind: video`, `action` of `choose`, `play` or `stop`, `video`, `stage` for a choice, `reason`) with who did it as `issuer`. A coordinator can choose a patient's video for their current stage from the screen ("ตั้งประจำขั้น" in the panel), staff in the patient's room can choose, play and stop it from the call, and the hospital's system uses `POST /encounters/<id>/video-choice`. A video staff started from inside the room keeps playing after they leave.

The video player joins the room as a visible participant with the video player marker, so the recorder bot records its tracks in the evidence recording, and labels it in a Review file.

## Reaching it

The service speaks plain HTTP and is reachable only on the deployment's internal network (ADR 0008). The web server proxies `/coordinator/` to it over its own TLS, stripping the prefix:

- a coordinator opens `https://<deployment>/coordinator/screen`;
- the hospital's system calls `https://<deployment>/coordinator/...`, for example `POST /coordinator/encounters`.

With docker-jitsi-meet, mount `coordinator/deploy/nginx/coordinator.conf` into the `web` container at `/config/nginx-custom/coordinator.conf`; it is included at server level. Change the service's name and port in it (`http://coordinator:8091`) to match your network. The screen uses relative URLs, so it works under the prefix.

**The service's port must never be published** (no `ports:` entry, no host network): nothing but the web server's proxy may reach it, or the hospital's calls, which carry HNs, cross the network unencrypted.

## Running it

```bash
docker build -t coordinator:local coordinator/
```

Run it with the settings above and a volume at `/var/lib/coordinator`. Without the volume, encounters are lost when the container is replaced.

## Prosody

The service reads the open rooms from a Prosody module, `resources/prosody-plugins/mod_coordinator_api.lua`. On docker-jitsi-meet:

1. Mount the file into the `prosody` container at `/prosody-plugins-custom/mod_coordinator_api.lua`, and add `coordinator_api` to `XMPP_MODULES` (comma-separated, with `presence_identity`, which the identities need).
2. Serve the service's public key where Prosody can fetch it: `<URL>/<sha256 of the key id>.pem` (for example `printf %s "$KID" | sha256sum`). Set `XMPP_CONFIGURATION` to `coordinator_api_key_server = "<URL>"`. This is not the key server of the participants' tokens: the module accepts only tokens issued by `coordinator` for the audience `coordinator`, and only keys from this one.
3. Make Prosody's HTTP port (5280) reachable by the coordinator service, and by nothing else. The module's endpoint lists everyone in every room.

`coordinator/test-deployment/docker-compose.yml` does all of this for the test deployment.

### Tokens for a move

Staff join their station's lounge with a fixed link (`<web URL>/<room name>`) and a staff token that names every room (`room: "*"`). A patient's own token names only their own room, so that a patient cannot open another's by typing it: the move brings the token that opens the destination.

A move sends the participant to another room with a token the service signs: it names the destination room only, carries the participant's own verified identity and role claim, and lasts five minutes (ADR 0009). Prosody must therefore accept it as a participant token:

- add the issuer (`coordinator`) to the accepted issuers (`JWT_ACCEPTED_ISSUERS` on docker-jitsi-meet), and the audience if you changed it;
- serve the service's public key from the key server of your participants' tokens (`JWT_ASAP_KEYSERVER`), at `<URL>/<sha256 of the key id>.pem`. A key server has one set of accepted issuers, so anyone who can write to it can add keys that sign tokens for any room: protect it.

Mind the room claim: it is the room name as Prosody names it, lower-case and URL-encoded.

## The coordinator screen

`https://<deployment>/coordinator/screen` is the coordinator's screen, in Thai, when `COORDINATOR_ISSUER_KEYS` or `COORDINATOR_AUTHMEDPSU_CLIENT_ID` is set. A coordinator signs in with their faculty account (below), or with a token from the hospital's issuer, the same issuer as the participants', that carries the coordinator role marker (`COORDINATOR_COORDINATOR_MARKER`) and a verified `id`. The screen is a form to sign in until then; the data behind it, `GET /screen/api/state`, answers only to such a token, or the service's own session token: the shared bearer secret does not open it (`403`), and neither does a call without a token (`401`). A single sign-on can send the coordinator to `/coordinator/screen#jwt=<token>`; the fragment never reaches a server.

**Before the release that adds roles (ADR 0031):** a token from the hospital's issuer proves who someone is and nothing more, and the account decides the rest. So the issuer's tokens must carry the staff id in `context.user.id`, and a token is refused with `403 not_a_coordinator` unless that staff id has a [coordinator account](#coordinator-accounts). Any system that links to the screen with `#jwt=` must therefore issue its token in the name of someone who has a coordinator account.

With `COORDINATOR_AUTHMEDPSU_CLIENT_ID` set, the sign-in form leads with "เข้าสู่ระบบด้วยบัญชีคณะแพทย์": the faculty's single sign-on, AuthMedPSU (ADR 0022), and the token way is folded under it, or gone without `COORDINATOR_ISSUER_KEYS`. `GET /screen/sign-in` says which ways the page offers. The button opens `/screen/sso`, which sends the browser to AuthMedPSU's login page with a PKCE challenge, the verifier waiting in an `HttpOnly` cookie for 10 minutes. AuthMedPSU comes back to `/screen/sso/callback` with a code; the service trades it, reads the staff id (`sub`) and the name from UserInfo, and, if the staff id has a coordinator account, sends the browser to `/coordinator/screen#jwt=<session token>`. The session token is the service's own and opens the screen's API like the hospital issuer's; it lasts `COORDINATOR_SCREEN_SESSION_HOURS`. Otherwise the screen shows why (`#sso_error=` `cancelled`, `sign_in_expired`, `sso_failed`, `no_identity`, `not_a_coordinator` or `database`). Only the staff id and the name are kept from UserInfo; the service logs each sign-in and refusal with the staff id.

### Coordinator accounts

AuthMedPSU says who someone is, not that they are a coordinator, so the service keeps a list of the staff ids that may sign in, in its database (table `coordinator_accounts`; never swept). Keep it with the command in the service's image, which uses the same database settings as the service:

```sh
docker exec <the coordinator container> node --disable-warning=ExperimentalWarning src/coordinatorAccountsMain.ts add 12345 "<name>"
docker exec <the coordinator container> node --disable-warning=ExperimentalWarning src/coordinatorAccountsMain.ts list
docker exec <the coordinator container> node --disable-warning=ExperimentalWarning src/coordinatorAccountsMain.ts remove 12345
docker exec <the coordinator container> node --disable-warning=ExperimentalWarning src/coordinatorAccountsMain.ts admin 12345
docker exec <the coordinator container> node --disable-warning=ExperimentalWarning src/coordinatorAccountsMain.ts unadmin 12345
```

`admin` and `unadmin` set and clear the administrator flag (ADR 0030): an administrator opens the admin page, `https://<deployment>/coordinator/admin`, from the "จัดการระบบ" button in the screen's header. Accounts that exist are not administrators, so make the first one with `admin`. The command always works; it warns when a `remove` or `unadmin` leaves no administrator. Its changes (`add`, `remove`, `admin`, `unadmin`) go to the audit log named `command-line`, and the admin page's History tab lists them. The admin API (`/admin/api/`) takes only the service's session token of an administrator and asks the database at every request: any other token, the hospital issuer's included, is refused `403` `not_an_administrator`.

The name is optional: each sign-in replaces it with AuthMedPSU's. `list` also says when each last signed in. A removed coordinator's session is refused from their next request (`403` `not_a_coordinator`).

Signed in, the coordinator sees:

- every station as a team (`teams` in `GET /screen/api/state`): its free staff, who are in its lounge, and its busy staff, who are in a patient's room, each with the patient they are with. A staff member counts for the station whose lounge they were last seen in, so one never seen in a lounge is in no team;
- the queue of each stage, the longest-waiting first, with the time each patient has waited and the next patient suggested. A patient whose room holds a station's staff is marked "อยู่ที่ <station>" (`at` on the queue entry) instead of only waiting in the queue of their stage;
- every open room with who is in it, by the name in their token (a patient's room is named by the HN), labelled as a patient's room or as a lounge with its station's stages; the lounges nobody is in are listed as closed; a patient's room that has no open encounter is marked.
- today's figures, opened from the button above the board, of the clinic picked in its filter (`GET /screen/api/today?clinic=<id>`, the whole center without `clinic`): the encounters done today out of those started, the average time from start to done, the longest single stay in one stage, the average of each stage's stays that ended today, and the encounters started and done in each hour. A day runs from midnight to midnight in `COORDINATOR_TIME_ZONE`. An encounter the midnight close ended does not count as done. The figures come from the encounters the service keeps, so they last a restart; the retention sweep deletes by start time, after `COORDINATOR_RETENTION_DAYS`.

Above the board, a strip lists every patient who is in their own room with no encounter, so in no queue: their HN, how long they have waited, what the HIS said of their appointments today ("ไม่มีนัดวันนี้", "พบครบทุกนัดแล้ว" or "อ่านนัดจาก HIS ไม่ได้"; nothing without the HIS, or before it was asked), and a "เข้าคิว" button, which starts their encounter (`POST /screen/api/encounters`), asking which clinic first when the center has more than one (the rooms view's "เริ่ม encounter" asks the same). Nothing records when a patient joined, so the wait (`unqueuedSeconds` on the room in `GET /screen/api/state`) counts from when the service first saw the patient waiting so: it looks every five seconds, keeps this in memory only, forgets it once the patient leaves or has an encounter, and counts from zero again after a restart.

From the screen the coordinator can also act. Every action goes through the same routes as the hospital's system, under `/screen/api/` (`POST /moves`, `POST /encounters`, `POST /encounters/<id>/stage`, `POST /encounters/<id>/doctor`, with the coordinator's token), and the audit log names the coordinator's verified id as the issuer, not `system`:

- start an encounter for a patient's room that has none (the button in the room, marked "ยังไม่มี encounter"). With the HIS read (ADR 0019), such a room also says why it has none: "ไม่มีนัดวันนี้", "นัดวันนี้ครบแล้ว" or "อ่านนัดจาก HIS ไม่ได้";
- move a staff member, by choosing the destination room beside their name: a patient's room or a lounge. Patients are never moved (ADR 0011);
- change an encounter's stage: its card sends it on to the next stage, and the panel that opens from the card sends it to any stage or marks it done ("เสร็จสิ้น"). The panel also sets the doctor, plays and stops waiting videos and sends health questionnaires;
- declare today an [NHSO bypass day](#nhso-authentication), or cancel it the same day, from the bar above the queues;
- join a patient's room themselves, as staff, to attend to the patient (ADR 0024): "เข้าห้อง" on the patient's card in the queue, in their panel, in the strip of patients in no queue and on their room, shown while the patient is in the room. It opens the room in a new tab named after it, so a second click on the same patient brings that tab forward. This one is the screen's own route, `POST /screen/api/rooms/<room>/join`, since it needs the coordinator's name as well as their id: `200` and `{token}`, a token for that room only that lasts five minutes, with the staff role marker and the coordinator's verified identity, which the tab joins with. Refused with `409` and `{error}`: `patient_absent` (the patient is no longer in the room) or `not_a_patients_room` (a lounge). Every call is audited (`kind: join`, the coordinator as `issuer`, the room as a keyed reference in `destination`), refusals too. In the room the coordinator is staff in every respect: the waiting video stops, a staff visit is recorded, and "call next" passes the room by while they are in it.

Above the queue, one list says what needs the coordinator, the most urgent first, and the browser tab's title carries its count: a database the state cannot be read from (`503` with `{"error": "database"}` from `GET /screen/api/state`), rooms that are not recorded (their recorder bot was lost and no other had room), a move that failed or was refused, the patients in their own room with no encounter (the item leads to the strip), the waits over 15 minutes (one item per stage), patients whose NHSO authentication cannot be checked, patients who are not in their own room, patients in examination with no doctor and patients not yet authenticated. The list is the whole center's, whatever the clinic filter shows. Any other item opens the patient's panel, or the rooms view for a move. A failed or refused move stays until the coordinator dismisses it ("รับทราบ"); the screen keeps it, and what was dismissed, in that browser tab only, and drops the moves it keeps, which name people, when the coordinator signs out or the token expires, or another token arrives in the address. A move that ended more than two minutes before a tab was opened is not in its list.

A participant being moved shows as "กำลังย้าย" on every coordinator's screen, and what came of each move is listed in Thai with its reason: moved, cancelled by the participant, refused, or failed. A refusal is also shown at once where the coordinator asked.

It refreshes every two seconds. The coordinators' tokens cross the network over the web server's TLS only.

### Coordinator roles

A session token from sign-in names the account and no role (ADR 0031). The screen asks `GET /screen/api/roles` for the account's roles (id, name, Viewing, Acting) and whether it is an administrator, then trades one with `POST /screen/api/role {role}` for a session token that names the role. The new token keeps the first token's expiry, so switching never lengthens a session. With one role the screen picks it itself; with none it shows "no access granted" (and a link to the admin page for an administrator).

Every other `/screen/api/` route answers `403 no_role_chosen` to a token with no role, and `403 role_withdrawn` when the account no longer holds the role (read from the database on every request; the screen goes back to the picker). The hospital issuer's `#jwt=` token must carry the coordinator's staff id in `context.user.id`: it opens only `GET /roles` and `POST /role` (`403 not_a_coordinator` when the id has no account), and is refused elsewhere. Choosing and switching a role are audit entries of their own, and every coordinator action's audit entry carries the role.

Roles live in `coordinator_roles` and `coordinator_role_holders`. Once, at service start, every existing account is given the role `All centers and stages` (Viewing and Acting both), built from the layout in the database at that moment; seed the layout first, because with accounts but no layout the service waits and logs a warning. This ticket does not yet cut what a role sees or does.

## Web only

The deployment supports the fork's web client only (ADR 0010, ADR 0007). On docker-jitsi-meet:

1. **Breakout rooms off:** set `ENABLE_BREAKOUT_ROOMS=false` on `web`, `prosody` and `jicofo`. The client then has no way to create a breakout room: the buttons are hidden because the server does not support them.
2. **Deep linking off:** set `DISABLE_DEEP_LINKING=true` on `web`, so that a phone opens the link in its browser and not in the mobile app.
3. **Everyone can be moved:** mount `resources/prosody-plugins/mod_muc_require_move_support.lua` into the `prosody` container at `/prosody-plugins-custom/` and set `XMPP_MUC_MODULES=muc_require_move_support`. Prosody then refuses to let a client join a room unless its first presence announces that it obeys moves (the local participant property `coordinatorMoveSupport`, which the fork's web client sets before it joins). The mobile apps and other clients do not, and are refused with "This client cannot be moved between rooms".

   Only the hosts in `muc_require_move_support_exempt_hosts` are exempt, set through `XMPP_MUC_CONFIGURATION` (add it to any `token_verification_allowlist` line you already have there):

   ```
   muc_require_move_support_exempt_hosts = { "auth.meet.example.org"; "recorder.meet.example.org" }
   ```

   Separate the hosts with `;`, not `,`: the docker-jitsi-meet image turns every comma in `XMPP_MUC_CONFIGURATION` into a new line, which breaks the list and stops Prosody from starting.

   List the auth domain (Jicofo, which also covers Jibri) and the recorder bot's hidden domain (`XMPP_HIDDEN_DOMAIN`), written out in full. Without the option the module assumes `auth.<domain>` and `recorder.<domain>`. Every other host must announce move support, the guest domain included. No dial-in is deployed: **adding dial-in (Jigasi) later means adding its host to this list**, otherwise it is refused.

The mobile apps' code stays in the repository; only the deployment refuses them.

### Leaving a room

With the welcome page and the close page both off (`ENABLE_WELCOME_PAGE=false`, `enableClosePage: false`), a participant who leaves a room, by hanging up or because staff ended the meeting for everyone, lands on `static/left.html`, in the meeting's language (the `leftPage` texts in `lang/`). After hanging up, it says that they have left and has a button that rejoins the room they left with the same token, which the meeting keeps in the tab's session storage. After staff ended the meeting for everyone, it says that the consultation has ended, with nothing to rejoin. A move does not go through it: the client navigates straight to the destination.

A patient is also asked the [satisfaction survey](#satisfaction-survey) there.

### Checking a phone's browser by hand

Nothing in the automated suite runs on a phone's browser. Before relying on a deployment, run the [mobile-browser checklist](mobile-browser-checklist.md) on real devices: iOS Safari (current and previous iOS) and Chrome on Android. It has not been run yet.

## Patients are never moderators

A patient is never a moderator, in their own room or anywhere else; staff are, so that they can end a consultation for everyone. Jicofo does not know who is a patient: with JWT authentication it makes everyone with a token a moderator, and a moderator can grant moderator to anyone from the filmstrip or the participants pane. Prosody refuses it instead. On docker-jitsi-meet, mount `resources/prosody-plugins/mod_muc_patient_never_moderator.lua` into the `prosody` container at `/prosody-plugins-custom/`, add it to `XMPP_MUC_MODULES` (`XMPP_MUC_MODULES=muc_require_move_support,muc_patient_never_moderator`), and set its marker in `XMPP_MUC_CONFIGURATION`, the same as `COORDINATOR_PATIENT_MARKER`:

```
muc_patient_marker = "user.hospital_role=patient"
```

Without the option the module does nothing and logs an error when Prosody starts. Prosody logs "Refusing the owner affiliation for a patient in <room>" each time it refuses; Jicofo logs a "Failed to grant ownership" warning once per patient who joins, which is expected.

## The video player's tile

A patient's client gives no menu on the video player's tile, so the patient cannot stop, mute or hide the video. The client finds the video player by its own config option, in the same form as `patientMarker`: `config.videoPlayerMarker = 'user.hospital_role=video_player'`, the same claim as `COORDINATOR_VIDEO_PLAYER_MARKER`.

## NHSO authentication

Each open encounter in a queue on the coordinator's screen shows its patient's NHSO authentication (ADR 0020): "สปสช. ยืนยันแล้ว" (authenticated), "สปสช. ยังไม่ยืนยัน" (not yet), "สปสช. ตรวจไม่ได้" (cannot be checked) or "สปสช. bypass" (a bypass day). It is for the claim, not for care: it never holds an encounter up. The NHSO API's spec has not arrived, so no deployment asks it yet, and every status that is not a bypass is "cannot be checked". While there is no NHSO API to ask, the screen shows no status but "สปสช. bypass": no badge, attention item or panel fact says "cannot be checked", and the chip in the header reads "สปสช." instead of "สปสช. ปกติ". The hospital system's API (`GET /encounters/<id>`) reports every status.

On a day the NHSO API is down, a coordinator declares a **bypass day** from the bar above the queues ("ประกาศ bypass วันนี้"), or the hospital's system with `POST /nhso/bypass`. It covers the whole day in `COORDINATOR_TIME_ZONE` and ends at midnight: every encounter that started that day, before the declaring and after, is of the bypass day. It can be cancelled the same day only ("ยกเลิก bypass"), when it was declared by mistake. Each declaring and cancelling is in the audit log (`kind: "nhso_bypass"`, `action` `declare` or `cancel`, the `day`, the `issuer`), refusals too.

The claims staff get the encounters of the bypass days with `GET /nhso-bypass.csv` (below), opened in a spreadsheet, the times in `COORDINATOR_TIME_ZONE`. The list names patients by HN: hand it on as patient data, under the hospital's PDPA rules. Each export is in the audit log, `kind: "nhso_bypass_export"` with the `count` of encounters. Bypass days older than `COORDINATOR_RETENTION_DAYS` are deleted, as encounters are.

## Satisfaction survey

A patient who has left a room is asked, on `static/left.html`, how the video call was: five faces to tap, then what stood out, an optional rating of four parts of the service (joining, picture and sound, waiting time, the staff's care) from 5 to 1, and suggestions. All of it is optional. The page sends the answers to `/coordinator/survey` with the patient's own token, which the meeting keeps in the tab's session storage, and the service keeps them with the patient's HN. It needs `COORDINATOR_ISSUER_KEYS` and `COORDINATOR_PATIENT_MARKER`: the token must be from the hospital's issuer and carry the patient marker. A staff member's page is not asked: the service answers its token `403`, and the page shows no survey.

The HN is the one of the patient's own room as the service has learned it (`hn_source` `known`). When it has not learned it, it is the room the page says the patient left, unless that is a lounge (`reported`): the patient's page can name any room, so a `reported` HN is the patient's word. The survey is tied to the HN's latest encounter, and to the stage it was in.

The hospital's quality department gets the report as CSV with `GET /surveys.csv` (below), opened in a spreadsheet: the times in `COORDINATOR_TIME_ZONE`, the tags as `picture`, `sound`, `wait` (waited too long), `disconnected`, `explained` (clear explanation) and `kind` (friendly staff), separated by `;`. The report names patients by HN: hand it on as patient data, under the hospital's PDPA rules. Each export is in the audit log, `kind: "survey_export"` with the `count` of surveys, and surveys older than `COORDINATOR_RETENTION_DAYS` are deleted, as encounters are.

| Request | Answer |
|---|---|
| `GET /survey` with `Authorization: Bearer <patient's token>` | `200` when the token may answer the survey; `403` and `{error}` when it is not a patient's (`not_a_patient`) or not valid; `401` without a token; `404` when the deployment has no survey. |
| `POST /survey` with the patient's token and `{"room": "...", "rating": 1-5, "tags": [...], "aspects": {"ease", "quality", "wait", "care": 1-5}, "comment": "..."}` | `201` and `{id}`. `400` for answers that are not a survey; `429` when the same patient sent one less than 30 seconds before. |

## API

Every request carries `Authorization: Bearer <COORDINATOR_API_SECRET>`.

| Request | Answer |
|---|---|
| `POST /encounters` with `{"hn": "...", "visitNumber": "...", "center": "...", "clinic": "..."}` | Only `hn` is required. `201` and the encounter `{id, stage, startedAt}`, with stage `waiting`, after the recorder bot accepted the patient's room. The encounter follows its clinic's pathway, else its center's, else the default one, and stores which. `visitNumber` is the hospital system's number for the visit; several encounters can share one. `400` for a `center` that is not configured or a `clinic` its center does not have. If the HN already has an open encounter: `200` and that encounter, and the recorder bot is asked nothing. `503` if the recorder bot is at capacity or unreachable; nothing is saved then, so the call can be repeated. |
| `GET /encounters/<id>` | The encounter: `hn`, `pathway`, `visitNumber`, `center`, `clinic`, `doctor`, `stage`, `stageName`, `stageStartedAt`, `startedAt`, the stage `history` (every stage it entered, and when, each with its `name`, which is the stage id once the configuration no longer has the stage), `unfinished: true` if it was closed at midnight and not marked done, and, while it is open, `nhso`: the patient's [NHSO authentication](#nhso-authentication), `authenticated`, `not_yet`, `unavailable` or `bypassed`. `404` if there is none. |
| `POST /encounters/<id>/stage` with `{"stage": "intake"}` | Puts the encounter in a stage of its pathway, forward, skipping, or back. `done` closes it. `200` and the encounter; `400` for a stage that is not in the encounter's pathway; `404` for an unknown encounter; `409` if the encounter is done. Moving a participant never changes a stage. |
| `POST /encounters/<id>/video` with `{"video": "intro"}` | Plays a waiting video once in the encounter's own room; `video` is optional, and the default of the encounter's current stage is played without it. `200` and `{video}`; `400` for a video that is not in the catalogue; `404` for an unknown encounter; `409` when a video is already playing, the stage has no default video, or the encounter is done; `503` when the video player cannot play now. |
| `POST /encounters/<id>/video-choice` with `{"stage": "aftercare", "video": "diabetes"}` | Chooses the waiting video the encounter gets at a stage, in place of the stage's default; the coordinator's screen and the hospital's system use it, and staff in the room have their own route under `/staff`. `200`; `400` for a video that is not in the catalogue or a stage that is not in the encounter's pathway; `404` for an unknown encounter; `409` for a done encounter. The choice is kept with the encounter (and deleted with it). Playing uses, in order, the `video` asked for, the encounter's choice for its current stage, and the stage's default. |
| `POST /encounters/<id>/video/stop` | Stops the video playing in the encounter's room. `200`; `409` when none is playing. |
| `POST /encounters/<id>/doctor` with `{"doctor": "<staff identity id>"}` | Sets or changes the encounter's doctor: a staff member's verified identity id (at most 128 characters). `{"doctor": null}` takes the doctor away. The coordinator changes it the same way from the screen. `200` and the encounter; `400` for a `doctor` that is not a non-empty string or null; `404` for an unknown encounter; `409` if the encounter is done. Each call is audited (`kind: doctor`, with the issuer, the new `doctor` and the `previousDoctor`), refusals too. |
| `GET /queues` | `{queues: {<stage id>: [...]}}`: one queue for each stage of the configured pathways but `done` (with the default pathway: `waiting`, `registration`, `intake`, `examination`, `aftercare`, `billing`, `pharmacy`), each the open encounters in that stage, the longest-waiting first, each `{encounterId, hn, enteredAt, waitedSeconds, suggested}`. Only the first of a queue is `suggested`: the system suggests, it never moves anyone itself. `examination` is also given split by doctor: `{examination: {doctors: {<doctor id>: [...]}, unassigned: [...]}}`, the same entries, the longest-waiting first, the first of each doctor's queue `suggested`; `unassigned` lists the patients in examination with no doctor. |
| `GET /rooms` | `200` and `{rooms: [{name, kind, open, station, stages, occupants: [{endpointId, displayName, role, identity, station, supportsMove, cancelledMove}]}]}`: the open rooms, a patient's room named by the HN, and the lounges that nobody is in, with `open: false`. `kind` is `patient` or `lounge`; a lounge has its `station` and that station's `stages`, a list of stage ids. A patient's room with no open encounter has `appointment` once the HIS was asked about it: `none`, `all_seen` or `unreadable` (see "Encounters from appointments"). `role` is `patient` or `staff` by the role markers, `hidden` for the recorder bot and other hidden participants, else `unknown`; `identity` is the verified `{id, name}` when the deployment verifies identities. A staff member's `station` is the one whose lounge they are in, or, in a patient's room, the one whose lounge the service last saw them in (ADR 0011); none while it has never seen them in a lounge. `503` if Prosody cannot be asked. |
| `POST /moves` with `{"from": {"room": "...", "endpointId": "..."}, "to": {"room": "..."}}` | Moves the staff member `endpointId` from the open room `from.room` to the room `to.room`, both as `GET /rooms` names them: into a patient's room that is open, or into a lounge, open or not. Patients are never moved: every stage happens in their own room, and staff come to them (ADR 0011). `202` and `{id, state: "counting_down"}`: the staff member's page counts down five seconds, then enters the destination with a token for it. Or `200` and `{id, state: "refused", reason}`: `participant_not_found`, `patients_never_move` (the participant is a patient), `participant_not_movable` (hidden, or unverified), `destination_not_open` (a patient's room that is closed), `already_being_moved` (the participant's earlier move is still under way). `503` if Prosody cannot be asked. |
| `GET /moves/<id>` | `{id, state, reason}`: `counting_down`, `done` (the same verified identity is in the destination), `cancelled` (the participant pressed "Stay here" during the countdown) or `failed`: `participant_did_not_arrive` (30 seconds after the countdown), `could_not_send_move`, or `patient_moves_retired` (a move of a patient that was still waiting for the recorder bot when the service was updated to ADR 0011). |
| `GET /audit?limit=100` | `{entries}`: the newest audit entries (at most 1000), the newest first. Every move that has ended (`done`, `cancelled`, `refused`, `failed`, with its `reason`) and every stage change (`from`, `to`, `outcome`) has one: `at`, `issuer` (`system` for a call with the bearer secret), `participantId` (the moved participant's verified identity id), `source` and `destination`, `encounterId`. A lounge is named; a patient's room is a keyed reference, `room:` and 16 hexadecimal digits, never the HN (ADR 0005). The service's logs hold no HN either. |
| `GET /surveys.csv?from=...&to=...` | The [satisfaction survey](#satisfaction-survey) report of a period, as a CSV file with a byte order mark: `submitted_at`, `hn`, `hn_source`, `encounter_id`, `stage`, `room` (a lounge's name, or `own_room`), `rating`, `ease`, `quality`, `wait`, `care`, `tags`, `comment`. `from` and `to` are ISO 8601 times, such as `2030-01-01T00:00:00+07:00`; by default, the last 30 days. `400` for a time it cannot read. |
| `GET /nhso/bypass` | `{bypass}`: today's [NHSO bypass day](#nhso-authentication), `{day, declaredAt, declaredBy}`, or `null` when there is none. |
| `POST /nhso/bypass` | Declares today a bypass day. `201` and `{bypass}`; `200` and the day already declared, which is unchanged. |
| `POST /nhso/bypass/cancel` | Cancels today's bypass day. `200` and `{bypass}`, with `cancelledAt` and `cancelledBy`; `409` and `{error: "no_bypass_today"}` when there is none. A past day cannot be cancelled. |
| `GET /nhso-bypass.csv?from=2030-01-01&to=2030-01-31` | The encounters of the bypass days of a period, as a CSV file with a byte order mark, by day and then the oldest first: `day`, `declared_by`, `declared_at`, `encounter_id`, `hn`, `visit_number`, `clinic`, `started_at`. A cancelled day is not listed. `from` and `to` are days in `COORDINATOR_TIME_ZONE`; by default, the 30 days to today. `400` for a day it cannot read. |
| `GET /questionnaires` | `{questionnaires: [{id, title, questions}]}`: the [health questionnaires](#health-questionnaires) the deployment offers. |
| `POST /encounters/<id>/questionnaires` with `{"questionnaire": "<catalogue id>"}` | Sends that questionnaire to the encounter's patient, at any stage; several can be sent. `201` and `{id}` (the id of this sending). `400` for a questionnaire that is not in the catalogue, `404` for an unknown encounter, `409` if the encounter is done, `503` if Prosody cannot be asked. Every sending, and every refusal, is in the audit log (`kind: "questionnaire_sent"`, with the `questionnaire` and the `issuer`). |
| `GET /encounters/<id>/questionnaires` | `{questionnaires: [{id, questionnaire, title, questions, sentAt, sentBy, answers, answeredAt, closedAt}]}`: what was sent during this encounter and nothing of another, oldest first. `answers` is the index (0 or 1) of the chosen choice for each question; none until answered. `closedAt` is set when staff joined the room after it was sent and so it was withdrawn. `404` for an unknown encounter. |
| `GET /health` | `200`, `{active: true, build, status: "ok", openEncounters}` from the instance that holds the active lock, `build` being the commit the image was built from (`COORDINATOR_BUILD`, which the night pipeline checks, ADR 0025); `503`, `{active: false, status: "standby"}` from a standby instance (see "One active instance, with a standby"). |

Encounters are identified by an opaque id. The HN appears only in the body that starts an encounter and in what `GET /encounters/<id>` returns, never in a path or in the service's logs (ADR 0005).

With token authentication (Jicofo authentication), the recorder bot cannot start a room itself: "ready" means it is waiting for the room, and it joins as soon as the patient has opened it. Without it, the bot is in the room before the patient arrives.

## Staff requests

Staff call their next patient, change a patient's stage, and send questionnaires and read the answers, from inside the call (ADR 0012). Their requests are under `/staff` (`/coordinator/staff/...` behind the proxy) and carry the staff member's own token from the hospital's issuer, the one the participants use, as `Authorization: Bearer <token>`. It is verified the way a coordinator's is (`COORDINATOR_ISSUER_KEYS`), and must carry the staff marker (`COORDINATOR_STAFF_MARKER`) and a verified `id`. Without `COORDINATOR_ISSUER_KEYS` or the staff marker there are no staff requests (`404`). The shared bearer secret, and coordinators' and patients' tokens, are refused (`403` and `{error}`; `401` without a token). Every request is in the audit log with the staff member's identity id as `issuer`.

| Request | Answer |
|---|---|
| `POST /staff/encounters/<id>/video-choice` with `{"stage", "video"}`, `POST /staff/encounters/<id>/video` and `POST /staff/encounters/<id>/video/stop` | A staff member's video requests: choose the patient's video for a stage, play the video for the encounter's current stage, and stop it. Each works only while the staff member is in that patient's own room: otherwise `403` and `{error: "not_in_patients_room"}` (audited). Other refusals are the ones of the coordinator's video routes (`{error}` with `400`, `404`, `409` or `503`). A video staff play from inside the room keeps playing after they leave. `GET /staff/me` lists `videos` (the catalogue), `chosenVideo` and `videoPlaying` for the call's controls. |
| `GET /staff/me` | Where the staff member is now: `{where: "lounge", station, queue: {waiting, longestWaitSeconds?, lastJoinedAt?}}` (the patients "next patient" could give them now, as it would choose them: in the station's stages, or the doctor's own queue in examination, with the room open, no staff in it and no move on the way; `lastJoinedAt` is when the latest of them entered the stage, which the client compares to tell a new arrival; no patient data), `{where: "patients_room", station, encounter: {id, stage, stageName}, stages: [{id, name}], questionnaires: [{id, title}]}` (the [questionnaires](#health-questionnaires) the staff member can send, and every stage of the encounter's pathway but `done`, in order), or `{where: "nowhere"}`. `503` if Prosody cannot be asked. |
| `POST /staff/encounters/<id>/stage` with `{"stage": "billing"}` | Puts the encounter in any stage of its pathway but `done`, forward or back. `200` and `{stage, moved}`; the service then moves the staff member to the lounge of their station (`moved`; the client leaves the room after the usual five-second countdown). Refused with `{error}`: `done_is_not_for_staff` (`403`; `done` stays with the coordinator and the hospital's system), `not_in_patients_room` (`403`; the staff member is not in that patient's own room), `stage_not_in_pathway` (`400`), `unknown_encounter` (`404`), `encounter_closed` (`409`). Refusals are audited too. |
| `POST /staff/encounters/<id>/questionnaires` with `{"questionnaire": "<catalogue id>"}` | Sends that [health questionnaire](#health-questionnaires) to the patient, only while the staff member is in that patient's own room. `201` and `{id}`. Refused with `{error}`: `not_in_patients_room` (`403`; also for staff in a lounge or in another patient's room), `unknown_questionnaire` (`400`), `unknown_encounter` (`404`), `encounter_closed` (`409`). Each sending and refusal is in the audit log (`kind: "questionnaire_sent"`) with the staff member's identity id as `issuer`. |
| `GET /staff/encounters/<id>/questionnaires` | `{questionnaires: [...]}`, shaped as the coordinator's `GET /encounters/<id>/questionnaires`: what the patient was sent and has answered during this encounter, and nothing of another. Only for a staff member in that patient's own room, else `403` `not_in_patients_room`; `404` for an unknown encounter. |
| `POST /staff/next` | Calls the next patient: the staff member must be in a station's lounge. The service moves them, as a normal server-issued move with a destination token, into the room of the longest-waiting patient in their station's stage queue (across all its stages, by the time each patient has waited in their current stage, for a station that serves several) whose room has no staff and that no other staff member is being moved to, so two staff pressing at once never get the same patient. A station of `examination` takes from the staff member's own doctor queue (the encounters whose `doctor` is their identity id). `200` and `{encounterId, moved}`; the client leaves the lounge after the usual five-second countdown. Refused with `{error}`: `queue_empty` (`409`; nobody is waiting, and the staff member stays in the lounge), `not_in_lounge` (`403`), `move_refused` (`403`; the move itself was refused, for example because the patient left). Every call is audited (`kind: call_next`, with the staff member as `issuer` and the called `encounterId`), refusals too. |

The client calls them with the participant's own JWT: the stage picker from the patient's room, and the "next patient" button from a station's lounge. It reaches the service at `/coordinator` on its own origin, or at `config.staffApiUrl` when that is set, in the web server's `config.js`.

### What is kept over a restart

The service keeps where each patient's own room is, and each staff member's station, in its database by verified identity id (no HN is added to what is stored beyond the room name), so that they survive a restart; moves under way resume for the time left. The midnight close keeps them. Only the 90-day retention sweep forgets them, and a room or a station that is seen again unchanged counts as fresh for the sweep.

## Staff cannot end, kick or demote in a patient's room

No staff member can end a patient's own room or take the patient out of it, since either would end the consultation mid-encounter (ADR 0011, 0012). In a room with a patient in it, the client hides "end meeting for all" from everyone, and kick and demote-to-visitor for the patient, and Prosody refuses the same three, so that hiding the buttons is not the only guard. Mute and ask-to-unmute stay, and so does every moderator action in a room without a patient (a lounge). Nobody can unmute the patient: staff ask them to.

- Kick and demote-to-visitor are refused by `mod_muc_patient_never_moderator`, with the same `muc_patient_marker`. It now needs `patient_marker.lib.lua` beside it: mount `resources/prosody-plugins/patient_marker.lib.lua` into the `prosody` container at `/prosody-plugins-custom/` too. Kicks by the system (the coordinator service, Jicofo) are not refused.
- "End meeting for all" goes to the `end_conference` component, so `mod_end_conference` refuses it. Give it `patient_marker.lib.lua` the same way. It reads the marker from the MUC component's `muc_patient_marker`. Without a usable marker it logs a warning and any moderator can end any room, as upstream.
- The client hides the buttons by its own config option, in the same form as the marker for the token's `context.user` (`group=` markers do not work there): `config.patientMarker = 'user.hospital_role=patient';` in the web server's `config.js`.
