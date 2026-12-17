/**
 * The coordinator service: applies the rules module's events one at a time, carries out the commands it returns, and
 * feeds the outcomes back as events. It owns the timers and the polling; the move side effects are in `moveEffects.ts`.
 */
import { randomUUID } from 'node:crypto';

import {
    type IAuditEntry,
    callNextEntry,
    doctorEntry,
    joinEntry,
    moveEntry,
    questionnaireEntry,
    reopenEntry,
    stageEntry,
    unrecordedEntry,
    videoEntry
} from './audit.ts';
import { type IAppointment, type IAppointmentSource, type IDayAppointmentSource, appointmentKey } from './his.ts';
import { currentRole, outsideRole } from './actingRole.ts';
import { signToken } from './jwt.ts';
import { log } from './log.ts';
import { lastMidnight, localDate, nextMidnight } from './midnight.ts';
import { MoveEffects } from './moveEffects.ts';
import { type IBypassDay, type INhsoChecker, type NhsoStatus, bypassCsv, dayOf } from './nhso.ts';
import { type ILayoutRefusal, type ILayoutSource, buildLayout, checkLayout } from './layout.ts';
import { layoutOfStored } from './layoutStorage.ts';
import {
    DONE, EXAMINATION, allStages, findPathway, pathwaysOf, resolvePathway, stageName, strandedStages
} from './pathways.ts';
import type { Prosody } from './prosody.ts';
import {
    type IPatientQuestionnaire,
    type IQuestionnaire,
    type ISentQuestionnaire,
    parseAnswers
} from './questionnaires.ts';
import type { IRecorderBot } from './recorderBot.ts';
import { backendSafeRoomName } from './roomName.ts';
import {
    type IClinic,
    type ILayout,
    type IOccupant,
    type IRoleMarkers,
    type IRoom,
    type ICatalogStage,
    type IStation,
    type IVideo,
    describeRooms,
    sameRoom,
    stationOfLounge,
    stationsOf
} from './rooms.ts';
import { migrateAccess } from './roles.ts';
import {
    type Command,
    type IEncounter,
    type IExaminationQueues,
    type IMove,
    type IQueueEntry,
    type IRoomView,
    type IState,
    type IStep,
    type RulesEvent,
    type Stage,
    examinationQueues,
    learnStaffStations,
    queues,
    stationQueue,
    step
} from './rules.ts';
import { type StoreChange, diffState } from './stateChanges.ts';
import { type IConsultation, type IMoveRecord, type IStore, newMoveRecord } from './store.ts';
import { type ISurvey, type ISurveyAnswers, placeSurvey, surveysCsv } from './surveys.ts';
import { type ITeam, describeTeams, stationsAt } from './teams.ts';
import { type ITelemedToday, TelemedReader } from './telemedReader.ts';
import { DESTINATION_TOKEN_MS, destinationClaims } from './tokens.ts';
import { type IVideoPlayer, VideoPlayerUnavailableError } from './videoPlayer.ts';
import { HEARTBEAT_MS } from './workerRegistry.ts';

/** How long the token a video player joins a room with lasts: it is used at once. */
const VIDEO_PLAYER_TOKEN_MS = 5 * 60_000;

/** Why a coordinator could not join a room. */
export type JoinRefusal = 'not_a_patients_room' | 'patient_absent';

/** The identity the video player joins with. */
const VIDEO_PLAYER_IDENTITY = { id: 'video-player', name: 'Video player' };

/** Why a video could not be played or stopped. */
export type VideoRefusal = 'already_playing' | 'encounter_closed' | 'no_video' | 'not_in_patients_room' | 'not_playing'
    | 'stage_not_in_pathway' | 'unknown_encounter' | 'unknown_video' | 'video_player_unavailable';

/** A video that is playing in a patient's room. */
interface IPlayingVideo {
    encounterId: string;
    room: string;

    /** The staff in the room when it started; only those who join later stop it. */
    staffAtStart: Set<string>;
    videoId: string;
}

/**
 * The states of a move that is under way: it has no audit entry until it ends. `preparing` is a move from when patients
 * were moved, which is failed on resume.
 */
const ACTIVE_MOVE = new Set([ 'counting_down', 'preparing' ]);
const POLL_MS = 1000;

/**
 * How long, in milliseconds, the HIS is not asked again about a patient waiting without an encounter: an appointment
 * made at the counter meanwhile is found this much later (ADR 0019).
 */
const APPOINTMENT_RECHECK_MS = 60_000;

/** What the HIS said of a patient waiting in their room without an encounter (ADR 0019): `IRoom.appointment`. */
type AppointmentOutcome = 'all_seen' | 'none' | 'unreadable';

/** How old a snapshot of the rooms may be when it is shared by staff reads. */
const STAFF_READ_ROOMS_MS = 1000;

/**
 * Whether a patient waits in their own room without an encounter, so that they are in no queue.
 *
 * @param {IRoom} room - A room, with its encounter if it has one.
 * @returns {boolean}
 */
function waitsUnqueued(room: IRoom): boolean {
    return room.kind === 'patient' && room.open && !room.encounterId && room.occupants.some(o => o.role === 'patient');
}

/**
 * Where the patients whose own room is known were seen in those rooms.
 *
 * @param {IState} state - The state.
 * @param {IRoomView[]} rooms - The rooms.
 * @returns {Record<string, string>} The room by verified identity id.
 */
function seenPatientRooms(state: IState, rooms: IRoomView[]): Record<string, string> {
    const seen: Record<string, string> = {};

    for (const room of rooms) {
        if (room.kind !== undefined && room.kind !== 'patient') {
            continue;
        }
        for (const o of room.occupants) {
            if (o.role === 'patient' && o.identity?.id && state.patientRooms[o.identity.id] === room.name) {
                seen[o.identity.id] = room.name;
            }
        }
    }

    return seen;
}

/**
 * Where the staff whose station is known were seen in that station's lounge.
 *
 * @param {IState} state - The state.
 * @param {IRoomView[]} rooms - The rooms.
 * @returns {Record<string, string>} The station by verified identity id.
 */
function seenStaffStations(state: IState, rooms: IRoomView[]): Record<string, string> {
    const seen: Record<string, string> = {};

    for (const room of rooms) {
        if (room.kind !== 'lounge' || !room.station) {
            continue;
        }
        for (const o of room.occupants) {
            if (o.role === 'staff' && o.identity?.id && state.staffStations[o.identity.id] === room.station) {
                seen[o.identity.id] = room.station;
            }
        }
    }

    return seen;
}

/** Where a staff member is, as `GET /staff/me` tells their client. */
export interface IStaffContext {
    /** The video the encounter gets at its current stage: its own choice, else the stage's default. */
    chosenVideo?: string;

    encounter?: { id: string; stage: string; stageName: string; };

    /** In a patient's room: the questionnaires the staff member can send. */
    questionnaires?: { id: string; title: string; }[];

    /**
     * In a lounge: the patients "next patient" could give the staff member now (#24), with no patient data: how many,
     * how long the longest has waited, and when the latest joined, so that the client can tell a new arrival.
     */
    queue?: { lastJoinedAt?: string; longestWaitSeconds?: number; waiting: number; };

    /** The stages the staff member can put the encounter in: every stage of its pathway but `done`. */
    stages?: { id: string; name: string; }[];

    station?: string;

    /** Whether a video plays in the patient's room now. */
    videoPlaying?: boolean;

    /** The waiting videos staff can choose from. */
    videos?: { id: string; title: string; }[];
    where: 'lounge' | 'nowhere' | 'patients_room';
}

export interface IStaffStageResult {
    encounter?: IEncounter;

    /** The staff member's move back to their lounge, if one was asked for. */
    move?: IMove;
    moved: boolean;
    refused?: 'done_is_not_for_staff' | 'encounter_closed' | 'not_in_patients_room' | 'stage_not_in_pathway'
        | 'unknown_encounter';
}

export interface IStaffCallNextResult {
    encounterId?: string;

    /** The staff member's move to the patient's room, if there was a patient to go to. */
    move?: IMove;
    moved: boolean;
    refused?: 'move_refused' | 'not_in_lounge' | 'queue_empty';
}

/**
 * Finds a staff member in the rooms, by verified identity id.
 *
 * @param {IRoom[]} rooms - The rooms.
 * @param {string} id - The staff member's verified identity id.
 * @returns {Object|undefined} The room they are in and their occupant entry.
 */
function findStaff(rooms: IRoom[], id: string): { occupant: IOccupant; room: IRoom; } | undefined {
    for (const room of rooms) {
        const occupant = room.occupants.find(o => o.role === 'staff' && o.identity?.id === id);

        if (occupant) {
            return { occupant, room };
        }
    }

    return undefined;
}

export class CoordinatorService {
    private readonly _opts: {

        /** The HIS, read for each waiting patient's appointments today (ADR 0019). Unset, it is not read. */
        appointments?: IAppointmentSource;
        auditKey: string;

        /** The HIS, read for the day's telemed appointments (ADR 0026). Unset, it is not read for them. */
        dayAppointments?: IDayAppointmentSource;

        /** The recorder bots that have fallen silent; their consultations are taken over (ADR 0016). Unset, none are. */
        lostRecorderBots?: (claimedBy: string[]) => { id: string; lastSeen: Date; }[];

        /** Asks the NHSO API whether patients have authenticated (ADR 0020). Unset, until its spec is here, nothing does. */
        nhso?: INhsoChecker;
        prosody: Prosody;
        recorderBot: IRecorderBot;
        retentionMs: number;
        retentionSweepMs: number;
        roleMarkers: IRoleMarkers;
        signingKey: { kid: string; privateKey: string; };

        /** How old, in milliseconds, a snapshot of the rooms may be for staff reads; 1000 when unset, 0 for none. */
        staffReadRoomsMs?: number;
        store: IStore;
        timeZone: string;
        token: { audience: string; issuer: string; subject: string; };

        /** Where the web server hosts the videos' files; with the video player, it turns the videos on. */
        videoBaseUrl?: string;
        videoPlayer?: IVideoPlayer;
    };

    /** What is kept about each move beside the rules state: who asked, whether it is audited, its deadlines. */
    private readonly _records: Map<string, IMoveRecord>;

    /** The running timers of the moves, by move id and timer. */
    private readonly _timers = new Map<string, NodeJS.Timeout>();
    private _retention?: NodeJS.Timeout;

    private _takeover?: NodeJS.Timeout;

    /** Today's NHSO bypass day as the store holds it, cancelled or not, read once a day (ADR 0020). */
    private _bypass?: { day: string; record?: IBypassDay; };

    /** What the NHSO API said of each open encounter: whether its patient has authenticated (ADR 0020). */
    private readonly _nhsoChecked = new Map<string, boolean>();

    /** Whether the NHSO API could not be asked, the last time it was. */
    private _nhsoDown = false;
    private _nhsoWatch?: NodeJS.Timeout;

    /**
     * What the HIS last said of each patient waiting without an encounter, and when, by room (ADR 0019). A room is
     * forgotten once nobody waits in it without an encounter, so a patient who comes back is looked up again.
     */
    private readonly _appointmentChecks = new Map<string, { at: number; outcome?: AppointmentOutcome; }>();
    private _waitingWatch?: NodeJS.Timeout;
    private _checkingWaiting = false;
    private readonly _telemed: TelemedReader;

    /**
     * When this process first saw each patient who waits in their own room without an encounter, by room. Nothing
     * records when a patient joined, and this is not kept: after a restart their wait counts from zero again.
     */
    private readonly _unqueuedSince = new Map<string, number>();

    /**
     * When this process last handed each consultation to a recorder bot, by consultation id, so that a heartbeat sent
     * before the recorder bot took it does not mark it ended. Kept for two heartbeat periods only.
     */
    private readonly _handedOut = new Map<string, number>();

    /** The videos playing now, by encounter. Not kept over a restart: the video player ends them by itself. */
    private readonly _videos = new Map<string, IPlayingVideo>();
    private _staffRooms?: { at: number; rooms: Promise<IRoom[]>; };
    private _videoWatch?: NodeJS.Timeout;

    private readonly _effects: MoveEffects;
    private _midnight?: NodeJS.Timeout;
    private _poll?: NodeJS.Timeout;
    private _queue: Promise<unknown> = Promise.resolve();
    private _state: IState;

