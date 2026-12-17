# Telemedicine

This fork of Jitsi Meet is used for a hospital's telemedicine service: short video consultations between a patient and hospital staff, recorded as evidence.

## Language

### People

**Patient**:
The person receiving care. They wait, and see the doctor, in their own room, and may be moved to other rooms before and after.
_Avoid_: Client, user, caller

**Staff**:
A hospital employee (doctor, nurse or other) who joins and leaves a consultation to attend to the patient.
_Avoid_: Agent, host, provider

### Consultations

**HN**:
The patient's hospital number, the hospital's identifier for the patient; also the room name.
_Avoid_: Patient ID, MRN

**Room**:
A conference participants meet in: either a patient's own room, named after their HN, or a lounge.
_Avoid_: Meeting, channel

**Consultation**:
One stretch of a patient's own room, from when it opens until it closes, recorded as its own evidence recording. The patient never leaves their own room during an encounter, so a consultation usually spans the whole encounter and can last hours.
_Avoid_: Call, session, meeting, visit

**Staff visit**:
One continuous stretch during which a given staff member is present in a consultation.
_Avoid_: Session, attendance

**Verified identity**:
Who a participant is, as the deployment's authentication vouches for it (the token's user id and name), as opposed to the display name the participant typed.
_Avoid_: User, account, login

**Role marker**:
The token claim and value that make a verified identity staff, or the patient.
_Avoid_: Role mapping, rule

### Recording

**Recorder bot**:
The hidden, non-human participant that records every consultation.
_Avoid_: Jibri, recorder, robot

**Evidence recording**:
Everything kept for one consultation: one media file per participant track plus its timeline.
_Avoid_: Video, recording file

**Review file**:
One video file of a whole consultation, showing every participant side by side with their audio mixed, made from an evidence recording so that a person can watch it. It is not evidence, and it can always be made again.
_Avoid_: Merged recording, Evidence file, Composite

**Timeline**:
The time-ordered record of joins, leaves and tracks within a consultation, including each staff visit.
_Avoid_: Log, history

**Evidence storage root**:
The file storage the hospital provides, where evidence recordings are kept, one folder per consultation under the patient's HN.
_Avoid_: Archive, bucket, upload

**Spool**:
The recorder bot service's own local storage, where a consultation is recorded and finalised before its evidence recording moves to the evidence storage root. While the evidence storage root is unavailable, the evidence recording stays there, spooled, and the service retries the move until it succeeds.
_Avoid_: Cache, temp folder

**Retention period**:
How long evidence recordings are kept: three months by default (ADR 0003). The recorder bot service deletes those whose consultation started earlier.
_Avoid_: Expiry, TTL

**Gap**:
A stretch of a consultation the recorder bot did not record, from when its browser crashed or lost its connection until the relaunched bot was back in the room, or from its worker's last heartbeat until another recorder bot took the consultation over; or until the consultation stopped.
_Avoid_: Outage, hole, downtime

### Scaling

**Worker**:
One running recorder bot service or video player service, on its own host, that the coordinator service hands consultations or waiting videos to (ADR 0014).
_Avoid_: Node, agent, instance, server

**Heartbeat**:
A worker's message to the coordinator service, every few seconds, that it is up, what kind it is, how many it can run and how many it runs now. A worker whose heartbeats stop is lost.
_Avoid_: Registration, check-in, ping

**Draining**:
A worker that runs what it has to the end but gets nothing new, so that its host can be updated or shut down without cutting a consultation.
_Avoid_: Maintenance mode, disabled

**Takeover**:
Another recorder bot joining a consultation whose recorder bot was lost, and recording the rest of it, with a gap for what was missed (ADR 0016). It is the same consultation.
_Avoid_: Failover, restart, new consultation

### Patient flow

**Encounter**:
One patient's attendance at one clinic on one day, through the stages of its pathway, from when it starts until a coordinator or the hospital's system marks it done; staff can change its stage, but not to done. It usually holds one consultation; more when the patient's own room closed and opened again. A patient seen at two clinics in a day has two encounters, sharing one visit number.
_Avoid_: Visit, appointment, case