    /** The layout the service holds; it is swapped whole, never edited, so what holds the old one stays whole. */
    private _layout: ILayout;

    /**
     * Creates the service.
     *
     * @param {Object} opts - Its collaborators and settings.
     */
    constructor(opts: CoordinatorService['_opts']) {
        this._opts = opts;
        // The layout is the database's, read when the service starts: on a standby's taking over, that is now (ADR 0029).
        this._layout = buildLayout(layoutOfStored(opts.store.layout()));
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const service = this;

        this._telemed = new TelemedReader({
            // Read at each use: a layout swapped in while the service runs may add or change clinics.
            get clinics() {
                return service._clinics();
            },
            source: opts.dayAppointments,
            store: opts.store,
            timeZone: opts.timeZone
        });
        this._state = opts.store.load();

        // Every account that exists is given its role, once, from the layout now in the database (ADR 0030).
        migrateAccess(opts.store, () => this._layout);

        // A stage that still holds open encounters cannot be taken out of the configuration (ADR 0013).
        const stranded = strandedStages(this._layout, this._state.encounters);

        if (stranded.length) {
            throw new Error('the configuration removes a stage that still holds open encounters: '
                + stranded.map(s => `stage "${s.stage}" holds ${s.count} open encounter${s.count === 1 ? '' : 's'}`).join(', '));
        }
        this._records = opts.store.loadMoveRecords();
        this._effects = new MoveEffects(opts, {
            failSend: moveId => this._commit(step(this._state, {
                at: new Date(), moveId, reason: 'could_not_send_move', type: 'move_failed'
            }).state)
        });
    }

    /**
     * The layout the service holds now.
     *
     * @returns {ILayout}
     */
    get layout(): ILayout {
        return this._layout;
    }

    /**
     * Swaps the layout the service holds for another, without a restart, once the whole of it passes the layout check.
     * What happens next follows the new layout; encounters keep the pathway they have.
     *
     * @param {ILayoutSource} candidate - The new layout.
     * @returns {ILayoutRefusal|undefined} The rule it breaks, and why; undefined when it was swapped in.
     */
    replaceLayout(candidate: ILayoutSource): ILayoutRefusal | undefined {
        const layout = buildLayout(candidate);
        const refusal = checkLayout(layout);

        if (!refusal) {
            this._layout = layout;
        }

        return refusal;
    }

    /**
     * The current state.
     *
     * @returns {IState}
     */
    get state(): IState {
        return this._state;
    }

    /**
     * The deployment's IANA time zone, whose days the encounters, the reports and the NHSO bypass days are counted in.
     *
     * @returns {string}
     */
    get timeZone(): string {
        return this._opts.timeZone;
    }

    /**
     * Reads the rooms from Prosody, with the lounges nobody is in. Each staff member carries their station: the one
     * whose lounge they are in, or, in a patient's room, the one whose lounge they were last seen in (ADR 0011).
     *
     * @returns {Promise<IRoom[]>}
     */
    async rooms(): Promise<IRoom[]> {
        const rooms = describeRooms(await this._opts.prosody.rooms(), this._opts.roleMarkers, this.layout);
        const { staffStations } = learnStaffStations(this._state, rooms);

        if (staffStations !== this._state.staffStations) {
            // Kept after whatever is being applied now, as every change of the state is.
            this._serial(async () => this._commit(learnStaffStations(this._state, rooms)))
                .catch(error => log.error('could not keep the stations of staff', { error: (error as Error).name }));
        }

        const unrecorded = new Set(this._opts.store.consultationsByRecording(false).map(c => c.encounterId));

        const described = rooms.map(room => {
            const encounter = room.kind === 'patient'
                ? this._state.encounters.find(e => e.stage !== 'done'
                    && backendSafeRoomName(e.hn) === backendSafeRoomName(room.name))
                : undefined;
            const occupants = room.kind !== 'patient' ? room.occupants : room.occupants.map(o => {
                const station = o.role === 'staff' && o.identity?.id ? staffStations[o.identity.id] : undefined;

                return station === undefined ? o : { ...o, station };
            });

            if (!encounter) {
                const outcome = room.kind === 'patient'
                    ? this._appointmentChecks.get(backendSafeRoomName(room.name))?.outcome
                    : undefined;

                return outcome ? { ...room, appointment: outcome, occupants } : { ...room, occupants };
            }

            return unrecorded.has(encounter.id)
                ? { ...room, encounterId: encounter.id, occupants, unrecorded: true }
                : { ...room, encounterId: encounter.id, occupants };
        });

        this._noteUnqueued(described);

        return described;
    }

    /**
     * How long a patient has waited in their own room without an encounter, counted from when this process first saw
     * them so, as of the last `rooms()`.
     *
     * @param {string} room - Their room.
     * @returns {number|undefined} In seconds; undefined when no patient waits so in the room.
     */
    unqueuedSeconds(room: string): number | undefined {
        const since = this._unqueuedSince.get(backendSafeRoomName(room));

        return since === undefined ? undefined : Math.floor((Date.now() - since) / 1000);
    }

    /**
     * Remembers since when each patient has been seen waiting without an encounter, and forgets those who no longer do.
     *
     * @param {IRoom[]} rooms - The rooms now.
     * @returns {void}
     */
    private _noteUnqueued(rooms: IRoom[]): void {
        const keys = new Set(rooms.filter(waitsUnqueued).map(r => backendSafeRoomName(r.name)));

        for (const key of this._unqueuedSince.keys()) {
            if (!keys.has(key)) {
                this._unqueuedSince.delete(key);
            }
        }
        for (const key of keys) {
            if (!this._unqueuedSince.has(key)) {
                this._unqueuedSince.set(key, Date.now());
            }
        }
    }

    /**
     * The rooms for a staff member's read (their place, their questionnaires), which their client asks again every few
     * seconds: a snapshot up to a second old (`staffReadRoomsMs`) is shared, so the clients of every staff member in a call
     * do not each force a full dump of Prosody's rooms. Anything that acts on the rooms reads them afresh.
     *
     * @returns {Promise<IRoom[]>}
     */
    private _roomsForStaffRead(): Promise<IRoom[]> {
        const now = Date.now();

        if (!this._staffRooms || now - this._staffRooms.at >= (this._opts.staffReadRoomsMs ?? STAFF_READ_ROOMS_MS)) {
            const snapshot = { at: now, rooms: this.rooms() };

            // A failed dump is not kept for the next reader.
            snapshot.rooms.catch(() => {
                if (this._staffRooms === snapshot) {
                    this._staffRooms = undefined;
                }
            });
            this._staffRooms = snapshot;
        }

        return this._staffRooms.rooms;
    }

    /**
     * Starts an encounter, or returns the open one. Nothing is saved unless the recorder bot accepted the room. The
     * encounter follows its clinic's pathway, else its center's, else the default one (ADR 0013).
     *
     * @param {string} hn - The patient's HN.
     * @param {Object} [where] - What the hospital's system knows of the attendance.
     * @param {string} [where.appointmentTime] - The appointment's time of day, when the HIS's appointment starts it.
     * @param {string} [where.center] - The center; refused when it is not configured.
     * @param {string} [where.clinic] - The clinic; refused when its center does not have it.
     * @param {string} [where.visitNumber] - The hospital system's number for the visit.
     * @returns {Promise<IStep>}
     */
    startEncounter(hn: string, where: {
        appointmentTime?: string; center?: string; clinic?: string; visitNumber?: string;
    } = {}): Promise<IStep> {
        return this._serial(async () => {
            this._opts.store.checkWritable();

            const resolved = resolvePathway(this.layout, where);

            if ('reason' in resolved) {
                return { commands: [], refused: resolved.reason, state: this._state };
            }

            const result = step(this._state, {
                appointmentTime: where.appointmentTime,
                at: new Date(),
                center: resolved.center,
                clinic: resolved.clinic,
                hn,
                pathway: resolved.pathway.id,
                type: 'start_encounter',
                visitNumber: where.visitNumber
            });

            const consultations: StoreChange[] = [];

            for (const command of result.commands) {
                if (command.type === 'record_room') {
                    consultations.push(await this._recordRoom(command));
                }
            }
            this._commit(result.state, consultations);

            return result;
        });
    }

    /**
     * The consultations of an encounter, and so the evidence recordings that belong to it.
     *
     * @param {string} encounterId - The encounter.
     * @returns {IConsultation[]|undefined} The oldest first; undefined when there is no such encounter.
     */
    consultationsOf(encounterId: string): IConsultation[] | undefined {
        if (!this._state.encounters.some(e => e.id === encounterId)) {
            return undefined;
        }

        return this._opts.store.consultationsOf(encounterId);
    }

    /**
     * Asks the recorder bot to record a patient's room as a consultation whose id the coordinator service makes (ADR 0016).
     *
     * @param {Object} command - The `record_room` command.
     * @returns {Promise<StoreChange>} What to keep about the consultation, once the recorder bot accepted the room.
     */
    private async _recordRoom(command: Extract<Command, { type: 'record_room'; }>): Promise<StoreChange> {
        const { recorderBot } = this._opts;

        // The recorder bot answers with the id of the consultation already running in that room, if there is one.
        const startedAt = new Date();
        const id = await recorderBot.recordRoom(command.hn, randomUUID(), { startedAt });

        this._noteHandedOut(id);

        return {
            consultation: {
                encounterId: command.encounterId,
                id,
                recorderBot: recorderBot.workerOf?.(id) ?? recorderBot.workerId ?? 'recorder-bot',
                recording: true,
                startedAt
            },
            kind: 'consultation'
        };
    }

    /**
     * Hands the consultations whose recorder bot is lost to another recorder bot with room, which joins the room and
     * records the rest of the same consultation: what was not recorded since the lost worker's last heartbeat is a
     * gap (ADR 0016). When no recorder bot has room, the consultation stays unrecorded, and the service says so in its
     * log and its audit log; the coordinator's screen shows it from the consultation.
     *
     * @returns {Promise<void>}
     */
    takeOverLostConsultations(): Promise<void> {
        return this._serial(async () => {
            // An ended consultation has nothing left to record: taking it over would send a recorder bot into an empty
            // room, and take the room a live one needs.
            const recording = this._opts.store.consultationsRecordingNow();
            const lost = new Map((this._opts.lostRecorderBots?.(recording.map(c => c.recorderBot)) ?? [])
                .map(w => [ w.id, w.lastSeen ]));

            if (!lost.size) {
                return;
            }

            for (const consultation of recording) {
                const gapSince = lost.get(consultation.recorderBot);
                const encounter = this._state.encounters.find(e => e.id === consultation.encounterId);

                if (!gapSince || !encounter || encounter.stage === DONE) {
                    continue;
                }
                await this._takeOver(consultation, encounter.hn, gapSince);
            }
        }).catch(error => log.error('could not take over the consultations of a lost recorder bot', { error: (error as Error).name }));
    }

    /**
     * Takes one consultation over.
     *
     * @param {IConsultation} consultation - The consultation.
     * @param {string} hn - The patient's HN.
     * @param {Date} gapSince - When its recorder bot was last heard from.
     * @returns {Promise<void>}
     */
    private async _takeOver(consultation: IConsultation, hn: string, gapSince: Date): Promise<void> {
        const { recorderBot } = this._opts;

        try {
            const id = await recorderBot.recordRoom(hn, consultation.id, {
                gapSince, startedAt: consultation.startedAt, takenFrom: consultation.recorderBot
            });
            const taker = recorderBot.workerOf?.(id) ?? recorderBot.workerId ?? 'recorder-bot';

            this._noteHandedOut(consultation.id);
            this._opts.store.apply([ { consultation: { ...consultation, recorderBot: taker }, kind: 'consultation' } ]);
            log.info('took a consultation over from a lost recorder bot', {
                consultation: consultation.id, from: consultation.recorderBot, to: taker
            });
        } catch (error) {
            if ((error as { code?: string; }).code !== 'at_capacity') {
                // Nobody could be reached: try again at the next check.
                log.warn('could not hand a consultation to another recorder bot; will try again', {
                    consultation: consultation.id, reason: (error as Error).message
                });

                return;
            }
            this._opts.store.apply([ { consultation: { ...consultation, recording: false }, kind: 'consultation' } ]);
            this._audit(unrecordedEntry({
                at: new Date(), encounterId: consultation.encounterId, reason: 'no_recorder_bot_has_room'
            }));
            log.error('a consultation is not recorded: its recorder bot is lost and no other has room', {
                consultation: consultation.id, encounter: consultation.encounterId, lostRecorderBot: consultation.recorderBot
            });
        }
    }

    /**
     * Which of the consultations a recorder bot says it is running were given to another recorder bot, so that it
     * stops them when it is heard from again (ADR 0016). It comes from the stored consultations, not from what was
     * done: while the bot reports a consultation that is recording elsewhere it is told again, so a lost answer or a
     * restart of this service does not leave two bots recording the same room.
     *
     * @param {string} workerId - The recorder bot.
     * @param {string[]} running - The ids of the consultations it says it runs.
     * @returns {string[]}
     */
    takenOverFrom(workerId: string, running: string[]): string[] {
        // Whether it has ended since on the recorder bot that took it over does not matter: this one must stop it too.
        return this._opts.store.consultationsByIds(running)
            .filter(c => c.recording && c.recorderBot !== workerId).map(c => c.id);
    }

    /**
     * Marks ended the consultations a recorder bot no longer runs (nobody joined, everyone left, or it was stopped),
     * from the list its heartbeat sends, so that they are never taken over. A consultation handed to it less than two
     * heartbeat periods ago is left alone: the heartbeat may have been sent before the recorder bot took it.
     *
     * @param {string} workerId - The recorder bot.
     * @param {string[]} running - The ids of the consultations it says it runs.
     * @returns {void}
     */
    endConsultationsNotRunning(workerId: string, running: string[]): void {
        const now = Date.now();
        const since = now - (2 * HEARTBEAT_MS);
        const runs = new Set(running);

        this._forgetOldHandOuts(since);

        const ended = this._opts.store.consultationsRecordingNow(workerId)
            .filter(c => !runs.has(c.id) && c.startedAt.getTime() < since && !this._handedOut.has(c.id));

        if (!ended.length) {
            return;
        }
        this._opts.store.apply(ended.map(c => ({ consultation: { ...c, endedAt: new Date(now) }, kind: 'consultation' as const })));
        for (const c of ended) {
            log.info('a consultation ended: its recorder bot no longer runs it', { consultation: c.id, recorderBot: workerId });
        }
    }

    /**
     * Notes that a consultation was handed to a recorder bot now.
     *
     * @param {string} id - The consultation.
     * @returns {void}
     */
    private _noteHandedOut(id: string): void {
        const now = Date.now();

        // Without heartbeats nothing else forgets them.
        this._forgetOldHandOuts(now - (2 * HEARTBEAT_MS));
        this._handedOut.set(id, now);
    }

    /**
     * Forgets the consultations handed out before a time.
     *
     * @param {number} since - The time, in milliseconds.
     * @returns {void}
     */
    private _forgetOldHandOuts(since: number): void {
        for (const [ id, at ] of this._handedOut) {
            if (at < since) {
                this._handedOut.delete(id);
            }
        }
    }

    /**
     * Checks for lost recorder bots now and then, and takes their consultations over.
     *
     * @param {number} [everyMs] - How often.
     * @returns {void}
     */
    startTakeover(everyMs = 5_000): void {
        this._takeover = setInterval(() => void this.takeOverLostConsultations(), everyMs);
        this._takeover.unref();
    }

    /**
     * Looks now and then for patients waiting in their own room without an encounter, so that how long they have waited
     * is counted from about when they came, and, with the HIS, starts the encounter of their appointment today (ADR
     * 0019).
     *
     * @param {number} [everyMs] - How often.
     * @returns {void}
     */
    startWaitingWatch(everyMs = 5_000): void {
        this._waitingWatch = setInterval(() => {
            this.checkWaitingPatients().catch(error =>
                log.warn('could not look for patients waiting without an encounter', { error: (error as Error).name }));
        }, everyMs);
        this._waitingWatch.unref();
    }

    /**
     * Starts the encounter of each patient who waits in their own room without one and has an appointment today that
     * has not had its encounter yet, the earliest first, with the appointment as its visit number and the clinic whose
     * `hisCodes` have the appointment's clinic code (ADR 0019). The HIS is asked about a waiting patient again only
     * after `APPOINTMENT_RECHECK_MS`; what it said shows on the patient's room (`appointment`). Without the HIS, it
     * only looks at the rooms, which notes who waits.
     *
     * @returns {Promise<void>}
     */
    async checkWaitingPatients(): Promise<void> {
        const source = this._opts.appointments;

        if (this._checkingWaiting) {
            return;
        }
        this._checkingWaiting = true;
        try {
            const rooms = await this.rooms();

            if (!source) {
                return;
            }

            const waiting = rooms.filter(waitsUnqueued);
            const keys = new Set(waiting.map(r => backendSafeRoomName(r.name)));

            for (const key of this._appointmentChecks.keys()) {
                if (!keys.has(key)) {
                    this._appointmentChecks.delete(key);
                }
            }
            for (const room of waiting) {
                const key = backendSafeRoomName(room.name);
                const last = this._appointmentChecks.get(key);

                if (!last || Date.now() - last.at >= APPOINTMENT_RECHECK_MS) {
                    const at = Date.now();
                    const outcome = await this._startFromAppointment(room.name, source);

                    this._appointmentChecks.set(key, { at, outcome });
                }
            }
        } finally {
            this._checkingWaiting = false;
        }
    }

    /**
     * Starts the encounter of a waiting patient's next appointment today, if they have one.
     *
     * @param {string} hn - The HN, the name of the patient's room.
     * @param {IAppointmentSource} source - The HIS.
     * @returns {Promise<AppointmentOutcome|undefined>} Nothing when the encounter was started, or could not be.
     */
    private async _startFromAppointment(hn: string, source: IAppointmentSource): Promise<AppointmentOutcome | undefined> {
        let appointments: IAppointment[];

        try {
            appointments = await source.appointments(hn, localDate(new Date(), this._opts.timeZone));
        } catch (error) {
            log.warn('could not read the appointments from the HIS', { error: (error as Error).name });

            return 'unreadable';
        }

        // An appointment whose encounter was started, even if done since, is not started again: a patient with two
        // clinics today gets the second once the first is done (ADR 0013).
        const seen = new Set(this._state.encounters
            .filter(e => backendSafeRoomName(e.hn) === backendSafeRoomName(hn))
            .map(e => e.visitNumber));
        const next = appointments.find(a => !seen.has(appointmentKey(a)));

        if (!next) {
            return appointments.length ? 'all_seen' : 'none';
        }

        try {
            // The time is kept with the encounter, so that nothing asks the HIS again to tell how late the patient is.
            const { refused } = await this.startEncounter(hn,
                { ...this._clinicOf(next), appointmentTime: next.time, visitNumber: appointmentKey(next) });

            if (refused) {
                log.warn('could not start the encounter of an appointment', { reason: refused });
            }
        } catch (error) {
            // The recorder bot could not take the room, say: the room is asked about again after the recheck time.
            log.warn('could not start the encounter of an appointment', { error: (error as Error).name });
        }

        return undefined;
    }

    /**
     * The center and clinic whose `hisCodes` have an appointment's clinic code; none, so the first center's pathway,
     * else.
     *
     * @param {IAppointment} appointment - The appointment.
     * @returns {Object}
     */
    private _clinicOf(appointment: IAppointment): { center?: string; clinic?: string; } {
        for (const center of this.layout.centers) {
            const clinic = center.clinics?.find(c => c.hisCodes?.includes(appointment.clinicCode));

            if (clinic) {
                return { center: center.id, clinic: clinic.id };
            }
        }

        return {};
    }

    /**
     * Starts reading the day's telemed appointments from the HIS (ADR 0026), as `TelemedReader.start` does. Only the
     * active instance has a service, so a standby never reads them.
     *
     * @param {number} everyMs - How often.
     * @returns {void}
     */
    startTelemedReads(everyMs: number): void {
        this._telemed.start(everyMs);
    }

    /**
     * Reads today's telemed appointments from the HIS once, as `TelemedReader.read` does.
     *
     * @returns {Promise<void>}
     */
    readTelemedAppointments(): Promise<void> {
        return this._telemed.read();
    }

    /**
     * Today's telemed appointments, each with where it stands, as `TelemedReader.today` gives them.
     *
     * @param {IRoom[]} rooms - The rooms now, from `rooms()`.
     * @returns {Object|undefined} Nothing when they are not read.
     */
    telemedToday(rooms: IRoom[]): ITelemedToday | undefined {
        return this._telemed.today(this._state.encounters, rooms);
    }

    /**
     * How often the day's telemed appointments are read from the HIS.
     *
     * @returns {number|undefined} In minutes; none before reading has started.
     */
    telemedEveryMinutes(): number | undefined {
        return this._telemed.everyMinutes();
    }

    /**
     * Every center's clinics.
     *
     * @returns {IClinic[]}
     */
    private _clinics(): IClinic[] {
        return this.layout.centers.flatMap(c => c.clinics ?? []);
    }

    /**
     * Puts an encounter in a stage, forward or back; `done` closes it.
     *
     * @param {string} encounterId - The encounter.
     * @param {Stage} stage - The stage.
     * @param {string} issuer - Who asked: `system`, or a coordinator's verified identity id.
     * @returns {Promise<IStep>}
     */
    changeStage(encounterId: string, stage: Stage, issuer: string): Promise<IStep> {
        return this._serial(async () => {
            this._opts.store.checkWritable();

            const at = new Date();
            const encounter = this._state.encounters.find(e => e.id === encounterId);
            const from = encounter?.stage;
            const pathwayStages = encounter && (findPathway(this.layout, encounter.pathway)?.stages ?? []).map(s => s.id);
            const result = step(this._state, { at, encounterId, issuer, pathwayStages, stage, type: 'change_stage' });

            this._commit(result.state);
            this._audit(stageEntry({
                at, encounterId, from, issuer, outcome: result.refused ? 'refused' : 'ok', reason: result.refused, to: stage
            }));

            return result;
        });
    }

    /**
     * Reopens an encounter that was marked done today (ADR 0032): it goes back to the stage before done, at its old
     * place in that stage's queue. Refused, in this order, when there is no such encounter, when it is not done today,
     * when its patient has another open encounter and when the stage before done has left its pathway. Audited.
     *
     * @param {string} encounterId - The encounter.
     * @param {string} issuer - The coordinator's verified identity id.
     * @returns {Promise<Object>} The encounter and its place in its queue, or why it was refused.
     */
    reopenEncounter(encounterId: string, issuer: string): Promise<{
        blocking?: IEncounter;
        encounter?: IEncounter;
        queuePosition?: number;
        refused?: 'hn_has_open_encounter' | 'not_done_today' | 'stage_not_in_pathway' | 'unknown_encounter';
    }> {
        return this._serial(async () => {
            this._opts.store.checkWritable();

            const at = new Date();
            const found = this._state.encounters.find(e => e.id === encounterId);
            const doneAt = found?.stage === DONE && !found.unfinished ? found.history.at(-1)?.at : undefined;
            const doneToday = doneAt !== undefined
                && doneAt.getTime() >= lastMidnight(at, this._opts.timeZone).getTime();
            const result = found && doneToday
                ? step(this._state, { at, encounterId, pathwayStages: this.pathwayStages(found.pathway), type: 'reopen_encounter' })
                : undefined;
            let refused: 'hn_has_open_encounter' | 'not_done_today' | 'stage_not_in_pathway' | 'unknown_encounter' | undefined;

            if (!found) {
                refused = 'unknown_encounter';
            } else if (!result || result.refused === 'not_done') {
                refused = 'not_done_today';
            } else if (result.refused === 'hn_has_open_encounter' || result.refused === 'stage_not_in_pathway') {
                refused = result.refused;
            }
            if (refused || !result?.encounter) {
                this._audit(reopenEntry({ at, encounterId, issuer, outcome: 'refused', reason: refused }));

                return { blocking: result?.blocking, refused };
            }

            this._commit(result.state);
            this._audit(reopenEntry({ at, encounterId, issuer, outcome: 'ok', to: result.encounter.stage }));

            return { encounter: result.encounter, queuePosition: this._queuePlace(result.encounter) };
        });
    }