**Reopening**:
A coordinator taking back the done of an encounter marked done that same day, by a coordinator or by the hospital's system: the encounter returns to the stage it was in before done, at its old place in that stage's queue, as though it had never been done. The done and the reopening are both kept in the audit log. An encounter can be reopened only while its patient has no other open encounter, and never after the day has closed it as unfinished.
_Avoid_: Undo, restore, revert

**Visit number**:
The hospital system's number for a patient's attendance on one day (VN). Each encounter carries it, and several encounters can share one. The HIS has no such number, so an encounter started from an appointment carries the appointment's key instead: its day, clinic code and doctor code, such as `2026-11-25/GYN/205` (ADR 0019).
_Avoid_: Visit ID, encounter ID

**Appointment**:
A patient's booking with a doctor at a clinic on a day, in the HIS. With the HN, its day, clinic code and doctor code identify it. A patient who waits in their own room with an appointment today gets that appointment's encounter without a coordinator starting it (ADR 0019).
_Avoid_: Booking, slot

**Telemed appointment**:
An appointment at one of the service's own clinics, which the HIS knows by its clinic code. The HIS does not mark an appointment as telemed: an appointment at any other clinic is not one, even when the patient joins their own room with it.
_Avoid_: Video appointment, online appointment

**Outstanding appointment**:
A telemed appointment of today whose patient has no encounter at its clinic yet that day, whether or not the patient has joined their own room. An encounter at that clinic serves it however it started: from the appointment, or by a coordinator's hand. Once that encounter starts the appointment is no longer outstanding, even while the patient still waits in a queue. The day is not over, so it is not a missed appointment.
_Avoid_: Pending appointment, missed appointment, no-show

**Layout**:
The centers the service serves, with their clinics, stations and pathways, and the deployment's stages, questionnaires and waiting videos, as administrators keep them. Each part has an id that never changes once it is made; only its name and the rest may. A part that is removed stays known by its id and name, so past encounters can still name it, and its id is never used again.
_Avoid_: Setup, config, rooms file

**Center**:
A part of the hospital with its own staff, stations and coordinators, holding several clinics.
_Avoid_: Department, unit, site

**Clinic**:
A specialty service within a center that a patient attends, such as Tele internal medicine or Tele gynaecology.
_Avoid_: Department, specialty, OPD

**Pathway**:
The stages an encounter goes through, in order, from waiting to done: its clinic's own, else its center's, else the deployment's default.
_Avoid_: Flow, journey, workflow

**Stage**:
One step of an encounter's pathway. The default pathway is waiting, registration, intake, examination, aftercare, billing, pharmacy, then done. Every stage happens in the patient's own room: staff come to the patient, never the other way round. The layout keeps one list of the deployment's stages, each an id and a name; a pathway picks and orders stages from that list, so a stage has the same name in every pathway and center.
_Avoid_: Step, phase, status, pre-consultation, post-consultation

**Registration**:
The first stage after waiting, in which a nurse registers the patient for the visit.
_Avoid_: Check-in, sign-up

**Intake**:
The stage before the doctor, in which a nurse takes the patient's history and the patient is given a doctor.
_Avoid_: Pre-consultation, triage, history taking

**Examination**:
The stage in which the doctor sees the patient, in the patient's own room.
_Avoid_: Consultation, doctor visit

**Aftercare**:
The stage after the doctor, in which a nurse goes through the appointments the doctor made, further instructions and costs.
_Avoid_: Post-consultation, discharge

**Billing**:
The stage in which finance staff settle what the patient pays, including their benefits, while the patient is still in the call. A clinic whose patients pay after the call has no billing stage; they make a payment.
_Avoid_: Cashier

**Charge**:
An amount the HIS records against a patient for a clinic on a day. A patient's unpaid charges of one clinic and one day are paid together.
_Avoid_: Bill, invoice, fee

**Payment**:
What a patient pays after leaving the call, for the unpaid charges of one or more clinic days, and finance staff confirm before the medicines are sent. It is not a stage: the call is over. An encounter's payment is the one that covers its clinic on its day.
_Avoid_: Billing, checkout, cashier

**Slip**:
The bank's record of a transfer, which the patient sends as proof of a payment. Finance staff confirm or reject the payment from it. A patient may send another slip at any time: the latest one counts, and the earlier ones are kept.
_Avoid_: Receipt, proof, evidence