    /**
     * An open encounter's place in its stage's queue, counted from 1; in examination, in its doctor's queue.
     *
     * @param {IEncounter} encounter - The encounter.
     * @returns {number|undefined}
     */
    private _queuePlace(encounter: IEncounter): number | undefined {
        const now = new Date();
        const entries = encounter.stage === EXAMINATION
            ? (encounter.doctor === undefined
                ? examinationQueues(this._state, now).unassigned
                : examinationQueues(this._state, now).doctors[encounter.doctor])
            : queues(this._state, now, [ encounter.stage ])[encounter.stage];
        const index = entries?.findIndex(e => e.encounterId === encounter.id) ?? -1;

        return index < 0 ? undefined : index + 1;
    }

    /**
     * The encounters marked done today, newest first, for the screen's done lane (ADR 0032): the stage before done,
     * when and by whom, and whether the patient is still in their room. An encounter the midnight close ended is not
     * done.
     *
     * @param {IRoom[]} rooms - The rooms now.
     * @returns {Object[]}
     */
    doneToday(rooms: IRoom[]) {
        const start = lastMidnight(new Date(), this._opts.timeZone).getTime();

        return this._state.encounters
            .filter(e => e.stage === DONE && !e.unfinished && e.history.length > 1
                && (e.history.at(-1)?.at.getTime() ?? 0) >= start)
            .sort((a, b) => b.stageStartedAt.getTime() - a.stageStartedAt.getTime())
            .map(e => {
                const before = e.history[e.history.length - 2];
                const name = (stage: string) => stageName(this.layout, e.pathway, stage);
                const staff = e.doneBy && e.doneBy !== 'system' ? this._opts.store.coordinatorAccount(e.doneBy) : undefined;

                return {
                    appointmentTime: e.appointmentTime,
                    center: e.center,
                    clinic: e.clinic,
                    doctor: e.doctor,
                    doneAt: e.stageStartedAt,
                    doneBy: e.doneBy,
                    doneByName: staff?.name,
                    encounterId: e.id,
                    history: e.history.map(h => ({ ...h, name: name(h.stage) })),
                    hn: e.hn,
                    inRoom: rooms.some(r => r.kind === 'patient' && sameRoom(r.name, e.hn)
                        && r.occupants.some(o => o.role === 'patient')),
                    pathwayStages: this.pathwayStages(e.pathway),
                    stageBefore: before.stage,
                    stageBeforeName: name(before.stage),
                    startedAt: e.startedAt
                };
            });
    }

    /**
     * The health questionnaires the deployment offers.
     *
     * @returns {IQuestionnaire[]}
     */
    questionnaireCatalogue(): IQuestionnaire[] {
        return this.layout.questionnaires ?? [];
    }

    /**
     * The waiting videos of the catalogue, which an encounter's video can be chosen from.
     *
     * @returns {IVideo[]}
     */
    videoCatalogue(): IVideo[] {
        return this.layout.videos ?? [];
    }

    /**
     * The health questionnaires sent to a patient during an encounter, oldest first, with their answers. Only that
     * encounter's: another encounter of the same patient keeps its own.
     *
     * @param {string} encounterId - The encounter.
     * @returns {ISentQuestionnaire[]|undefined} Undefined when there is no such encounter.
     */
    questionnairesOf(encounterId: string): ISentQuestionnaire[] | undefined {
        const encounter = this._state.encounters.find(e => e.id === encounterId);

        return encounter && (encounter.questionnaires ?? []);
    }

    /**
     * Sends a health questionnaire from the catalogue to the patient of an open encounter, at any stage. Several can be
     * sent to one encounter; each is kept apart. The sending is audited.
     *
     * @param {string} encounterId - The encounter.
     * @param {string} questionnaireId - The questionnaire's id in the catalogue.
     * @param {string} issuer - Who sends: `system`, or a coordinator's or staff member's verified identity id.
     * @returns {Promise<Object>} The sending, or why it was refused.
     */
    sendQuestionnaire(encounterId: string, questionnaireId: string, issuer: string): Promise<{
        refused?: 'encounter_closed' | 'unknown_encounter' | 'unknown_questionnaire';
        sent?: ISentQuestionnaire;
    }> {
        return this._serial(async () => {
            const at = new Date();
            const encounter = this._state.encounters.find(e => e.id === encounterId);
            const questionnaire = this.questionnaireCatalogue().find(q => q.id === questionnaireId);
            let refused: 'encounter_closed' | 'unknown_encounter' | 'unknown_questionnaire' | undefined;

            if (!encounter) {
                refused = 'unknown_encounter';
            } else if (encounter.stage === 'done') {
                refused = 'encounter_closed';
            } else if (!questionnaire) {
                refused = 'unknown_questionnaire';
            }
            if (refused || !encounter || !questionnaire) {
                this._audit(questionnaireEntry({
                    at, encounterId, issuer, outcome: 'refused', questionnaire: questionnaireId, reason: refused
                }));

                return { refused };
            }

            const room = await this._roomOf(encounter);
            const sent: ISentQuestionnaire = {
                id: randomUUID(),
                questionnaire: questionnaire.id,
                questions: questionnaire.questions,
                sentAt: at,
                sentBy: issuer,
                staffAtSend: (room?.occupants ?? []).filter(o => o.role === 'staff').map(o => o.endpointId),
                title: questionnaire.title
            };

            this._setQuestionnaires(encounter.id, [ ...encounter.questionnaires ?? [], sent ]);
            this._audit(questionnaireEntry({ at, encounterId, issuer, outcome: 'ok', questionnaire: questionnaire.id }));

            return { sent };
        });
    }

    /**
     * Sends a health questionnaire on a staff member's request (ADR 0012): only while the staff member is in that
     * patient's own room. A refusal is audited with the staff member.
     *
     * @param {string} encounterId - The encounter.
     * @param {string} questionnaireId - The questionnaire's id in the catalogue.
     * @param {Object} staff - The staff member, by verified identity.
     * @param {string} staff.id - The verified identity id.
     * @returns {Promise<Object>} The sending, or why it was refused.
     */
    async staffSendQuestionnaire(encounterId: string, questionnaireId: string, staff: { id: string; }): Promise<{
        refused?: 'encounter_closed' | 'not_in_patients_room' | 'unknown_encounter' | 'unknown_questionnaire';
        sent?: ISentQuestionnaire;
    }> {
        if (this._state.encounters.some(e => e.id === encounterId && e.stage !== DONE)
            && !await this._staffInPatientsRoom(encounterId, staff.id)) {
            this._audit(questionnaireEntry({
                at: new Date(),
                encounterId,
                issuer: staff.id,
                outcome: 'refused',
                questionnaire: questionnaireId,
                reason: 'not_in_patients_room'
            }));

            return { refused: 'not_in_patients_room' };
        }

        return this.sendQuestionnaire(encounterId, questionnaireId, staff.id);
    }

    /**
     * The questionnaires of an encounter with the patient's answers, for a staff member in that patient's own room.
     *
     * @param {string} encounterId - The encounter.
     * @param {Object} staff - The staff member, by verified identity.
     * @param {string} staff.id - The verified identity id.
     * @returns {Promise<Object>} The questionnaires of this encounter only, or why it was refused.
     */
    async staffQuestionnairesOf(encounterId: string, staff: { id: string; }): Promise<{
        questionnaires?: ISentQuestionnaire[];
        refused?: 'not_in_patients_room' | 'unknown_encounter';
    }> {
        const questionnaires = this.questionnairesOf(encounterId);

        if (!questionnaires) {
            return { refused: 'unknown_encounter' };
        }
        if (!await this._staffInPatientsRoom(encounterId, staff.id, true)) {
            return { refused: 'not_in_patients_room' };
        }

        return { questionnaires };
    }

    /**
     * Whether a staff member is in the own room of the patient of an encounter now.
     *
     * @param {string} encounterId - The encounter.
     * @param {string} staffId - The staff member's verified identity id.
     * @param {boolean} [read] - Whether it is for a read, which may use a snapshot of the rooms up to a second old.
     * @returns {Promise<boolean>}
     */
    private async _staffInPatientsRoom(encounterId: string, staffId: string, read = false): Promise<boolean> {
        const here = findStaff(await (read ? this._roomsForStaffRead() : this.rooms()), staffId);

        return here?.room.kind === 'patient' && here.room.encounterId === encounterId;
    }

    /**
     * What a patient's client shows now: the oldest questionnaire sent to the patient's open encounter that they have
     * not answered and that no staff member has joined after. A questionnaire that staff joined after is closed, for
     * good: it holds nobody up.
     *
     * @param {string} identityId - The patient's verified identity id.
     * @returns {Promise<IPatientQuestionnaire|undefined>} Undefined when nothing is waiting for them.
     */
    pendingQuestionnaire(identityId: string): Promise<IPatientQuestionnaire | undefined> {
        return this._serial(async () => {
            const found = await this._questionnaireOf(identityId);
            const open = found?.encounter.questionnaires?.find(q => !q.answeredAt && !q.closedAt);

            return open && { id: open.id, questions: open.questions, title: open.title };
        });
    }

    /**
     * Keeps a patient's answers to a questionnaire that is waiting for them.
     *
     * @param {string} identityId - The patient's verified identity id.
     * @param {string} sentId - The id of the sending.
     * @param {unknown} answers - For each question, the index (0 or 1) of the choice.
     * @returns {Promise<Object>} Why it was refused, if it was.
     */
    answerQuestionnaire(identityId: string, sentId: string, answers: unknown): Promise<{
        refused?: 'invalid_answers' | 'unknown_questionnaire';
    }> {
        return this._serial(async () => {
            const found = await this._questionnaireOf(identityId);
            const sent = found?.encounter.questionnaires?.find(q => q.id === sentId && !q.answeredAt && !q.closedAt);

            if (!found || !sent) {
                return { refused: 'unknown_questionnaire' as const };
            }

            const parsed = parseAnswers(answers, sent.questions);

            if (!parsed) {
                return { refused: 'invalid_answers' as const };
            }
            this._setQuestionnaires(found.encounter.id, (found.encounter.questionnaires ?? [])
                .map(q => q === sent ? { ...q, answeredAt: new Date(), answers: parsed } : q));

            return {};
        });
    }

    /**
     * Finds the open encounter of a patient from where they are now, and closes the questionnaires that staff have
     * joined the room after.
     *
     * @param {string} identityId - The patient's verified identity id.
     * @returns {Promise<Object|undefined>} The encounter as it is after closing; undefined when the patient is in no
     * patient's room that has an open encounter.
     */
    private async _questionnaireOf(identityId: string): Promise<{ encounter: IEncounter; } | undefined> {
        const rooms = describeRooms(await this._opts.prosody.rooms(), this._opts.roleMarkers, this.layout);
        const room = rooms.find(r => r.kind === 'patient'
            && r.occupants.some(o => o.role === 'patient' && o.identity?.id === identityId));
        const encounter = room && this._state.encounters.find(e => e.stage !== 'done' && sameRoom(e.hn, room.name));

        if (!room || !encounter) {
            return undefined;
        }

        const staff = room.occupants.filter(o => o.role === 'staff').map(o => o.endpointId);
        const joined = (q: ISentQuestionnaire) => staff.some(s => !q.staffAtSend.includes(s));

        if (encounter.questionnaires?.some(q => !q.answeredAt && !q.closedAt && joined(q))) {
            const closedAt = new Date();

            this._setQuestionnaires(encounter.id, encounter.questionnaires
                .map(q => !q.answeredAt && !q.closedAt && joined(q) ? { ...q, closedAt } : q));
        }

        return { encounter: this._state.encounters.find(e => e.id === encounter.id) as IEncounter };
    }

    /**
     * Finds an encounter's room among the open rooms.
     *
     * @param {IEncounter} encounter - The encounter.
     * @returns {Promise<IRoom|undefined>}
     */
    private async _roomOf(encounter: IEncounter): Promise<IRoom | undefined> {
        const rooms = describeRooms(await this._opts.prosody.rooms(), this._opts.roleMarkers, this.layout);

        return rooms.find(r => r.kind === 'patient' && sameRoom(r.name, encounter.hn));
    }

    /**
     * Replaces the questionnaires of an encounter and saves.
     *
     * @param {string} encounterId - The encounter.
     * @param {ISentQuestionnaire[]} questionnaires - Its questionnaires.
     * @returns {void}
     */
    private _setQuestionnaires(encounterId: string, questionnaires: ISentQuestionnaire[]): void {
        this._commit({
            ...this._state,
            encounters: this._state.encounters.map(e => e.id === encounterId ? { ...e, questionnaires } : e)
        });
    }

    /**
     * Sets, changes or takes away the doctor of an encounter.
     *
     * @param {string} encounterId - The encounter.
     * @param {string|null} doctor - A staff member's verified identity id; null takes the doctor away.
     * @param {string} issuer - Who asked: `system`, or a coordinator's verified identity id.
     * @returns {Promise<IStep>}
     */
    setDoctor(encounterId: string, doctor: string | null, issuer: string): Promise<IStep> {
        return this._serial(async () => {
            const at = new Date();
            const previousDoctor = this._state.encounters.find(e => e.id === encounterId)?.doctor;
            const result = step(this._state, { at, doctor, encounterId, type: 'set_doctor' });

            this._commit(result.state);
            this._audit(doctorEntry({
                at, doctor: doctor ?? undefined, encounterId, issuer, outcome: result.refused ? 'refused' : 'ok',
                previousDoctor, reason: result.refused
            }));

            return result;
        });
    }

    /**
     * Lets a coordinator join a patient's room from the screen, as staff, to attend to the patient (ADR 0024): gives a
     * token for that one room, under the coordinator's verified identity, with a destination token's lifetime.
     *
     * @param {Object} coordinator - The coordinator's verified identity.
     * @param {string} room - The patient's room.
     * @returns {Promise<{ refused?: JoinRefusal; token?: string; }>}
     */
    async joinRoom(coordinator: { id: string; name?: string; }, room: string): Promise<{ refused?: JoinRefusal; token?: string; }> {
        const { auditKey: key } = this._opts;
        const { layout } = this;
        const audit = (outcome: 'ok' | 'refused', reason?: JoinRefusal) =>
            this._audit(joinEntry({ at: new Date(), issuer: coordinator.id, key, layout, outcome, reason, room }));
        const refuse = (reason: JoinRefusal) => {
            audit('refused', reason);

            return { refused: reason };
        };

        if (stationOfLounge(layout, room)) {
            return refuse('not_a_patients_room');
        }

        const here = (await this.rooms()).find(r => r.kind === 'patient' && sameRoom(r.name, room));

        if (!here?.occupants.some(o => o.role === 'patient')) {
            return refuse('patient_absent');
        }

        const token = signToken({
            claims: destinationClaims({
                ...this._opts.token,
                // A coordinator with no name is shown by their id rather than the meeting's default name.
                identity: { id: coordinator.id, name: coordinator.name || coordinator.id },
                lifetimeMs: DESTINATION_TOKEN_MS,
                markers: this._opts.roleMarkers,
                now: new Date(),
                role: 'staff',
                room
            }),
            ...this._opts.signingKey
        });

        audit('ok');

        return { token };
    }

    /**
     * Plays a waiting video once in an encounter's room: the video asked for, else the encounter's choice for its
     * current stage, else the stage's default. It stops when told to, when a staff member joins after it started, and at
     * its end.
     *
     * @param {string} encounterId - The encounter.
     * @param {string} issuer - Who asked: `system`, or a coordinator's verified identity id.
     * @param {string} [videoId] - A video of the catalogue; unset for the stage's default.
     * @returns {Promise<{ refused?: VideoRefusal; video?: string; }>}
     */
    playVideo(encounterId: string, issuer: string, videoId?: string): Promise<{ refused?: VideoRefusal; video?: string; }> {
        return this._serial(() => this._playVideo(encounterId, issuer, videoId));
    }

    /**
     * Plays a waiting video. Call it inside the serial queue.
     *
     * @param {string} encounterId - The encounter.
     * @param {string} issuer - Who asked.
     * @param {string} [videoId] - A video of the catalogue; unset for the encounter's choice, else the stage's default.
     * @returns {Promise<{ refused?: VideoRefusal; video?: string; }>}
     */
    private async _playVideo(encounterId: string, issuer: string, videoId?: string): Promise<{ refused?: VideoRefusal; video?: string; }> {
        const { videoBaseUrl, videoPlayer } = this._opts;
        const { layout } = this;
        const encounter = this._state.encounters.find(e => e.id === encounterId);
        const chosen = videoId ?? encounter?.videos?.[encounter.stage] ?? findPathway(layout, encounter?.pathway ?? '')
                ?.stages.find(s => s.id === encounter?.stage)?.defaultVideo;
        const video = chosen === undefined ? undefined : layout.videos?.find(v => v.id === chosen);
        const refuse = (refused: VideoRefusal) => {
            this._audit(videoEntry({
                action: 'play', at: new Date(), encounterId, issuer, outcome: 'refused', reason: refused, video: chosen
            }));

            return { refused };
        };

        if (!encounter) {
            return { refused: 'unknown_encounter' as const };
        }
        if (encounter.stage === 'done') {
            return refuse('encounter_closed');
        }
        if (chosen === undefined) {
            return refuse('no_video');
        }
        if (!video) {
            return refuse('unknown_video');
        }
        if (!videoPlayer || !videoBaseUrl) {
            return refuse('video_player_unavailable');
        }
        if (this._videos.has(encounterId)) {
            return refuse('already_playing');
        }

        const room = encounter.hn;
        const staffAtStart = new Set((await this.rooms()).find(r => r.kind === 'patient' && sameRoom(r.name, room))
                ?.occupants.filter(o => o.role === 'staff').map(o => o.endpointId));

        try {
            await videoPlayer.play({
                room,
                token: signToken({
                    claims: destinationClaims({
                        ...this._opts.token,
                        identity: VIDEO_PLAYER_IDENTITY,
                        lifetimeMs: VIDEO_PLAYER_TOKEN_MS,
                        markers: this._opts.roleMarkers,
                        now: new Date(),
                        role: 'video_player',
                        room
                    }),
                    ...this._opts.signingKey
                }),
                videoUrl: new URL(video.file, videoBaseUrl).href
            });
        } catch (error) {
            if (error instanceof VideoPlayerUnavailableError) {
                log.warn('could not play a video', { error: error.code });

                return refuse(error.code === 'already_playing' ? 'already_playing' : 'video_player_unavailable');
            }
            throw error;
        }
        this._videos.set(encounterId, { encounterId, room, staffAtStart, videoId: video.id });
        this._watchVideos();
        this._audit(videoEntry({ action: 'play', at: new Date(), encounterId, issuer, outcome: 'ok', video: video.id }));

        return { video: video.id };
    }

    /**
     * Stops the video playing in an encounter's room.
     *
     * @param {string} encounterId - The encounter.
     * @param {string} issuer - Who asked: `system`, or a coordinator's verified identity id.
     * @returns {Promise<{ refused?: VideoRefusal; }>}
     */
    stopVideo(encounterId: string, issuer: string): Promise<{ refused?: VideoRefusal; }> {
        return this._serial(() => this._stopVideo(encounterId, issuer));
    }

    /**
     * Stops the video playing in an encounter's room. Call it inside the serial queue.
     *
     * @param {string} encounterId - The encounter.
     * @param {string} issuer - Who asked.
     * @returns {Promise<{ refused?: VideoRefusal; }>}
     */
    private async _stopVideo(encounterId: string, issuer: string): Promise<{ refused?: VideoRefusal; }> {
        const playing = this._videos.get(encounterId) ?? await this._adoptPlayingVideo(encounterId);

        if (!playing) {
            this._audit(videoEntry({
                action: 'stop', at: new Date(), encounterId, issuer, outcome: 'refused', reason: 'not_playing'
            }));

            return { refused: 'not_playing' as const };
        }
        await this._endVideo(playing, issuer);

        return {};
    }

    /**
     * Finds a video the video players play in an encounter's room that this service does not know of, as after a
     * restart (the video players' health reports say which room plays), so that it can still be stopped.
     *
     * @param {string} encounterId - The encounter.
     * @returns {Promise<IPlayingVideo|undefined>}
     */
    private async _adoptPlayingVideo(encounterId: string): Promise<IPlayingVideo | undefined> {
        const encounter = this._state.encounters.find(e => e.id === encounterId);

        if (!encounter) {
            return undefined;
        }

        const live = await this._opts.videoPlayer?.playingRooms().catch(() => []);
        const room = live?.find(r => sameRoom(r, encounter.hn));

        return room === undefined ? undefined : { encounterId, room, staffAtStart: new Set(), videoId: '' };
    }

    /**
     * Chooses the waiting video an encounter gets at a stage, in place of the stage's default.
     *
     * @param {string} encounterId - The encounter.
     * @param {Stage} stage - A stage of the encounter's pathway.
     * @param {string} videoId - A video of the catalogue.
     * @param {string} issuer - Who asked: `system`, a coordinator's or a staff member's verified identity id.
     * @returns {Promise<{ refused?: VideoRefusal; }>}
     */
    setVideo(encounterId: string, stage: Stage, videoId: string, issuer: string): Promise<{ refused?: VideoRefusal; }> {
        return this._serial(() => this._setVideo(encounterId, stage, videoId, issuer));
    }

    /**
     * Chooses a video. Call it inside the serial queue.
     *
     * @param {string} encounterId - The encounter.
     * @param {Stage} stage - The stage.
     * @param {string} videoId - The video.
     * @param {string} issuer - Who asked.
     * @returns {Promise<{ refused?: VideoRefusal; }>}
     */
    private async _setVideo(encounterId: string, stage: Stage, videoId: string, issuer: string): Promise<{ refused?: VideoRefusal; }> {
        const { layout } = this;
        const encounter = this._state.encounters.find(e => e.id === encounterId);
        const known = layout.videos?.some(v => v.id === videoId);
        const result = known ? step(this._state, {
            at: new Date(),
            encounterId,
            pathwayStages: (findPathway(layout, encounter?.pathway ?? '')?.stages ?? []).map(s => s.id),
            stage,
            type: 'set_video',
            video: videoId
        }) : undefined;
        const refused = result ? result.refused as VideoRefusal | undefined : 'unknown_video' as const;

        if (result) {
            this._commit(result.state);
        }
        if (encounter) {
            this._audit(videoEntry({
                action: 'choose', at: new Date(), encounterId, issuer, outcome: refused ? 'refused' : 'ok', reason: refused,
                stage, video: videoId
            }));
        }

        return refused ? { refused } : {};
    }

    /**
     * Checks that a staff member is in an encounter's own room. A refusal is audited with the staff member.
     *
     * @param {string} encounterId - The encounter.
     * @param {string} action - What the staff member asked, for the audit.
     * @param {string} staffId - The staff member's verified identity id.
     * @returns {Promise<VideoRefusal|undefined>} Why not, or undefined when they are.
     */
    private async _staffVideoRefusal(encounterId: string, action: 'choose' | 'play' | 'stop', staffId: string): Promise<VideoRefusal | undefined> {
        if (!this._state.encounters.some(e => e.id === encounterId)) {
            return 'unknown_encounter';
        }

        const here = findStaff(await this.rooms(), staffId);

        if (here?.room.kind === 'patient' && here.room.encounterId === encounterId) {
            return undefined;
        }
        this._audit(videoEntry({
            action, at: new Date(), encounterId, issuer: staffId, outcome: 'refused', reason: 'not_in_patients_room'
        }));

        return 'not_in_patients_room';
    }

    /**
     * Chooses an encounter's video for a stage on a staff member's request: only from inside the patient's own room.
     *
     * @param {string} encounterId - The encounter.
     * @param {Stage} stage - The stage.
     * @param {string} videoId - The video.
     * @param {Object} staff - The staff member, by verified identity.
     * @param {string} staff.id - The verified identity id.
     * @returns {Promise<{ refused?: VideoRefusal; }>}
     */
    staffSetVideo(encounterId: string, stage: Stage, videoId: string, staff: { id: string; }): Promise<{ refused?: VideoRefusal; }> {
        return this._serial(async () => {
            const refused = await this._staffVideoRefusal(encounterId, 'choose', staff.id);

            return refused ? { refused } : this._setVideo(encounterId, stage, videoId, staff.id);
        });
    }