**Pharmacy**:
The last stage before done, in which a pharmacist goes through the patient's medicines with them.
_Avoid_: Dispensary, drug counter

**Health questionnaire**:
Short questions about the patient's health or visit, two answer choices each, that a patient answers alone in their own room, in place of measured vital signs among others. The deployment offers several; staff or a coordinator send one at any stage. The answers belong to the encounter, for the staff who see the patient; an unanswered one holds nobody up.
_Avoid_: Pre-visit questionnaire, vital signs, triage form, screening, satisfaction survey

**Waiting video**:
A medical-education video the hospital provides and the deployment hosts, played into a waiting patient's own room as part of the conference, so the evidence recording holds it; the patient cannot stop it. Each stage has a default one, and a patient can be given another.
_Avoid_: Advert, clip, YouTube video

**Video player**:
The visible, non-human participant that plays a waiting video into a patient's own room.
_Avoid_: Media bot, video bot, recorder bot

**Queue**:
The patients waiting for one stage, longest-waiting first; in examination, the patients waiting for one doctor. It is all a patient's waiting room is: they wait in their own room.
_Avoid_: Waiting list, backlog, virtual waiting room

**Station**:
A center's team of staff for one stage, or for several (such as the nurses before and after the doctor), who serve those stages' patients one at a time by joining each patient's own room. It is not a room; its staff wait in its lounge.
_Avoid_: Staff room, desk, booth, service point

**Lounge**:
A fixed room belonging to one station, where that station's staff wait between patients; being in it is what makes a staff member free at that station. No patient is ever in it, so nothing in it is recorded.
_Avoid_: Break room, home room

**NHSO authentication**:
Whether a patient has authenticated in the NHSO (สปสช.) app for the day, so that the hospital can claim the visit. It is for the claim, not for care: it never holds an encounter up.
_Avoid_: Verification, check-in

**Bypass day**:
A day a coordinator declared the NHSO API down. NHSO then takes every encounter of the day, from midnight to midnight, as authenticated, and the claims staff list them.
_Avoid_: Override, exemption

**Satisfaction survey**:
What a patient answers, if they choose to, about a video call on the page they land on once they have left a room: an overall rating, what stood out, a rating of each part of the service and suggestions. It is kept with the patient's HN, for the hospital's quality department.
_Avoid_: Feedback, review, rating

### Moves

**Coordinator**:
The hospital person who, from one central place, watches the encounters their coordinator access covers and steers them: changes their stage, sets their doctor, sends questionnaires, and decides which room each participant should be in. A coordinator may also join a patient's own room themselves, as staff, to attend to the patient. A center may have several.
_Avoid_: Admin, dispatcher, operator

**Coordinator account**:
A staff id that may sign in to the coordinator's screen with a faculty account through AuthMedPSU. AuthMedPSU says who someone is; the accounts, kept in the coordinator service's database by administrators, say who is a coordinator (ADR 0022).
_Avoid_: User, login, allowlist

**Coordinator access**:
What a coordinator account may see and may do on the coordinator's screen, kept apart as Viewing and Acting. It comes only from the account's coordinator role, the one it works in. An account with no role signs in to an empty screen. Staff and the hospital's system are not limited by it.
_Avoid_: Permission, privilege, scope

**Coordinator role**:
A named set of Viewing and Acting. A coordinator account may hold several roles, but works in one at a time: it chooses which on a page of its own after signing in, before the coordinator's screen.
_Avoid_: Group, profile, permission set

**Viewing**:
The part of coordinator access that says which encounters an account sees: those in the centers and at the stages it lists.
_Avoid_: Read access, visibility

**Acting**:
The part of coordinator access that says on which encounters an account may act: those in the centers and at the stages it lists. It always lies within Viewing.
_Avoid_: Write access, edit rights

**Administrator**:
A coordinator account that may manage coordinator accounts, coordinator roles, which accounts hold which roles, and the layout, and may make other accounts administrators. Being an administrator belongs to the account, not to a role: it does not depend on the role the account works in, and an administrator may hold no role at all. There is always at least one.
_Avoid_: Admin, superuser, owner

**Move**:
Sending one staff member from the room they are in to another room, on a coordinator's or the hospital's system's instruction, or their own when they call the next patient or finish with one. Patients are never moved.
_Avoid_: Transfer, redirect, send to room, join