    /**
     * Plays an encounter's video on a staff member's request: only from inside the patient's own room. The video keeps
     * playing after the staff member leaves.
     *
     * @param {string} encounterId - The encounter.
     * @param {Object} staff - The staff member, by verified identity.
     * @param {string} staff.id - The verified identity id.
     * @returns {Promise<{ refused?: VideoRefusal; video?: string; }>}
     */
    staffPlayVideo(encounterId: string, staff: { id: string; }): Promise<{ refused?: VideoRefusal; video?: string; }> {
        return this._serial(async () => {
            const refused = await this._staffVideoRefusal(encounterId, 'play', staff.id);

            return refused ? { refused } : this._playVideo(encounterId, staff.id);
        });
    }

    /**
     * Stops an encounter's video on a staff member's request: only from inside the patient's own room.
     *
     * @param {string} encounterId - The encounter.
     * @param {Object} staff - The staff member, by verified identity.
     * @param {string} staff.id - The verified identity id.
     * @returns {Promise<{ refused?: VideoRefusal; }>}
     */
    staffStopVideo(encounterId: string, staff: { id: string; }): Promise<{ refused?: VideoRefusal; }> {
        return this._serial(async () => {
            const refused = await this._staffVideoRefusal(encounterId, 'stop', staff.id);

            return refused ? { refused } : this._stopVideo(encounterId, staff.id);
        });
    }

    /**
     * The videos playing now.
     *
     * @returns {{ encounterId: string; video: string; }[]}
     */
    playingVideos(): { encounterId: string; video: string; }[] {
        return [ ...this._videos.values() ].map(v => ({ encounterId: v.encounterId, video: v.videoId }));
    }

    /**
     * Stops a video and audits who did.
     *
     * @param {IPlayingVideo} playing - The video.
     * @param {string} issuer - Who stopped it.
     * @param {string} [reason] - Why, when it was not asked for.
     * @returns {Promise<void>}
     */
    private async _endVideo(playing: IPlayingVideo, issuer: string, reason?: string): Promise<void> {
        this._videos.delete(playing.encounterId);
        try {
            await this._opts.videoPlayer?.stop(playing.room);
        } catch (error) {
            log.warn('could not stop a video', { error: error instanceof VideoPlayerUnavailableError ? error.code : 'unknown' });
        }
        this._audit(videoEntry({
            action: 'stop', at: new Date(), encounterId: playing.encounterId, issuer, outcome: 'ok', reason, video: playing.videoId || undefined
        }));
    }

    /**
     * Watches the playing videos while there are any: one that has ended is forgotten, and one is stopped when a staff
     * member joins its room after it started.
     *
     * @returns {void}
     */
    private _watchVideos(): void {
        if (this._videoWatch) {
            return;
        }
        this._videoWatch = outsideRole(() => setInterval(() => {
            if (!this._videos.size) {
                clearInterval(this._videoWatch);
                this._videoWatch = undefined;

                return;
            }
            this._serial(async () => {
                const [ rooms, live ] = await Promise.all([ this.rooms(), this._opts.videoPlayer?.playingRooms() ]);

                for (const playing of [ ...this._videos.values() ]) {
                    if (!live?.some(r => sameRoom(r, playing.room))) {
                        this._videos.delete(playing.encounterId);
                        continue;
                    }

                    const joined = rooms.find(r => r.kind === 'patient' && sameRoom(r.name, playing.room))?.occupants
                        .some(o => o.role === 'staff' && !playing.staffAtStart.has(o.endpointId));

                    if (joined) {
                        await this._endVideo(playing, 'system', 'staff_joined');
                    }
                }
            }).catch(() => undefined);
        }, POLL_MS));
        this._videoWatch.unref();
    }

    /**
     * The newest audit entries.
     *
     * @param {number} limit - How many.
     * @returns {IAuditEntry[]}
     */
    audit(limit: number): IAuditEntry[] {
        return this._opts.store.audit(limit);
    }

    /**
     * Keeps a patient's satisfaction survey, tied to their HN and encounter as far as the service knows them.
     *
     * @param {string} identityId - The patient's verified identity id.
     * @param {ISurveyAnswers} answers - What they answered, and the room they left.
     * @returns {ISurvey}
     */
    addSurvey(identityId: string, answers: ISurveyAnswers): ISurvey {
        const { room, ...rest } = answers;
        const survey: ISurvey = {
            ...rest,
            ...placeSurvey({ identityId, layout: this.layout, room, state: this._state }),
            id: randomUUID(),
            submittedAt: new Date()
        };

        this._opts.store.addSurvey(survey);

        return survey;
    }

    /**
     * Writes the report of the surveys submitted in a period, and says in the audit log who exported it: it names
     * patients by their HN.
     *
     * @param {Date} from - The start of the period.
     * @param {Date} to - The end of the period.
     * @param {string} issuer - Who asks: `system`.
     * @returns {string} CSV.
     */
    surveyReport(from: Date, to: Date, issuer: string): string {
        const surveys = this._opts.store.surveys(from, to);

        this._audit({ at: new Date(), count: surveys.length, issuer, kind: 'survey_export', outcome: 'ok' });

        return surveysCsv(surveys, this._opts.timeZone);
    }

    /**
     * Today's NHSO bypass day, if a coordinator declared one and it was not cancelled (ADR 0020). It ends at midnight in
     * the deployment's time zone, as NHSO's rule does.
     *
     * @returns {IBypassDay|undefined}
     */
    bypassToday(): IBypassDay | undefined {
        const today = dayOf(new Date(), this._opts.timeZone);

        if (this._bypass?.day !== today) {
            this._bypass = { day: today, record: this._opts.store.bypassDays(today, today)[0] };
        }

        return this._bypass.record?.cancelledAt ? undefined : this._bypass.record;
    }

    /**
     * Declares today an NHSO bypass day: the NHSO API is down, and every visit of the day is claimed as authenticated.
     * It covers the whole day, the encounters before it and after, not one patient. Audited, refusals too.
     *
     * @param {string} issuer - Who declares it: a coordinator's verified identity id, or `system`.
     * @returns {Promise<Object>} The day, and whether this request declared it.
     */
    declareBypass(issuer: string): Promise<{ created: boolean; day: IBypassDay; }> {
        return this._serial(async () => {
            const held = this.bypassToday();
            const at = new Date();

            if (held) {
                this._audit({ action: 'declare', at, day: held.day, issuer, kind: 'nhso_bypass', outcome: 'refused',
                    reason: 'already_declared' });

                return { created: false, day: held };
            }

            const day: IBypassDay = { day: dayOf(at, this._opts.timeZone), declaredAt: at, declaredBy: issuer };

            this._opts.store.checkWritable();
            this._opts.store.putBypassDay(day);
            this._bypass = { day: day.day, record: day };
            this._audit({ action: 'declare', at, day: day.day, issuer, kind: 'nhso_bypass', outcome: 'ok' });
            log.info('NHSO bypass day declared', { day: day.day });

            return { created: true, day };
        });
    }

    /**
     * Cancels today's NHSO bypass day, declared by mistake: only on the day itself. Audited, refusals too.
     *
     * @param {string} issuer - Who cancels it.
     * @returns {Promise<Object>} The cancelled day, or why there was none to cancel.
     */
    cancelBypass(issuer: string): Promise<{ day?: IBypassDay; refused?: 'no_bypass_today'; }> {
        return this._serial(async () => {
            const held = this.bypassToday();
            const at = new Date();

            if (!held) {
                this._audit({ action: 'cancel', at, day: dayOf(at, this._opts.timeZone), issuer, kind: 'nhso_bypass',
                    outcome: 'refused', reason: 'no_bypass_today' });

                return { refused: 'no_bypass_today' };
            }

            const day: IBypassDay = { ...held, cancelledAt: at, cancelledBy: issuer };

            this._opts.store.checkWritable();
            this._opts.store.putBypassDay(day);
            this._bypass = { day: day.day, record: day };
            this._audit({ action: 'cancel', at, day: day.day, issuer, kind: 'nhso_bypass', outcome: 'ok' });
            log.info('NHSO bypass day cancelled', { day: day.day });

            return { day };
        });
    }

    /**
     * The list of the encounters of the bypass days in a period, for the claims staff (ADR 0020): CSV, each encounter
     * with its day and who declared it. An encounter is of the day it started on. Every export is audited.
     *
     * @param {string} from - The first day, as `YYYY-MM-DD`.
     * @param {string} to - The last day.
     * @param {string} issuer - Who asked.
     * @returns {string}
     */
    bypassReport(from: string, to: string, issuer: string): string {
        const days = new Map(this._opts.store.bypassDays(from, to).filter(d => !d.cancelledAt).map(d => [ d.day, d ]));
        const encounters = this._state.encounters
            .map(e => ({ day: days.get(dayOf(e.startedAt, this._opts.timeZone)), e }))
            .filter((x): x is { day: IBypassDay; e: IEncounter; } => Boolean(x.day))
            .sort((a, b) => a.day.day.localeCompare(b.day.day) || a.e.startedAt.getTime() - b.e.startedAt.getTime())
            .map(({ day, e }) => ({
                clinic: e.clinic, day, encounterId: e.id, hn: e.hn, startedAt: e.startedAt, visitNumber: e.visitNumber
            }));

        this._audit({ at: new Date(), count: encounters.length, day: from, issuer, kind: 'nhso_bypass_export',
            lastDay: to, outcome: 'ok' });

        return bypassCsv(encounters, this._opts.timeZone);
    }

    /**
     * Says whether there is an NHSO API to ask. Without one, no status is known except a declared bypass day.
     *
     * @returns {boolean}
     */
    checksNhso(): boolean {
        return Boolean(this._opts.nhso);
    }

    /**
     * The NHSO authentication of each open encounter, for the coordinator's screen (ADR 0020): `authenticated` once the
     * API said so, else `bypassed` on a bypass day, else `unavailable` while the API cannot be asked (or there is none,
     * or it was not asked yet), else `not_yet`. It never holds an encounter up.
     *
     * @returns {Record<string, NhsoStatus>} By encounter id.
     */
    nhsoStatuses(): Record<string, NhsoStatus> {
        const bypassed = Boolean(this.bypassToday());
        const status = (id: string): NhsoStatus => {
            const known = this._nhsoChecked.get(id);

            if (known) {
                return 'authenticated';
            }
            if (bypassed) {
                return 'bypassed';
            }

            return !this._opts.nhso || this._nhsoDown || known === undefined ? 'unavailable' : 'not_yet';
        };

        return Object.fromEntries(this._state.encounters.filter(e => e.stage !== 'done').map(e => [ e.id, status(e.id) ]));
    }

    /**
     * Asks the NHSO API about each open encounter whose patient has not authenticated yet (ADR 0020). It stops at the
     * first that cannot be asked, and the statuses say `unavailable` until the API answers again.
     *
     * @returns {Promise<void>}
     */
    async checkNhso(): Promise<void> {
        const checker = this._opts.nhso;

        if (!checker) {
            return;
        }

        const open = this._state.encounters.filter(e => e.stage !== 'done');
        const ids = new Set(open.map(e => e.id));

        for (const id of this._nhsoChecked.keys()) {
            if (!ids.has(id)) {
                this._nhsoChecked.delete(id);
            }
        }
        for (const e of open.filter(o => !this._nhsoChecked.get(o.id))) {
            try {
                this._nhsoChecked.set(e.id, await checker.authenticated({
                    day: dayOf(e.startedAt, this._opts.timeZone), hn: e.hn, visitNumber: e.visitNumber
                }));
            } catch (error) {
                if (!this._nhsoDown) {
                    log.warn('the NHSO API cannot be asked', { error: (error as Error).name });
                }
                this._nhsoDown = true;

                return;
            }
        }
        this._nhsoDown = false;
    }

    /**
     * Asks the NHSO API now and then, once a checker is configured (ADR 0020).
     *
     * @param {number} [everyMs] - How often.
     * @returns {void}
     */
    startNhso(everyMs = 30_000): void {
        this._nhsoWatch = setInterval(() => void this.checkNhso(), everyMs);
        this._nhsoWatch.unref();
    }

    /**
     * The queues of the stages: the open encounters in each, the longest-waiting first.
     *
     * @param {IRoom[]} [rooms] - The rooms now; with them, an encounter whose room holds a station's staff names the
     * station in `at`, which is where the patient is, rather than in the queue.
     * @returns {Queues}
     */
    queues(rooms?: IRoom[]) {
        const result = queues(this._state, new Date(), this.stages().map(s => s.id));

        if (!rooms) {
            return result;
        }

        const at = stationsAt(this.teams(rooms));

        return Object.fromEntries(Object.entries(result).map(([ stage, entries ]) =>
            [ stage, entries.map(e => at[e.encounterId] ? { ...e, at: at[e.encounterId] } : e) ]));
    }

    /**
     * The stations as teams: the free staff in each lounge, and the busy staff with the patient they are with.
     *
     * @param {IRoom[]} rooms - The rooms now, from `rooms()`.
     * @returns {ITeam[]}
     */
    teams(rooms: IRoom[]): ITeam[] {
        return describeTeams(this.layout, rooms);
    }

    /**
     * Examination's queue split by doctor, with the patients who have no doctor yet. Each entry names the patient's HN,
     * for the readers that are allowed to see it.
     *
     * @param {IRoom[]} [rooms] - The rooms now; with them, an entry names in `at` the stations whose staff are in the
     * patient's room, as `queues` does.
     * @returns {Object}
     */
    examinationQueues(rooms?: IRoom[]): { doctors: Record<string, (IQueueEntry & { hn?: string; })[]>;
        unassigned: (IQueueEntry & { hn?: string; })[]; } {
        const split: IExaminationQueues = examinationQueues(this._state, new Date());
        const at = rooms ? stationsAt(this.teams(rooms)) : {};
        const named = (entries: IQueueEntry[]) => entries.map(e => ({
            ...e,
            ...at[e.encounterId] ? { at: at[e.encounterId] } : {},
            hn: this._state.encounters.find(x => x.id === e.encounterId)?.hn
        }));

        return {
            doctors: Object.fromEntries(Object.entries(split.doctors).map(([ doctor, entries ]) => [ doctor, named(entries) ])),
            unassigned: named(split.unassigned)
        };
    }

    /**
     * The center's clinics, in the configuration's order, each with its name: its id when it has none.
     *
     * @returns {Object[]}
     */
    clinics(): { id: string; name: string; }[] {
        return this._clinics().map(({ id, name }) => ({ id, name: name ?? id }));
    }

    /**
     * Every center with its shown name and those of its pathways and stations, each falling back to its id.
     *
     * @returns {Object[]}
     */
    centers(): {
        id: string;
        name: string;
        pathways: { id: string; name: string; }[];
        stations: { id: string; name: string; }[];
    }[] {
        const shown = ({ id, name }: { id: string; name?: string; }) => ({ id, name: name ?? id });

        return this.layout.centers.map(center => ({
            ...shown(center),
            pathways: pathwaysOf(center).map(shown),
            stations: center.stations.map(shown)
        }));
    }

    /**
     * The stages of a pathway, in order, from `waiting` to `done`.
     *
     * @param {string} pathway - The pathway's id.
     * @returns {string[]} The stage ids; none when the pathway is not configured.
     */
    pathwayStages(pathway: string): string[] {
        return (findPathway(this.layout, pathway)?.stages ?? []).map(s => s.id);
    }

    /**
     * The stages of the configured pathways, each once, with their names: what the coordinator's screen draws.
     *
     * @returns {ICatalogStage[]}
     */
    stages(): ICatalogStage[] {
        return allStages(this.layout);
    }

    /**
     * Describes an encounter for a reader: each stage of its history with its name, which is its id once the
     * configuration no longer has the stage.
     *
     * @param {string} encounterId - The encounter.
     * @returns {Object|undefined} Undefined when there is no such encounter.
     */
    describeEncounter(encounterId: string): (Omit<IEncounter, 'history'> & {
        history: { at: Date; name: string; stage: string; }[];
        stageName: string;
    }) | undefined {
        const encounter = this._state.encounters.find(e => e.id === encounterId);

        if (!encounter) {
            return undefined;
        }

        const name = (stage: string) => stageName(this.layout, encounter.pathway, stage);

        return {
            ...encounter,
            history: encounter.history.map(h => ({ ...h, name: name(h.stage) })),
            stageName: name(encounter.stage)
        };
    }

    /**
     * Closes the day's encounters at every midnight of the configured time zone, from now on.
     *
     * @returns {void}
     */
    startDayEnds(): void {
        const arm = () => {
            const delay = nextMidnight(new Date(), this._opts.timeZone).getTime() - Date.now();

            this._midnight = setTimeout(() => {
                this._telemed.deleteEarlierDays();
                this._serial(async () => this._commit(step(this._state, { at: new Date(), type: 'close_day' }).state))
                    .catch(error => log.error('could not close the day', { error: (error as Error).name }))
                    .finally(arm);
            }, delay);
            this._midnight.unref();
        };

        arm();
    }

    /**
     * Asks to move a participant.
     *
     * @param {Object} request - Who to move, from which room to which.
     * @param {string} issuer - Who asked: `system`, or a coordinator's verified identity id.
     * @returns {Promise<IMove>}
     */
    requestMove(request: { endpointId: string; fromRoom: string; toRoom: string; }, issuer: string): Promise<IMove> {
        return this._serial(() => this._startMove(request, issuer));
    }

    /**
     * Where a staff member is now, for their client: in a station's lounge, in a patient's room with the encounter
     * and the stages they can pick, or nowhere the service knows.
     *
     * @param {Object} staff - The staff member, by verified identity.
     * @param {string} staff.id - The verified identity id.
     * @returns {Promise<IStaffContext>}
     */
    async staffContext(staff: { id: string; }): Promise<IStaffContext> {
        const rooms = await this._roomsForStaffRead();
        const here = findStaff(rooms, staff.id);

        if (!here) {
            return { where: 'nowhere' };
        }
        if (here.room.kind === 'lounge') {
            const station = stationsOf(this.layout).find(s => s.id === here.room.station);
            const callable = station ? this._callable(station, staff.id, rooms, new Date()).map(c => c.entry) : [];
            const latest = Math.max(...callable.map(e => e.enteredAt.getTime()));

            return {
                queue: callable.length
                    ? {
                        lastJoinedAt: new Date(latest).toISOString(),
                        longestWaitSeconds: Math.max(...callable.map(e => e.waitedSeconds)),
                        waiting: callable.length
                    }
                    : { waiting: 0 },
                station: here.room.station,
                where: 'lounge'
            };
        }

        const encounter = this.describeEncounter(here.room.encounterId ?? '');

        if (!encounter) {
            return { where: 'nowhere' };
        }

        const open = this._state.encounters.find(e => e.id === encounter.id);

        return {
            chosenVideo: open?.videos?.[encounter.stage] ?? findPathway(this.layout, encounter.pathway)?.stages
                .find(s => s.id === encounter.stage)?.defaultVideo,
            encounter: { id: encounter.id, stage: encounter.stage, stageName: encounter.stageName },
            videoPlaying: this._videos.has(encounter.id),
            videos: (this.layout.videos ?? []).map(({ id, title }) => ({ id, title })),
            stages: (findPathway(this.layout, encounter.pathway)?.stages ?? [])
                .filter(s => s.id !== DONE)
                .map(({ id }) => ({ id, name: stageName(this.layout, encounter.pathway, id) })),
            questionnaires: this.questionnaireCatalogue().map(({ id, title }) => ({ id, title })),
            station: here.occupant.station,
            where: 'patients_room'
        };
    }

    /**
     * Puts an encounter in a stage on a staff member's request (ADR 0012): any stage of its pathway but `done`, and
     * only while the staff member is in that patient's own room. Afterwards the staff member is moved to the lounge of
     * their station. Every request is audited with the staff member's identity.
     *
     * @param {string} encounterId - The encounter.
     * @param {Stage} stage - The stage.
     * @param {Object} staff - The staff member, by verified identity.
     * @param {string} staff.id - The verified identity id.
     * @returns {Promise<IStaffStageResult>}
     */
    staffChangeStage(encounterId: string, stage: Stage, staff: { id: string; }): Promise<IStaffStageResult> {
        return this._serial(async () => {
            this._opts.store.checkWritable();

            const at = new Date();
            const encounter = this._state.encounters.find(e => e.id === encounterId);
            const here = findStaff(await this.rooms(), staff.id);
            let refused: IStaffStageResult['refused'];

            if (!encounter) {
                refused = 'unknown_encounter';
            } else if (encounter.stage === DONE) {
                refused = 'encounter_closed';
            } else if (stage === DONE) {
                refused = 'done_is_not_for_staff';
            } else if (here?.room.kind !== 'patient' || here.room.encounterId !== encounter.id) {
                refused = 'not_in_patients_room';
            }

            const result = refused ? undefined : step(this._state, {
                at,
                encounterId,
                pathwayStages: (findPathway(this.layout, encounter?.pathway ?? '')?.stages ?? []).map(s => s.id),
                stage,
                type: 'change_stage'
            });

            refused ??= result?.refused as IStaffStageResult['refused'];
            if (result) {
                this._commit(result.state);
            }
            this._audit(stageEntry({
                at,
                encounterId,
                from: encounter?.stage,
                issuer: staff.id,
                outcome: refused ? 'refused' : 'ok',
                reason: refused,
                to: stage
            }));
            if (refused || !here) {
                return { moved: false, refused };
            }

            // Free for the next patient at once: back to the lounge of their station.
            const lounge = stationsOf(this.layout).find(s => s.id === here.occupant.station)?.lounge;

            if (!lounge) {
                return { encounter: result?.encounter, moved: false };
            }

            const move = await this._startMove({
                endpointId: here.occupant.endpointId, fromRoom: here.room.name, toRoom: lounge
            }, staff.id);

            return { encounter: result?.encounter, move, moved: move.state === 'counting_down' };
        });
    }

    /**
     * The patients "next patient" could give a staff member of a station now, the longest-waiting first: those in the
     * station's stages (in examination, the doctor's own queue) whose room is open, has no staff and is no pending
     * move's destination (ADR 0018). Calling the next patient takes the first; the lounge's queue count is all of them
     * (#24).
     *
     * @param {IStation} station - The staff member's station.
     * @param {string} staffId - The staff member's verified identity id.
     * @param {IRoom[]} rooms - The rooms now.
     * @param {Date} at - When.
     * @returns {Object[]} Each patient's queue entry and room.
     */
    private _callable(station: IStation, staffId: string, rooms: IRoom[], at: Date): { entry: IQueueEntry; room: IRoom; }[] {
        const entries = stationQueue(this._state, at, { staffId, stages: station.stages },
            allStages(this.layout).map(s => s.id));
        const pending = new Set(this._state.moves.filter(m => ACTIVE_MOVE.has(m.state)).map(m => m.destination));
        const callable: { entry: IQueueEntry; room: IRoom; }[] = [];

        for (const entry of entries) {
            const room = rooms.find(r => r.kind === 'patient' && r.encounterId === entry.encounterId);

            if (room?.open && !pending.has(room.name) && !room.occupants.some(o => o.role === 'staff')) {
                callable.push({ entry, room });
            }
        }

        return callable;
    }

    /**
     * Moves a staff member in a station's lounge to the longest-waiting patient of the station's stages whose room has
     * no staff (ADR 0012, ADR 0018). In examination the staff member takes from their own doctor queue. A patient that another
     * staff member is being moved to counts as having staff, so two staff never get the same patient. With nobody
     * waiting there is no move. Every request is audited with the staff member's identity.
     *
     * @param {Object} staff - The staff member, by verified identity.
     * @param {string} staff.id - The verified identity id.
     * @returns {Promise<IStaffCallNextResult>}
     */
    staffCallNext(staff: { id: string; }): Promise<IStaffCallNextResult> {
        return this._serial(async () => {
            this._opts.store.checkWritable();

            const at = new Date();
            const rooms = await this.rooms();
            const here = findStaff(rooms, staff.id);
            const station = here?.room.kind === 'lounge'
                ? stationsOf(this.layout).find(s => s.id === here.room.station)
                : undefined;
            let refused: IStaffCallNextResult['refused'];
            let target: { encounterId: string; room: IRoom; } | undefined;

            if (!here || !station) {
                refused = 'not_in_lounge';
            } else {
                const first = this._callable(station, staff.id, rooms, at)[0];

                target = first && { encounterId: first.entry.encounterId, room: first.room };
                refused = target ? undefined : 'queue_empty';
            }

            if (!here || !target) {
                this._audit(callNextEntry({ at, issuer: staff.id, outcome: 'refused', reason: refused }));

                return { moved: false, refused };
            }

            const move = await this._startMove({
                endpointId: here.occupant.endpointId, fromRoom: here.room.name, toRoom: target.room.name
            }, staff.id);
            const moved = move.state === 'counting_down';

            this._audit(callNextEntry({
                at,
                encounterId: target.encounterId,
                issuer: staff.id,
                outcome: moved ? 'ok' : 'refused',
                reason: moved ? undefined : move.reason
            }));

            return { encounterId: target.encounterId, move, moved, refused: moved ? undefined : 'move_refused' };
        });
    }

    /**
     * Starts a move. Call it inside the serial queue.
     *
     * @param {Object} request - Who to move, from which room to which.
     * @param {string} issuer - Who asked: `system`, or a verified identity id.
     * @returns {Promise<IMove>}
     */
    private async _startMove(request: { endpointId: string; fromRoom: string; toRoom: string; }, issuer: string): Promise<IMove> {
        // A move is audited, so it is not made while the database cannot keep the audit entry.
        this._opts.store.checkWritable();

        const rooms = await this.rooms();
        const named = (name: string) => rooms.find(r => backendSafeRoomName(r.name) === backendSafeRoomName(name))
            ?.name ?? name;
        const moveId = randomUUID();

        this._records.set(moveId, newMoveRecord(issuer, issuer === 'system' ? undefined : currentRole()));

        const result = await this._apply({
            at: new Date(),
            endpointId: request.endpointId,
            fromRoom: named(request.fromRoom),
            rooms,
            toRoom: named(request.toRoom),
            type: 'request_move'
        }, rooms, () => moveId);

        this._ensurePolling();

        return result.move as IMove;
    }

    /**
     * Picks up the moves that were under way when the service last stopped: restarts each pending timer for the time
     * left, and settles at once, the way a normal timeout does, any whose deadline passed while the service was down.
     * A move that was preparing a patient's destination, from when patients were moved, fails (ADR 0011). Call it once
     * after creating the service.
     *
     * @returns {Promise<void>}
     */
    resume(): Promise<void> {
        return this._serial(async () => {
            for (const move of this._state.moves.filter(m => m.state === 'preparing')) {
                await this._apply({ at: new Date(), moveId: move.id, reason: 'patient_moves_retired', type: 'move_failed' }, []);
            }

            const active = this._state.moves.filter(m => ACTIVE_MOVE.has(m.state));

            if (active.length) {
                // A participant may have arrived while the service was down.
                const rooms = await this.rooms().catch(() => undefined);

                if (rooms) {
                    await this._apply({ at: new Date(), rooms, type: 'rooms_snapshot' }, rooms);
                }
            }
            for (const saved of active) {
                const move = this._state.moves.find(m => m.id === saved.id);

                if (move?.state !== 'counting_down') {
                    continue;
                }

                const deadline = this._records.get(move.id)?.deadlines.move_arrival;

                if (!deadline || deadline.getTime() <= Date.now()) {
                    await this._apply({ at: new Date(), moveId: move.id, timer: 'move_arrival', type: 'timer_fired' }, []);
                    continue;
                }
                this._startTimer(move.id, 'move_arrival', deadline);
            }
            if (this._state.moves.some(m => ACTIVE_MOVE.has(m.state))) {
                this._ensurePolling();
            }
        });
    }

    /**
     * Stops everything that runs on its own: the sweep, the end of the day, the polling and the look for waiting patients.
     *
     * @returns {void}
     */
    stop(): void {
        clearInterval(this._retention);
        clearInterval(this._takeover);
        clearInterval(this._waitingWatch);
        this._telemed.stop();
        clearInterval(this._nhsoWatch);
        clearTimeout(this._midnight);
        for (const timer of this._timers.values()) {
            clearTimeout(timer);
        }
        this._timers.clear();
        this._stopPolling();
        clearInterval(this._videoWatch);
        this._videoWatch = undefined;
    }

    /**
     * Stops polling the rooms, once no move is under way. The sweep and the end of the day go on.
     *
     * @returns {void}
     */
    private _stopPolling(): void {
        clearInterval(this._poll);
        this._poll = undefined;
    }

    /**
     * Applies an event and carries out its commands.
     *
     * @param {RulesEvent} event - The event.
     * @param {IRoom[]} rooms - The rooms at the time, for the commands that need the participant's identity.
     * @param {Function} newId - Makes the opaque id of a new move.
     * @returns {Promise<IStep>}
     */
    private async _apply(event: RulesEvent, rooms: IRoom[], newId?: () => string): Promise<IStep> {
        const result = step(this._state, event, newId);

        this._commit(result.state);
        if (event.type === 'rooms_snapshot' || event.type === 'request_move') {
            this._opts.store.touchPatientRooms(seenPatientRooms(this._state, event.rooms));
            this._opts.store.touchStaffStations(seenStaffStations(this._state, event.rooms));
        }
        for (const command of result.commands) {
            await this._run(command, rooms);
        }

        return result;
    }

    /**
     * Records a new state.
     *
     * @param {IState} state - The state.
     * @param {StoreChange[]} extra - Other writes to save in the same transaction, even when the state is the same.
     * @returns {void}
     */
    private _commit(state: IState, extra: StoreChange[] = []): void {
        if (state === this._state) {
            this._opts.store.apply(extra);
        } else {
            const previous = this._state;

            this._state = state;

            // The entries and the `audited` flags are saved in one transaction, so that a crash cannot leave an entry
            // that a restart would write again.
            const { entries, records } = this._endedMoves();

            try {
                this._opts.store.apply([ ...diffState(previous, state, this._records, records, entries), ...extra ]);
            } catch (error) {
                // Memory must not get ahead of the database: what was refused was not done.
                this._state = previous;
                throw error;
            }
            for (const [ id, record ] of records) {
                this._records.set(id, record);
            }
        }
    }

    /**
     * Saves what is kept about a move.
     *
     * @param {string} moveId - The move.
     * @returns {void}
     */
    private _persist(moveId: string): void {
        const move = this._state.moves.find(m => m.id === moveId);
        const record = this._records.get(moveId);

        if (move && record) {
            this._opts.store.apply([ { kind: 'move', move, record } ]);
        }
    }

    /**
     * Starts the timer of a move to fire at a deadline, and keeps the deadline so that a restart can resume it.
     *
     * @param {string} moveId - The move.
     * @param {string} timer - Which timer.
     * @param {Date} deadline - When it fires.
     * @returns {void}
     */
    private _startTimer(moveId: string, timer: 'move_arrival', deadline: Date): void {
        const key = `${moveId}:${timer}`;
        const record = this._records.get(moveId) ?? newMoveRecord();

        this._records.set(moveId, { ...record, deadlines: { ...record.deadlines, [timer]: deadline } });
        this._persist(moveId);
        clearTimeout(this._timers.get(key));

        const handle = outsideRole(() => setTimeout(() => {
            this._timers.delete(key);
            this._serial(() => this._apply({
                at: new Date(), moveId, timer, type: 'timer_fired'
            }, [])).catch(error => log.error('a timer failed', { error: (error as Error).name }));
        }, Math.max(0, deadline.getTime() - Date.now())));

        handle.unref();
        this._timers.set(key, handle);
    }

    /**
     * Finds the moves that have ended and have no audit entry yet.
     *
     * @returns {Object} Their audit entries, and the records to keep once the entries are saved.
     */
    private _endedMoves(): { entries: IAuditEntry[]; records: Map<string, IMoveRecord>; } {
        const entries: IAuditEntry[] = [];
        const records = new Map(this._records);

        for (const move of this._state.moves) {
            const record = records.get(move.id) ?? newMoveRecord();

            if (!ACTIVE_MOVE.has(move.state) && !record.audited) {
                entries.push(moveEntry(move, {
                    at: new Date(),
                    issuer: record.issuer,
                    key: this._opts.auditKey,
                    layout: this.layout,
                    role: record.role
                }));
                records.set(move.id, { ...record, audited: true, deadlines: {} });
            }
        }

        return { entries, records };
    }

    /**
     * Writes an audit entry.
     *
     * @param {IAuditEntry} entry - The entry.
     * @returns {void}
     */
    private _audit(entry: IAuditEntry): void {
        // A coordinator's action carries the role it was made in (ADR 0030).
        const role = entry.role ?? (entry.issuer === 'system' ? undefined : currentRole());

        try {
            this._opts.store.addAudit(role ? { ...entry, role } : entry);
        } catch (error) {
            log.error('could not write an audit entry', { error: (error as Error).name });
        }
    }

    /**
     * Deletes the encounters and audit entries older than the retention period, now and then.
     *
     * @returns {void}
     */
    startRetention(): void {
        const sweep = () => this._serial(async () => {
            const cutoff = new Date(Date.now() - this._opts.retentionMs);
            const removed = this._opts.store.sweep(cutoff);

            this._state = {
                ...this._state,
                encounters: this._state.encounters.filter(e => e.startedAt >= cutoff),
                moves: this._state.moves.filter(m => m.startedAt >= cutoff),
                patientRooms: this._opts.store.patientRooms(),
                staffStations: this._opts.store.staffStations()
            };
            for (const id of this._records.keys()) {
                if (!this._state.moves.some(m => m.id === id)) {
                    this._records.delete(id);
                }
            }
            if (Object.values(removed).some(Boolean)) {
                log.info('retention sweep', removed);
            }
        }).catch(error => log.error('the retention sweep failed', { error: (error as Error).name }));

        // Earlier days' telemed appointments go at midnight; this is for a midnight the service was not running, or
        // could not write.
        const sweepAll = () => {
            this._telemed.deleteEarlierDays();
            sweep();
        };

        sweepAll();
        this._retention = setInterval(sweepAll, this._opts.retentionSweepMs);
        this._retention.unref();
    }

    /**
     * Carries out one command.
     *
     * @param {Command} command - The command.
     * @param {IRoom[]} rooms - The rooms at the time.
     * @returns {Promise<void>}
     */
    private async _run(command: Command, rooms: IRoom[]): Promise<void> {
        switch (command.type) {
        case 'record_room':
            this._opts.store.apply([ await this._recordRoom(command) ]);
            break;
        case 'start_timer':
            this._startTimer(command.moveId, command.timer, new Date(Date.now() + command.afterMs));
            break;
        case 'send_move':
            await this._effects.sendMove(command, rooms);
            break;
        }
    }

    /**
     * Polls the rooms while a move is under way, so that arrivals are noticed.
     *
     * @returns {void}
     */
    private _ensurePolling(): void {
        if (this._poll) {
            return;
        }
        // Made outside the request's role: its ticks are no one's action (ADR 0030).
        this._poll = outsideRole(() => setInterval(() => {
            if (!this._state.moves.some(m => m.state === 'counting_down')) {
                this._stopPolling();

                return;
            }
            this._serial(async () => {
                const rooms = await this.rooms();

                await this._apply({ at: new Date(), rooms, type: 'rooms_snapshot' }, rooms);
            }).catch(() => undefined);
        }, POLL_MS));
        this._poll.unref();
    }

    /**
     * Runs a task after the ones before it, so that events are applied one at a time.
     *
     * @param {Function} task - The task.
     * @returns {Promise<T>}
     */
    private _serial<T>(task: () => Promise<T>): Promise<T> {
        const answer = this._queue.then(task, task);

        this._queue = answer.catch(() => undefined);

        return answer;
    }
}
