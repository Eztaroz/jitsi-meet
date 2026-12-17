/*
 * The coordinator screen. It shows the queues and the open rooms, and refreshes every few seconds. Everything it shows
 * is put in the page as text, never as markup: names come from the participants' tokens.
 */
(function() {
    const TOKEN_KEY = 'coordinator-token';

    /** Where the tab keeps the clinic its coordinator follows. */
    const CLINIC_KEY = 'coordinator-clinic';

    /**
     * Where the tab keeps the moves that failed or were refused, until dismissed, and the ids of those dismissed. The
     * moves name staff and patients, so they go when the coordinator's session does; the ids name nobody.
     */
    const FAILED_MOVES_KEY = 'coordinator-failed-moves';
    const DISMISSED_MOVES_KEY = 'coordinator-dismissed-moves';

    /** The page's name, which the tab's title carries beside the count of the attention list's items. */
    const SCREEN_NAME = document.title;
    const REFRESH_MS = 2000;

    /** How long a wait is before it is shown as long, and as too long. */
    const WAIT_WARN_SECONDS = 5 * 60;
    const WAIT_LONG_SECONDS = 15 * 60;

    /** How long an encounter has been open before its card says how long it has been in the system. */
    const LONG_TOTAL_SECONDS = 90 * 60;

    /** How far past their appointment a patient is before their card says so. */
    const APPOINTMENT_LATE_MINUTES = 30;

    /** How long a move has run before it is shown as stuck. */
    const MOVE_STUCK_SECONDS = 60;

    /**
     * The three wait tiers, with their label and icon. A tier is a status: the legend shows its icon and its words,
     * never its colour alone.
     */
    const TIERS: [Tier, string, string][] = [
        [ 'ok', 'ไม่ถึง 5 นาที', 'check' ],
        [ 'warn', '5–15 นาที', 'clock' ],
        [ 'long', 'เกิน 15 นาที', 'alert' ]
    ];

    /** Why an appointment with no card goes nowhere: its encounter is done, or its patient has not come. */
    const NO_CARD: Record<'absent' | 'done', string> = {
        absent: 'ผู้ป่วยยังไม่เข้าห้อง จึงยังไม่มีการ์ดให้ไป',
        done: 'encounter เสร็จแล้ว จึงไม่มีการ์ดให้ไป'
    };

    /** The name of the lane of today's done encounters, which is the board's last. */
    const DONE_LANE = 'เสร็จสิ้นวันนี้';

    /** Why the service would not reopen an encounter (ADR 0032). */
    const REOPEN_REFUSALS: Record<string, string> = {
        'hn_has_open_encounter': 'เปิดกลับไม่ได้: HN นี้มี encounter อื่นเปิดอยู่',
        'not_done_today': 'เปิดกลับไม่ได้: encounter นี้ไม่ได้เสร็จสิ้นวันนี้',
        'stage_not_in_pathway': 'เปิดกลับไม่ได้: ขั้นก่อนเสร็จไม่อยู่ใน pathway ของคลินิกนี้แล้ว',
        'unknown_encounter': 'ไม่พบ encounter นี้'
    };

    /** How long a notice that something went well stays; one that something went wrong stays until it is closed. */
    const OK_NOTICE_MS = 5000;

    /** How long a card gone to, of a room or of the board, stays picked out. */
    const SPOTLIGHT_MS = 3000;
    const SVG_NS = 'http://www.w3.org/2000/svg';

    /** The icons of the stages that have one; any other stage gets the clipboard. */
    const STAGE_ICONS: Record<string, string> = { aftercare: 'heart',
        examination: 'stethoscope',
        waiting: 'clock' };

    /**
     * The stages that have a queue, with their name and icon, and every stage's name: both come from the pathways in
     * the service's configuration, with each state.
     */
    let STAGES: [string, string, string][] = [];
    let STAGE_NAMES: Record<string, string> = {};

    /** The video playing for each encounter a waiting video is playing for now. */
    let PLAYING_VIDEOS = new Map<string, string>();

    /** The waiting videos a patient's video can be chosen from. */
    let VIDEO_CATALOGUE: { id: string; title: string; }[] = [];

    /** What a patient's room without an encounter says of the HIS's appointments today (ADR 0019): label and hint. */
    const APPOINTMENT_BADGES: Record<'all_seen' | 'none' | 'unreadable', [string, string]> = {
        all_seen: [ 'นัดวันนี้ครบแล้ว', 'ทุกนัดของวันนี้มี encounter แล้ว กด "เริ่ม encounter" ถ้าจะรับเพิ่ม' ],
        none: [ 'ไม่มีนัดวันนี้', 'HIS ไม่มีนัดของ HN นี้วันนี้ กด "เริ่ม encounter" ถ้าจะรับ' ],
        unreadable: [ 'อ่านนัดจาก HIS ไม่ได้', 'จะลองอ่านใหม่ในหนึ่งนาที หรือกด "เริ่ม encounter" เอง' ]
    };

    /** What the strip of patients in no queue says the HIS said of their appointments today: icon and words. */
    const UNQUEUED_APPOINTMENTS: Record<'all_seen' | 'none' | 'unreadable', [string, string]> = {
        all_seen: [ 'check', 'พบครบทุกนัดแล้ว' ],
        none: [ 'calendar', 'ไม่มีนัดวันนี้' ],
        unreadable: [ 'alert', 'อ่านนัดจาก HIS ไม่ได้' ]
    };

    /** Each NHSO authentication status, as the queue shows it (ADR 0020): label and hint. */
    const NHSO_LABELS: Record<NhsoStatus, [string, string]> = {
        authenticated: [ 'สปสช. ยืนยันแล้ว', 'ผู้ป่วยยืนยันตัวตนในแอป สปสช. แล้ว' ],
        bypassed: [ 'สปสช. bypass', 'วันนี้ประกาศ bypass แล้ว: สปสช. นับทุกการมารับบริการของวันนี้ว่ายืนยันแล้ว' ],
        not_yet: [ 'สปสช. ยังไม่ยืนยัน', 'ยังรับบริการต่อได้ ให้พยาบาลชวนผู้ป่วยยืนยันในแอป สปสช. ระหว่างรอ' ],
        unavailable: [ 'สปสช. ตรวจไม่ได้', 'ตอนนี้ถาม API ของ สปสช. ไม่ได้ ถ้าล่มทั้งวันให้ประกาศ bypass' ]
    };

    /** The NHSO authentication of each open encounter, by id, as the last refresh found it. */
    let NHSO_STATUSES: Record<string, NhsoStatus> = {};

    /** The center's clinics' names, by id, as the last refresh found them. */
    let CLINIC_NAMES: Record<string, string> = {};

    /** The names of the centers, their pathways and their stations, by id, as the last refresh found them. */
    let CENTER_NAMES: Record<string, string> = {};
    let PATHWAY_NAMES: Record<string, string> = {};
    let STATION_NAMES: Record<string, string> = {};

    /** The clinic the board shows the patients of now; none while it shows all. */
    let CLINIC_SHOWN = '';

    /** The clinic the coordinator follows, in this tab only; none while all are shown. */
    let clinicPick = sessionStorage.getItem(CLINIC_KEY) ?? '';

    /** The kinds of room, in the order they are shown, with their name and icon. */
    const KINDS: [string, string, string][] = [
        [ 'patient', 'ห้องผู้ป่วย', 'door' ],
        [ 'lounge', 'ห้องพักเจ้าหน้าที่', 'coffee' ]
    ];
    const ROLES: Record<string, string> = { hidden: 'ระบบบันทึก',
        patient: 'ผู้ป่วย',
        staff: 'เจ้าหน้าที่',
        unknown: 'ไม่ทราบตัวตน',
        'video_player': 'ตัวเล่นวิดีโอ' };
    const ERRORS: Record<string, string> = {
        'bad_signature': 'โทเคนนี้ไม่ได้ออกโดยระบบของโรงพยาบาล',
        expired: 'การเข้าสู่ระบบหมดอายุแล้ว กรุณาเข้าสู่ระบบใหม่',
        malformed: 'โทเคนไม่ถูกต้อง',
        'no_identity': 'โทเคนนี้ไม่ระบุตัวผู้ใช้',
        'not_a_coordinator': 'บัญชีนี้ไม่ได้เป็นผู้ประสานงาน',
        'not_yet_valid': 'โทเคนยังใช้ไม่ได้',
        'unknown_key': 'ไม่รู้จักกุญแจของโทเคนนี้',
        'unsupported_algorithm': 'โทเคนไม่ถูกต้อง',
        'wrong_audience': 'โทเคนนี้ไม่ใช่สำหรับระบบนี้',
        'wrong_issuer': 'โทเคนนี้ไม่ได้ออกโดยระบบของโรงพยาบาล'
    };

    // Why the sign-in through AuthMedPSU did not sign the coordinator in, as the service's callback says (ADR 0022).
    const SSO_ERRORS: Record<string, string> = {
        cancelled: 'ยังไม่ได้ยืนยันตัวกับระบบของคณะ กรุณาลองใหม่อีกครั้ง',
        database: 'ตรวจสิทธิ์ไม่ได้ เพราะติดต่อฐานข้อมูลไม่ได้ กรุณาลองใหม่อีกครั้ง',
        'no_identity': 'ระบบของคณะไม่ได้ส่งรหัสบุคลากรมา จึงเข้าสู่ระบบไม่ได้',
        'not_a_coordinator': 'บัญชีนี้ยังไม่มีสิทธิ์เข้าหน้าจอผู้ประสานงาน กรุณาติดต่อผู้ดูแลระบบ',
        'sign_in_expired': 'ใช้เวลาเข้าสู่ระบบนานเกินไป หรือเริ่มจากหน้าต่างอื่น กรุณาลองใหม่อีกครั้ง',
        'sso_failed': 'ยืนยันตัวผ่านระบบของคณะไม่สำเร็จ กรุณาลองใหม่อีกครั้ง'
    };
    const REASONS: Record<string, string> = {
        'already_being_moved': 'กำลังย้ายผู้นี้อยู่แล้ว',
        'could_not_send_move': 'ส่งคำสั่งย้ายไม่ได้',
        'destination_not_open': 'ห้องปลายทางยังไม่เปิด',
        'participant_did_not_arrive': 'ผู้ถูกย้ายไม่ไปถึงห้องปลายทาง',
        'participant_not_found': 'ไม่พบผู้ที่จะย้ายในห้อง',
        'participant_not_movable': 'ย้ายผู้นี้ไม่ได้',
        'patient_moves_retired': 'ยกเลิกแล้ว เพราะระบบไม่ย้ายผู้ป่วยอีกต่อไป',
        'patients_never_move': 'ผู้ป่วยอยู่ในห้องของตนเองตลอด เจ้าหน้าที่เป็นฝ่ายเข้าไปหา'
    };
    const OUTCOMES: Record<string, string> = { cancelled: 'ผู้ถูกย้ายกดยกเลิก',
        done: 'ย้ายสำเร็จ',
        failed: 'ย้ายไม่สำเร็จ',
        refused: 'ไม่อนุญาตให้ย้าย' };
    // What the card, the panel and the attention list say of a room's troubles.
    const UNRECORDED = 'ไม่ได้บันทึกหลักฐาน';
    const UNRECORDED_HINT = 'ผู้บันทึกของห้องนี้หยุดทำงาน และไม่มีผู้บันทึกอื่นว่าง';
    const NOT_IN_ROOM = 'คนไข้ไม่อยู่ในห้อง';
    // Why the service would not let the coordinator join a room (ADR 0024).
    const JOIN_REFUSALS: Record<string, string> = {
        'not_a_patients_room': 'ห้องนี้ไม่ใช่ห้องของผู้ป่วย',
        'patient_absent': 'ผู้ป่วยไม่อยู่ในห้องแล้ว'
    };
    const OUTCOME_ICONS: Record<string, string> = { cancelled: 'x',
        done: 'check',
        failed: 'alert',
        refused: 'ban' };
    const NOTICE_ICONS: Record<string, string> = { error: 'alert',
        ok: 'check',
        warn: 'alert' };

    interface IOccupant {
        displayName?: string;
        endpointId: string;
        identity?: { name?: string; };
        role: string;
    }

    interface IRoom {

        /** For a patient's room without an encounter, what the HIS said of their appointments today (ADR 0019). */
        appointment?: 'all_seen' | 'none' | 'unreadable';
        encounterId?: string;
        kind: string;
        name: string;
        occupants: IOccupant[];
        open: boolean;
        stages?: string[];

        /** For a lounge, its station's id. */
        station?: string;

        /** For a patient in their room with no encounter, how long the service has seen them so. */
        unqueuedSeconds?: number;

        /** The room's consultation is not being recorded: its recorder bot was lost and no other had room. */
        unrecorded?: boolean;
    }

    type Tier = 'long' | 'ok' | 'warn';

    type NhsoStatus = 'authenticated' | 'bypassed' | 'not_yet' | 'unavailable';

    interface IBypassDay {
        day: string;
        declaredAt: string;
        declaredBy: string;
    }

    interface IMove {
        destination?: string;
        endpointId: string;
        id: string;
        origin: string;
        reason?: string;
        startedAt: string;
        state: string;
    }

    /** A move that failed or was refused, as the tab keeps it: the state forgets a move after two minutes. */
    interface IFailedMove {
        destination?: string;
        id: string;
        origin: string;
        reason?: string;
        startedAt: string;
        state: string;
        who?: string;
    }

    /** One thing that needs the coordinator: a row of the attention list. */
    interface IAttention {

        /** Takes the item off the list; an item without it stays while its trouble does. */
        dismiss?: () => void;
        icon: string;

        /** Which row it is, from one refresh to the next. */
        key: string;

        /** The kind of trouble. */
        kind: string;

        /** Takes the coordinator to what the item is about. */
        open?: () => void;
        severity: 'high' | 'mid';
        text: string;
    }

    interface IQueueEntry {

        /** The time of day (`HH:MM`) of the appointment the encounter started from, if it had one. */
        appointmentTime?: string;

        /** The stations whose staff are in the patient's room now. */
        at?: string[];

        /** The encounter's center, if it has one. */
        center?: string;

        /** The encounter's clinic, if it has one. */
        clinic?: string;

        /** The encounter's doctor, if it has one: a staff member's identity id. */
        doctor?: string;
        encounterId: string;

        /** Every stage the encounter has entered, in order, with when it did. */
        history: { at: string; stage: string; }[];
        hn?: string;

        /** The stages of the encounter's pathway, in order, from `waiting` to `done`. */
        pathway?: string;
        pathwayStages: string[];

        /** When the encounter started. */
        startedAt: string;
        suggested?: boolean;
        waitedSeconds: number;
    }

    /** Examination's queue split by doctor, and the patients with no doctor yet. */
    interface IExamination {
        doctors: Record<string, IQueueEntry[]>;
        unassigned: IQueueEntry[];
    }

    interface IResult {
        body: {
            clinic?: string;
            error?: string;
            queuePosition?: number;
            reason?: string;
            stage?: string;
            state?: string;
            token?: string;
        };
        status: number;
    }

    interface ISentQuestionnaire {
        answers?: number[];
        closedAt?: string;
        id: string;
        questionnaire: string;
        questions: { choices: string[]; text: string; }[];
        title: string;
    }

    interface IQuestionnaires {
        catalogue: { id: string; title: string; }[];
        sent: Record<string, ISentQuestionnaire[]>;
    }

    interface IClinic {

        /** The center the clinic belongs to; the clinics of a center beyond the role's Viewing are drawn as locked. */
        center?: string;
        id: string;
        name: string;
    }

    interface ICenterNames {
        id: string;
        name: string;
        pathways: { id: string; name: string; }[];
        stations: { id: string; name: string; }[];
    }

    /** An encounter marked done today, as the done lane and its panel have it (ADR 0032). */
    interface IDoneEntry {
        appointmentTime?: string;
        clinic?: string;
        doctor?: string;

        /** When it was marked done. */
        doneAt: string;

        /** Who marked it: a staff id, or `system`. */
        doneBy?: string;

        /** The name of the account that marked it, if the service knows it. */
        doneByName?: string;
        encounterId: string;

        /** Every stage it entered, in order, with when and its name. */
        history: { at: string; name: string; stage: string; }[];
        hn: string;

        /** Whether the patient is in their room now. */
        inRoom: boolean;

        /** The stages of the encounter's pathway, in order, from `waiting` to `done`. */
        pathwayStages: string[];

        /** The stage it returns to when reopened. */
        stageBefore: string;
        stageBeforeName: string;
    }

    /** What a coordinator role sees (Viewing) and may do (Acting): a list of centers times a list of stage ids each. */
    interface IRoleScope { centers: string[]; stages: string[]; }

    /** A coordinator role (ADR 0030). */
    interface IRole { acting: IRoleScope; id: string; name: string; viewing: IRoleScope; }

    /** What a role lacks of Acting: the center and stage it would need. */
    interface ILack { center?: string; stage?: string; }

    interface IState {
        centers?: ICenterNames[];
        clinics: IClinic[];
        coordinator: { administrator?: boolean; id: string; name?: string; };

        /** Today's done encounters, newest first (ADR 0032). */
        done?: IDoneEntry[];
        examination: IExamination;
        moves: IMove[];

        /**
         * Today's NHSO bypass day, if one was declared, whether there is an NHSO API to ask, and each open encounter's
         * authentication (ADR 0020). Without that API only the statuses of a bypass day are given.
         */
        nhso?: { bypass: IBypassDay | null; checked: boolean; statuses: Record<string, NhsoStatus>; };
        questionnaires?: IQuestionnaires;
        queues: Record<string, IQueueEntry[]>;

        /** The role the coordinator works in, as the database has it now. */
        role?: IRole;
        rooms: IRoom[];
        stages: { id: string; name: string; }[];
        teams: ITeam[];

        /** Today's telemed appointments in figures (ADR 0026); none while the service does not read them. */
        telemed?: ITelemed;
        videoCatalogue?: { id: string; title: string; }[];
        videos?: { encounterId: string; video: string; }[];
    }

    /** Today's telemed appointments of each clinic, and how fresh the copy they are counted from is. */
    interface ITelemed {
        clinics: Record<string, { inRoom: number; late: number; outstanding: number; total: number; }>;
        failed: boolean;

        /** When the day was last read from the HIS; none before the day's first read. */
        readAt?: string;
    }

    /** One of today's telemed appointments, as the popup's list has it (ADR 0026). */
    interface IListedAppointment {

        /** The patient's card on the board, if they have one: of an encounter in a queue, or of their room. */
        card?: ICardRef;

        /** The card of the done encounter in the done lane, for an appointment that is done and can be reopened. */
        doneCard?: { encounterId: string; };

        /** The clinic's id. */
        clinic: string;
        doctorCode: number;
        hn: string;

        /** How long past its time, once an outstanding appointment is late. */
        lateMinutes?: number;
        name: string;

        /** The stage of the open encounter, while `serving`. */
        stage?: string;
        status: 'absent' | 'done' | 'in_room' | 'serving';

        /** `HH:MM`; none when the HIS keeps no time that can be read. */
        time?: string;
    }

    /** Which card of the board: an encounter's in a queue, or a room's among the patients in no queue. */
    interface ICardRef {
        encounterId?: string;
        room?: string;
    }

    /** Today's telemed appointments of the clinic followed, and how fresh they are. */
    interface IAppointmentList {
        appointments: IListedAppointment[];

        /** How long, when it was asked for, until the day it is of was over. */
        endsInMs: number;
        everyMinutes?: number;
        failed: boolean;
        readAt?: string;
    }

    /** How the day is going, as the service counts it. */
    interface ITodayFigures {
        averageSeconds?: number;
        done: number;
        hours: { done: number; hour: number; started: number; }[];
        longest?: { seconds: number; since: string; stage: string; };

        /** `null` for a stage beyond the role's Viewing. */
        stages: { averageSeconds?: number | null; id: string; }[];
        started: number;
    }

    interface ITeamMember {
        endpointId: string;
        name: string;
    }

    /** A station beyond the role's Viewing: the service sends its id and nothing else. */
    interface IOutsideStation { id: string; }

    interface ITeam {
        busy: (ITeamMember & { hn: string; })[];
        free: ITeamMember[];
        id: string;
        lounge: string;

        /** What the station is called: its name, else its id. */
        name?: string;
        stages: string[];
    }

    /**
     * What the coordinator has chosen in the move lists and typed in their fields, kept across the redraws of the
     * rooms. The queue view needs none of it: its elements are kept and patched.
     */
    const choices: Record<string, string> = {};

    /**
     * The elements of the queue view, by key. Each refresh patches them in place rather than draw them anew, so that
     * open team names, a half-typed field, a picked stage and the focus survive it. A card is one element for as long as
     * its encounter stays in one stage, and the open panel for as long as it is open.
     */
    const teamNodes = new Map<string, HTMLDetailsElement>();
    const outsideNodes = new Map<string, HTMLElement>();
    const columnNodes = new Map<string, HTMLElement>();
    const groupNodes = new Map<string, HTMLElement>();
    const ticketNodes = new Map<string, HTMLElement>();
    const clinicNodes = new Map<string, HTMLButtonElement>();
    const unqueuedNodes = new Map<string, HTMLElement>();
    const attentionNodes = new Map<string, HTMLLIElement>();
    const hourNodes = new Map<string, HTMLElement>();
    const appointmentNodes = new Map<string, HTMLButtonElement>();

    /** Whether the attention list shows its rows. */
    let attentionOpen = false;

    /** Why the last refresh could not read the state, if it could not: the database, or anything else. */
    let unread: '' | 'database' | 'other' = '';

    /** The state the last refresh read, which picking a clinic draws the board from again. */
    let latest: IState | undefined;

    /** The service's time at that read, which lateness for an appointment is told by: the desk's clock may be wrong. */
    let latestAt = Date.now();

    /**
     * The popup of today's telemed appointments: whether it is open, the list it last read, and whether the last
     * request for it failed. The requests are numbered, so that a late answer never replaces a newer one, nor one to
     * an earlier opening shows at all. The list is held until its day is over, by the desk's clock.
     */
    const popup: {
        applied: number;
        asked: number;
        list?: IAppointmentList;
        listEnds: number;
        open: boolean;
        unreadable: boolean;
    } = {
        applied: 0,
        asked: 0,
        listEnds: 0,
        open: false,
        unreadable: false
    };

    /** The encounter whose panel is open, if one is. */
    let selected: string | undefined;

    /** Whether the open panel is of an encounter that is done, and whether its foot asks to confirm reopening. */
    let selectedDone = false;
    let reopenAsk = false;

    /** Whether the done lane is folded to a strip by the coordinator, and its cards by encounter. */
    let doneLaneFolded = false;
    const doneNodes = new Map<string, HTMLElement>();

    /** The health questionnaires the deployment offers, and those sent to each open encounter, from the last refresh. */
    let questionnaires: IQuestionnaires = { catalogue: [],
        sent: {} };

    /** The name of everyone seen, by endpoint, so that a move can be described after the person has gone. */
    const names: Record<string, string> = {};

    /** Which rooms are shown: those whose name or occupants hold the text, of the kind, if one is chosen. */
    const filter = { kind: '',
        text: '' };

    /** The room picked out from the queue, for as long as it is: the rooms are drawn anew, and it stays picked out. */
    let spotlitRoom = '';
    let spotlightTimer: ReturnType<typeof setTimeout> | undefined;
    let noticeTimer: ReturnType<typeof setTimeout> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    /** Whether the coordinator is being asked for a role: the board is not read until one is chosen. */
    let choosing = false;

    /** The role the coordinator works in, from the last state; what lies outside its Viewing is drawn as locked. */
    let ROLE: IRole | undefined;

    /** The stations beyond the role's Viewing, which the screen draws as dashed chips with their id. */
    let OUTSIDE_STATIONS: IOutsideStation[] = [];

    /** The centers' ids and names, in the layout's order. */
    let CENTER_LIST: { id: string; name: string; }[] = [];

    /**
     * Finds an element.
     *
     * @param {string} id - Its id.
     * @returns {HTMLElement}
     */
    function $<T extends HTMLElement = HTMLElement>(id: string): T {
        return document.getElementById(id) as T;
    }

    /**
     * Calls an acting route of the screen's API. A request that does not reach the service has the status 0.
     *
     * @param {string} path - The route.
     * @param {Object} body - What to send.
     * @returns {Promise<Object>} The status and the body.
     */
    async function act(path: string, body: object): Promise<IResult> {
        try {
            const response = await fetch(`screen/api${path}`, {
                body: JSON.stringify(body),
                headers: { Authorization: `Bearer ${sessionStorage.getItem(TOKEN_KEY)}`,
                    'Content-Type': 'application/json' },
                method: 'POST'
            });
            const json = await response.json().catch(() => {
                return {};
            });

            return { body: json,
                status: response.status };
        } catch {
            return { body: {},
                status: 0 };
        }
    }

    /**
     * Whether a request failed.
     *
     * @param {Object} result - What came of it.
     * @returns {boolean}
     */
    function failed(result: IResult): boolean {
        return result.status === 0 || result.status >= 400;
    }

    /**
     * Tells the coordinator what came of a request. Good news goes by itself; bad news stays until it is closed or
     * the next request.
     *
     * @param {string} text - What, or nothing to stop telling.
     * @param {string} tone - Whether it went well: ok, warn or error.
     * @returns {void}
     */
    function say(text?: string, tone = 'warn'): void {
        const notice = $('notice');

        clearTimeout(noticeTimer);
        notice.hidden = !text;
        notice.dataset.tone = tone;
        $('notice-icon').setAttribute('href', `#i-${NOTICE_ICONS[tone] || 'info'}`);
        $('notice-text').textContent = text || '';
        if (text && tone === 'ok') {
            noticeTimer = setTimeout(() => say(), OK_NOTICE_MS);
        }
    }

    /**
     * Makes an element with text.
     *
     * @param {string} tag - The tag.
     * @param {string} text - The text.
     * @param {string} className - The class.
     * @returns {HTMLElement}
     */
    function el<K extends keyof HTMLElementTagNameMap>(
            tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
        const node = document.createElement(tag);

        if (text !== undefined) {
            node.textContent = text;
        }
        if (className) {
            node.className = className;
        }

        return node;
    }

    /**
     * Makes an icon, drawn from the page's own set.
     *
     * @param {string} name - Which.
     * @returns {SVGSVGElement}
     */
    function icon(name: string): SVGSVGElement {
        const svg = document.createElementNS(SVG_NS, 'svg');
        const use = document.createElementNS(SVG_NS, 'use');

        svg.setAttribute('class', 'i');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('focusable', 'false');
        use.setAttribute('href', `#i-${name}`);
        svg.appendChild(use);

        return svg;
    }

    /**
     * Makes a button with an icon and text.
     *
     * @param {string} text - The text.
     * @param {string} className - The class.
     * @param {string} iconName - The icon, if any.
     * @returns {HTMLButtonElement}
     */
    function button(text: string, className: string, iconName?: string): HTMLButtonElement {
        const node = el('button', undefined, className);

        node.type = 'button';
        if (iconName) {
            node.appendChild(icon(iconName));
        }
        node.appendChild(el('span', text));

        return node;
    }

    /**
     * Formats a waiting time, as a clock does.
     *
     * @param {number} seconds - How long.
     * @returns {string}
     */
    function waited(seconds: number): string {
        return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    }

    /**
     * Describes a waiting time in words.
     *
     * @param {number} seconds - How long.
     * @returns {string}
     */
    function waitedInWords(seconds: number): string {
        if (seconds < 60) {
            return `${seconds} วินาที`;
        }

        return `${Math.floor(seconds / 60)} นาที ${seconds % 60} วินาที`;
    }

    /**
     * Tells how long an encounter has been open.
     *
     * @param {Object} entry - The encounter's entry in its queue.
     * @returns {number} Seconds.
     */
    function secondsInSystem(entry: IQueueEntry): number {
        return Math.max(0, Math.floor((latestAt - Date.parse(entry.startedAt)) / 1000));
    }

    /**
     * Tells how long an encounter spent in a stage it has left, over every time it was there.
     *
     * @param {Object} entry - The encounter's entry in its queue.
     * @param {string} stage - The stage.
     * @returns {number|undefined} Seconds; nothing for a stage it has never left.
     */
    function secondsSpent(entry: IQueueEntry, stage: string): number | undefined {
        // A stretch ends where the next one starts: the last one is still open.
        const stretches = entry.history.slice(0, -1).flatMap((entered, i) => entered.stage === stage
            ? [ (Date.parse(entry.history[i + 1].at) - Date.parse(entered.at)) / 1000 ]
            : []);

        return stretches.length ? Math.floor(stretches.reduce((sum, one) => sum + one, 0)) : undefined;
    }

    /**
     * Formats the time of day.
     *
     * @param {Date} date - When.
     * @returns {string}
     */
    function clock(date: Date): string {
        return date.toLocaleTimeString('th-TH', { hour: '2-digit',
            minute: '2-digit',
            second: '2-digit' });
    }

    /**
     * How far past their appointment a patient was at the last read. The appointment is today's, at the time of day
     * the HIS has, in the time zone of the desk, which is the hospital's.
     *
     * @param {string} appointmentTime - `HH:MM`.
     * @returns {number} In whole minutes; negative before the appointment.
     */
    function minutesPast(appointmentTime: string): number {
        const [ hours, minutes ] = appointmentTime.split(':').map(Number);

        return Math.floor((latestAt - new Date(latestAt).setHours(hours, minutes, 0, 0)) / 60000);
    }

    /**
     * Whether a telemed appointment is outstanding: no encounter at its clinic serves it.
     *
     * @param {Object} appointment - The appointment.
     * @returns {boolean}
     */
    function isOutstanding({ status }: IListedAppointment): boolean {
        return status === 'absent' || status === 'in_room';
    }

    /**
     * The letters that stand for a name: the first of the first two words in Latin script, or the first consonant of
     * a Thai name, past the vowels written before it.
     *
     * @param {string} name - The name.
     * @returns {string}
     */
    function initials(name: string): string {
        const words = name.trim().split(/\s+/).map(w => w.replace(/^[เแโใไ]+/, ''));
        const first = words[0]?.charAt(0) ?? '';

        if (/[A-Za-z]/.test(first) && /^[A-Za-z]/.test(words[1] ?? '')) {
            return (first + (words[1] ?? '').charAt(0)).toUpperCase();
        }

        return first.toUpperCase() || '?';
    }

    /**
     * Returns the element kept under a key, making it the first time.
     *
     * @param {Map} nodes - The elements kept.
     * @param {string} key - The key.
     * @param {Function} create - Makes the element.
     * @returns {HTMLElement}
     */
    function kept<T extends HTMLElement>(nodes: Map<string, T>, key: string, create: () => T): T {
        const node = nodes.get(key) ?? create();

        nodes.set(key, node);

        return node;
    }

    /**
     * Makes these elements an element's children, in this order. One that is already in its place is not touched.
     *
     * @param {Element} parent - The element.
     * @param {Element[]} children - Its children to be.
     * @returns {void}
     */
    function arrange(parent: Element, children: Element[]): void {
        const wanted = new Set(children);

        Array.from(parent.children).filter(child => !wanted.has(child))
            .forEach(child => child.remove());
        children.forEach((child, i) => {
            if (parent.children[i] !== child) {
                parent.insertBefore(child, parent.children[i] ?? null);
            }
        });
    }

    /**
     * Sets an element's text, leaving it alone when it already says so.
     *
     * @param {Element} node - The element.
     * @param {string} text - The text.
     * @returns {void}
     */
    function setText(node: Element, text: string): void {
        if (node.textContent !== text) {
            node.textContent = text;
        }
    }

    /**
     * Whether what an element was last drawn from has changed; if so, it is remembered.
     *
     * @param {HTMLElement} node - The element.
     * @param {*} from - What it is drawn from.
     * @returns {boolean}
     */
    function changed(node: HTMLElement, from: unknown): boolean {
        const drawn = JSON.stringify(from);

        if (node.dataset.drawn === drawn) {
            return false;
        }
        node.dataset.drawn = drawn;

        return true;
    }

    /**
     * Holds a button down while what it asked for is done and shown.
     *
     * @param {HTMLButtonElement} trigger - The button.
     * @param {Promise} request - The request.
     * @param {Function} tell - Tells what came of it.
     * @returns {void}
     */
    function hold(trigger: HTMLButtonElement, request: Promise<IResult>, tell: (result: IResult) => void): void {
        const focused = document.activeElement === trigger;

        trigger.disabled = true;
        request.then(result => {
            tell(result);

            return refresh();
        }).then(() => {
            trigger.disabled = false;

            // A button held down loses the focus, which goes back to it unless something else has taken it since.
            if (focused && trigger.isConnected && document.activeElement === document.body) {
                trigger.focus({ preventScroll: true });
            }
        });
    }

    /**
     * Shows the sign-in form, with a reason if there is one.
     *
     * @param {string} message - Why, or nothing.
     * @returns {void}
     */
    function showSignIn(message?: string): void {
        clearTimeout(timer);
        closeDetail(false);
        closeAppointments(false);
        sessionStorage.removeItem(TOKEN_KEY);

        // Another person may sign in at this tab next, an expired token's included.
        sessionStorage.removeItem(FAILED_MOVES_KEY);
        say();
        latest = undefined;
        unread = '';
        attentionOpen = false;
        document.title = SCREEN_NAME;
        $('attention').hidden = true;
        $('signin').hidden = false;
        $('board').hidden = true;
        $('head').hidden = true;
        hideRolePages();
        showNhsoControl(false);
        closeClinicChoices();
        showView('queue');
        showToday(false);
        $('signin-error').hidden = !message;
        $('signin-error').textContent = message || '';
    }

    /**
     * Shows whether the screen is up to date.
     *
     * @param {boolean} ok - Whether the last refresh worked.
     * @returns {void}
     */
    function showLive(ok: boolean): void {
        $('live').dataset.state = ok ? 'ok' : 'down';
        $('live-text').textContent = ok ? `อัปเดต ${clock(new Date())}` : 'ขาดการเชื่อมต่อ';
    }

    /**
     * Takes the stages from the pathways: `done` has no queue.
     *
     * @param {Object[]} stages - The stages, in order.
     * @returns {void}
     */
    function useStages(stages: { id: string; name: string; }[]): void {
        STAGES = stages.filter(stage => stage.id !== 'done')
            .map(stage => [ stage.id, stage.name, STAGE_ICONS[stage.id] ?? 'clipboard' ]);
        STAGE_NAMES = Object.fromEntries(stages.map(stage => [ stage.id, stage.name ]));
    }

    /**
     * Draws the figures in the header; what a figure is made of is its hint.
     *
     * @param {Object} state - The state.
     * @returns {void}
     */
    function drawStats(state: IState): void {
        const waiting = state.queues.waiting ?? [];
        const longest = Math.max(0, ...waiting.map(e => e.waitedSeconds));
        const inStage = (stage: string) => (state.queues[stage] ?? []).length;
        const active = STAGES.filter(stage => stage[0] !== 'waiting');
        const open = state.rooms.filter(r => r.open);
        const people = (role: string) => open.reduce((n, r) => n + r.occupants.filter(o => o.role === role).length, 0);
        const figure = (id: string, value: number, hint: string) => {
            $(id).textContent = String(value);
            ($(id).parentElement as HTMLElement).title = hint;
        };

        figure('stat-waiting', waiting.length,
            waiting.length ? `นานสุด ${waitedInWords(longest)}` : 'ไม่มีผู้ป่วยรอ');
        figure('stat-active', active.reduce((n, stage) => n + inStage(stage[0]), 0),
            active.map(stage => `${stage[1]} ${inStage(stage[0])}`).join(' · '));
        figure('stat-rooms', open.length, `เปิด ${open.length} จาก ${state.rooms.length} ห้อง · ผู้ป่วย ${
            people('patient')} · เจ้าหน้าที่ ${people('staff')}`);
    }

    /**
     * Draws the header's figure of today's outstanding telemed appointments, of the clinic followed or of every clinic:
     * its hint says what they are made of, and it carries a warning while the HIS cannot be read.
     *
     * @param {Object|undefined} telemed - What the state says of them; without it there is no figure.
     * @returns {void}
     */
    function drawAppointments(telemed?: ITelemed): void {
        const figure = $('stat-appt');

        figure.hidden = !telemed;
        if (!telemed) {
            closeAppointments(false);

            return;
        }

        const { clinics, failed: unreadable, readAt } = telemed;
        const sum = { inRoom: 0,
            late: 0,
            outstanding: 0,
            total: 0 };

        for (const [ id, of ] of Object.entries(clinics)) {
            if (!CLINIC_SHOWN || id === CLINIC_SHOWN) {
                sum.inRoom += of.inRoom;
                sum.late += of.late;
                sum.outstanding += of.outstanding;
                sum.total += of.total;
            }
        }

        // Before the day's first read there is nothing to count: a zero would say that nobody is waited for.
        const hint = readAt
            ? [ `นัด telemed วันนี้ ${sum.total}`, `ยังไม่เข้าห้อง ${sum.outstanding - sum.inRoom}`,
                `อยู่ในห้องแต่ยังไม่เริ่ม ${sum.inRoom}`, `สาย ${sum.late}` ]
            : [ 'ยังไม่มีข้อมูลนัดของวันนี้จาก HIS' ];

        if (unreadable) {
            hint.push(readAt ? `อ่าน HIS ไม่ได้ (ข้อมูลเมื่อ ${clockTime(readAt)})` : 'อ่าน HIS ไม่ได้');
        }
        setText($('stat-outstanding'), readAt ? String(sum.outstanding) : '–');
        figure.title = hint.join(' · ');
        figure.dataset.stale = String(unreadable);
        (figure.querySelector('.stat-stale') as HTMLElement).hidden = !unreadable;
    }

    /**
     * Opens today's telemed appointments over the board, under the header. The header stays in sight, but of it only
     * the figure of appointments stays in reach.
     *
     * @returns {void}
     */
    function openAppointments(): void {
        popup.open = true;
        $('appts').hidden = false;
        setBehindAppointments(true);
        drawAppointmentList();
        loadAppointments();
        $('appts-close').focus({ preventScroll: true });
    }

    /**
     * Closes today's telemed appointments, if they are open. The patients' names leave the page with them.
     *
     * @param {boolean} [refocus] - Whether the focus goes back to the header's figure.
     * @returns {void}
     */
    function closeAppointments(refocus = true): void {
        if (!popup.open) {
            return;
        }
        popup.open = false;
        popup.list = undefined;
        popup.unreadable = false;
        popup.applied = popup.asked;
        $('appts').hidden = true;
        $('appts-hours').textContent = '';
        hourNodes.clear();
        appointmentNodes.clear();
        setBehindAppointments(false);
        if (refocus) {
            $('stat-appt').focus({ preventScroll: true });
        }
    }

    /**
     * Takes what is behind the popup out of reach, or gives it back: the views, and all of the header but the figure
     * that opened it, which wears its tone meanwhile.
     *
     * @param {boolean} behind - Whether it is out of reach.
     * @returns {void}
     */
    function setBehindAppointments(behind: boolean): void {
        document.querySelectorAll<HTMLElement>('.brand, #views, .stats > :not(#stat-appt), .nhso, #who, .view')
            .forEach(node => {
                node.inert = behind;
            });
        (document.querySelector('.topbar') as HTMLElement).dataset.popup = String(behind);
        $('stat-appt').setAttribute('aria-expanded', String(behind));
    }

    /**
     * Starts the popup under the header, whose height depends on how it wraps.
     *
     * @returns {void}
     */
    function placeAppointments(): void {
        const header = (document.querySelector('.topbar') as HTMLElement).getBoundingClientRect();

        $('appts').style.paddingTop = `${Math.max(0, header.bottom)}px`;
    }

    /**
     * Reads today's telemed appointments of the clinic followed and draws them. Only the open popup asks, as the list
     * names patients. A list that cannot be read leaves the last one, and the popup says so.
     *
     * @returns {void}
     */
    function loadAppointments(): void {
        const token = sessionStorage.getItem(TOKEN_KEY);

        if (!popup.open || !token) {
            return;
        }

        // The names of a day that is over go, whether or not a list of the new day can be read.
        if (popup.list && Date.now() >= popup.listEnds) {
            popup.list = undefined;
            drawAppointmentList();
        }

        const request = ++popup.asked;
        const askedAt = Date.now();
        const outdated = () => !popup.open || request <= popup.applied || sessionStorage.getItem(TOKEN_KEY) !== token;
        const show = (list?: IAppointmentList) => {
            if (outdated()) {
                return;
            }
            popup.applied = request;
            if (list) {
                popup.list = list;
                popup.listEnds = askedAt + list.endsInMs;
            }
            popup.unreadable = !list;
            drawAppointmentList();
        };

        fetch(`screen/api/telemed?clinic=${encodeURIComponent(CLINIC_SHOWN)}`,
            { headers: { Authorization: `Bearer ${token}` } })
            .then(response => response.ok ? response.json() : undefined)
            .then(show)
            .catch(() => show());
    }

    /**
     * Says when the HIS was last read and how often it is, or warns that it, or the list, could not be read.
     *
     * @returns {void}
     */
    function drawAppointmentNote(): void {
        const { list, unreadable } = popup;
        const note = $('appts-note');
        const warn = unreadable || Boolean(list?.failed);
        const every = list?.everyMinutes ? ` · อัปเดตทุก ${list.everyMinutes} นาที` : '';
        let text: string;

        if (unreadable) {
            text = list
                ? 'อ่านรายการนัดจากระบบไม่ได้ · แสดงรายการที่อ่านได้ก่อนหน้านี้'
                : 'อ่านรายการนัดจากระบบไม่ได้ กำลังลองใหม่';
        } else if (!list) {
            text = 'กำลังอ่านรายการนัด';
        } else if (list.failed) {
            text = list.readAt
                ? `อ่าน HIS ไม่ได้ · แสดงข้อมูลที่อ่านได้ล่าสุดเมื่อ ${clockTime(list.readAt)}`
                : 'อ่าน HIS ไม่ได้ · ยังไม่มีข้อมูลนัดของวันนี้';
        } else {
            text = list.readAt
                ? `อัปเดตจาก HIS ล่าสุด ${clockTime(list.readAt)}${every}`
                : `ยังไม่มีข้อมูลนัดของวันนี้จาก HIS${every}`;
        }

        // The list holds the appointments of the role's centers alone: it says which centers it leaves out.
        const outside = CENTER_LIST.filter(c => !seesCenter(c.id)).map(c => c.name);

        if (outside.length) {
            text += ` · ไม่รวมศูนย์นอกบทบาท: ${outside.join(', ')}`;
        }
        note.dataset.stale = String(warn);
        $('appts-note-icon').setAttribute('href', warn ? '#i-alert' : '#i-info');
        setText($('appts-note-text'), text);
    }

    /**
     * Draws the open popup: its title, how fresh the list is, a row for each hour from the first appointment's to the
     * last's with a line at the current time, and a last row for the appointments with no time.
     *
     * @returns {void}
     */
    function drawAppointmentList(): void {
        if (!popup.open) {
            return;
        }

        const { list } = popup;
        const all = list?.appointments ?? [];
        const focused = document.activeElement as HTMLElement | null;
        const count = $('appts-count');
        const clinic = CLINIC_SHOWN ? CLINIC_NAMES[CLINIC_SHOWN] : 'ทุกคลินิก';

        setText($('appts-title'), `นัด telemed วันนี้ · ${clinic}`);

        // Before the day's first read there is nothing to count: a zero would say that nobody is waited for.
        count.hidden = !list?.readAt;
        setText(count, `รอ ${all.filter(isOutstanding).length} / ${all.length}`);
        drawAppointmentNote();
        $('appts-none').hidden = !list?.readAt || all.length > 0;

        // The HIS may hold the same appointment twice: each gets a chip of its own.
        const seen: Record<string, number> = {};
        const drawn = new Set<string>();
        const chip = (appointment: IListedAppointment) => {
            const same = [ appointment.hn, appointment.clinic, appointment.time, appointment.doctorCode ].join('|');

            seen[same] = (seen[same] ?? 0) + 1;

            const key = `${same}|${seen[same]}`;
            const node = kept(appointmentNodes, key, createAppointment);

            drawn.add(key);
            updateAppointment(node, appointment);

            return node;
        };
        const timed = all.filter(a => a.time);
        const untimed = all.filter(a => !a.time);
        const rows = timed.length ? drawTimeline(timed, chip) : [];

        if (untimed.length) {
            rows.push(drawHour('none', 'ไม่ระบุเวลา', untimed, untimed.map(chip)));
        }
        arrange($('appts-hours'), rows);
        hourNodes.forEach((row, key) => row.isConnected || hourNodes.delete(key));
        appointmentNodes.forEach((_, key) => drawn.has(key) || appointmentNodes.delete(key));
        placeAppointments();

        // A chip that changed its place was taken out of the page for a moment, which takes the focus off it.
        if (focused?.isConnected && document.activeElement !== focused) {
            focused.focus({ preventScroll: true });
        }
    }

    /**
     * Draws a row for each hour from the first appointment's to the last's, with the line at the time of the last read
     * of the state. Before the first hour or after the last, the line stays at that end.
     *
     * @param {Object[]} timed - The appointments with a time, at least one.
     * @param {Function} chip - Draws an appointment's chip.
     * @returns {HTMLElement[]}
     */
    function drawTimeline(timed: IListedAppointment[],
            chip: (appointment: IListedAppointment) => HTMLElement): HTMLElement[] {
        const hourOf = (appointment: IListedAppointment) => Number(appointment.time?.split(':')[0]);
        const first = Math.min(...timed.map(hourOf));
        const last = Math.max(...timed.map(hourOf));
        const now = new Date(latestAt);
        const minutes = (now.getHours() * 60) + now.getMinutes();
        const nowHour = Math.min(last, Math.max(first, now.getHours()));

        return Array.from({ length: last - first + 1 }, (_, i) => {
            const hour = first + i;
            const own = timed.filter(a => hourOf(a) === hour);
            const row = drawHour(String(hour), `${String(hour).padStart(2, '0')}:00`, own, own.map(chip));
            const line = row.querySelector('.ap-now') as HTMLElement;

            row.dataset.past = String((hour + 1) * 60 <= minutes);
            line.hidden = hour !== nowHour;
            if (hour === nowHour) {
                const share = Math.min(1, Math.max(0, (minutes - (hour * 60)) / 60));

                line.style.top = `${share * 100}%`;

                // The label goes above the line where below it there is no row left.
                line.dataset.end = String(share === 1);
                setText(line.firstElementChild as Element, `ตอนนี้ ${clockTime(now.toISOString())}`);
            }

            return row;
        });
    }

    /**
     * Draws a row of the timeline: its label, how many of its appointments are still outstanding out of how many, and
     * their chips.
     *
     * @param {string} key - Which row.
     * @param {string} label - Its label.
     * @param {Object[]} own - Its appointments.
     * @param {HTMLElement[]} chips - Their chips.
     * @returns {HTMLElement}
     */
    function drawHour(key: string, label: string, own: IListedAppointment[], chips: HTMLElement[]): HTMLElement {
        const row = kept(hourNodes, key, () => {
            const node = el('div', undefined, 'ap-hour');
            const head = el('div', undefined, 'ap-label');
            const line = el('div', undefined, 'ap-now');

            head.append(el('span', label), el('small'));
            line.hidden = true;
            line.appendChild(el('span'));
            node.dataset.hour = key;
            node.append(head, el('div', undefined, 'ap-chips'), line);

            return node;
        });
        const body = row.querySelector('.ap-chips') as HTMLElement;

        setText(row.querySelector('small') as Element,
            own.length ? `รอ ${own.filter(isOutstanding).length}/${own.length}` : '');
        arrange(body, chips.length ? chips : [ body.querySelector('.ap-empty') ?? el('span', '—', 'ap-empty') ]);

        return row;
    }

    /**
     * Makes an appointment's chip.
     *
     * @returns {HTMLButtonElement}
     */
    function createAppointment(): HTMLButtonElement {
        const chip = el('button', undefined, 'ap-chip');

        chip.type = 'button';
        chip.append(el('i', undefined, 'ap-dot'), el('span', undefined, 'ap-time'), el('span', undefined, 'ap-name'),
            el('span', undefined, 'ap-late'));

        return chip;
    }

    /**
     * Brings an appointment's chip up to date: its time, name and lateness, and as its hint the rest. Pressed, it goes
     * to the patient's card, or says why it cannot.
     *
     * @param {HTMLButtonElement} chip - The chip.
     * @param {Object} appointment - The appointment.
     * @returns {void}
     */
    function updateAppointment(chip: HTMLButtonElement, appointment: IListedAppointment): void {
        const { card, clinic, doctorCode, hn, lateMinutes, name, stage, status, time } = appointment;
        const part = (selector: string) => chip.querySelector(selector) as HTMLElement;
        const late = part('.ap-late');
        const stands = {
            absent: 'ยังไม่เข้าห้อง',
            done: 'เสร็จแล้ว',
            'in_room': 'อยู่ในห้อง ยังไม่เริ่ม',
            serving: STAGE_NAMES[stage ?? ''] ?? 'ระหว่างบริการ'
        }[status];
        const nowhere = NO_CARD[status === 'done' ? 'done' : 'absent'];
        const { doneCard } = appointment;

        chip.title = [
            `HN ${hn}`,
            CLINIC_NAMES[clinic] ?? clinic,
            `แพทย์ ${doctorCode}`,
            stands,
            ...lateMinutes === undefined ? [] : [ `สาย ${lateMinutes} นาที` ],
            doneCard ? 'กดเพื่อไปที่การ์ดในช่องเสร็จสิ้นวันนี้' : card ? 'กดเพื่อไปที่การ์ด' : nowhere
        ].join(' · ');
        chip.dataset.state = status;
        chip.dataset.late = String(lateMinutes !== undefined);
        chip.dataset.go = String(Boolean(card || doneCard));
        setText(part('.ap-time'), time ?? '—');
        setText(part('.ap-name'), name || `HN ${hn}`);
        late.hidden = lateMinutes === undefined;
        setText(late, lateMinutes === undefined ? '' : `+${lateMinutes}`);
        chip.onclick = () => {
            if (doneCard) {
                goToDone(doneCard.encounterId);
            } else if (card) {
                goToCard(card);
            } else {
                say(`HN ${hn}: ${nowhere}`);
            }
        };
    }

    /**
     * Closes the popup and takes the coordinator to a patient's card, picked out for a moment: in a queue, showing
     * every clinic if the one followed keeps it off the board, or among the patients in no queue.
     *
     * @param {Object} ref - Which card.
     * @returns {void}
     */
    function goToCard({ encounterId, room }: ICardRef): void {
        const find = () => encounterId === undefined
            ? unqueuedNodes.get(room ?? '')
            : Array.from(ticketNodes).find(([ key ]) => key.endsWith(`|${encounterId}`))?.[1];

        closeAppointments(false);
        showView('queue');
        say();

        if (!find() && CLINIC_SHOWN
                && Object.values(latest?.queues ?? {}).flat().some(e => e.encounterId === encounterId)) {
            pickClinic('');
            say('แสดงทุกคลินิกแล้ว เพราะการ์ดอยู่ที่คลินิกอื่น', 'ok');
        }

        const card = find();

        // The board may be a read behind the list, or ahead of it.
        if (!card) {
            say('ยังไม่พบการ์ดของผู้ป่วยบนกระดาน ลองใหม่อีกครั้ง');
            $('stat-appt').focus({ preventScroll: true });

            return;
        }
        spotlight(card);
        card.querySelector<HTMLElement>('.card-open, .uq-go')?.focus({ preventScroll: true });
    }

    /**
     * Whether a move is still under way.
     *
     * @param {Object} m - The move.
     * @returns {boolean}
     */
    function isUnderWay(m: IMove): boolean {
        return m.state === 'counting_down';
    }

    /**
     * Draws the header's figure of the moves under way: how many, how many of them are stuck, and as its hint each
     * move with who, from where, to where and for how long.
     *
     * @param {Object[]} moves - The moves under way and recent.
     * @param {number} now - The service's time, which the moves' starts are told in.
     * @returns {void}
     */
    function drawMoves(moves: IMove[], now: number): void {
        const underWay = moves.filter(isUnderWay).map(m => {
            return { move: m,
                seconds: Math.max(0, Math.floor((now - Date.parse(m.startedAt)) / 1000)) };
        });
        const stuck = underWay.filter(m => m.seconds >= MOVE_STUCK_SECONDS).length;
        const figure = $('stat-moves');
        const mark = figure.querySelector('.stat-stuck') as HTMLElement;

        setText($('stat-moving'), String(underWay.length));
        figure.dataset.stuck = String(stuck > 0);
        mark.hidden = !stuck;
        setText(mark.lastElementChild as Element, `ค้าง ${stuck}`);
        figure.title = underWay.map(({ move: m, seconds }) => `${names[m.endpointId] || 'ผู้เข้าร่วม'}: ${m.origin} → ${
            m.destination || '?'} (${waitedInWords(seconds)})`).join('\n') || 'ไม่มีการย้ายที่กำลังดำเนินอยู่';
    }

    /**
     * Names the stages a station serves, as the screen shows them.
     *
     * @param {string[]} stages - The stage ids.
     * @returns {string}
     */
    function stageNames(stages: string[]): string {
        return stages.map(id => STAGE_NAMES[id] ?? id).join(' · ');
    }

    /**
     * Whether the role's Viewing lists a stage. The service sends nothing of a stage beyond it, and the screen draws the
     * stage as a locked lane.
     *
     * @param {string} id - The stage's id.
     * @returns {boolean}
     */
    function seesStage(id: string): boolean {
        return !ROLE || ROLE.viewing.stages.includes(id);
    }

    /**
     * Whether the role's Viewing lists a center.
     *
     * @param {string|undefined} id - The center's id.
     * @returns {boolean}
     */
    function seesCenter(id?: string): boolean {
        return !ROLE || (id !== undefined && ROLE.viewing.centers.includes(id));
    }

    /**
     * Whether the role's Acting lists a stage in a center: whether it may act on what is there.
     *
     * @param {string|undefined} center - The center's id.
     * @param {string} stage - The stage's id.
     * @returns {boolean}
     */
    function actsOn(center: string | undefined, stage: string): boolean {
        return !ROLE || (center !== undefined && ROLE.acting.centers.includes(center) && ROLE.acting.stages.includes(stage));
    }

    /**
     * The center of a clinic; of the first center for no clinic, as the service starts such an encounter there.
     *
     * @param {string} [clinic] - The clinic's id.
     * @returns {string|undefined}
     */
    function centerOfClinic(clinic?: string): string | undefined {
        return clinic ? latest?.clinics.find(c => c.id === clinic)?.center : CENTER_LIST[0]?.id;
    }

    /**
     * The clinics a patient in no queue can be queued at: those whose center the role acts on `waiting` in.
     *
     * @returns {Object[]}
     */
    function queueClinics(): IClinic[] {
        return (latest?.clinics ?? []).filter(c => actsOn(c.center, 'waiting'));
    }

    /**
     * Finds an open encounter on the board.
     *
     * @param {Function} matches - Whether an entry is the one.
     * @returns {Object|undefined} The entry and the stage it is in.
     */
    function findOpen(matches: (entry: IQueueEntry) => boolean): { entry: IQueueEntry; stage: string; } | undefined {
        for (const [ stage, entries ] of Object.entries(latest?.queues ?? {})) {
            const entry = entries.find(matches);

            if (entry) {
                return { entry, stage };
            }
        }

        return undefined;
    }

    /**
     * What a role lacks of Acting at a patient's room or a station's lounge, when it lacks something.
     *
     * @param {string} name - The room's name.
     * @returns {Object|undefined}
     */
    function roomLack(name: string): ILack | undefined {
        const room = latest?.rooms.find(r => r.name.toLowerCase() === name.toLowerCase());

        if (!room) {
            return undefined;
        }
        if (room.kind === 'lounge') {
            const center = latest?.centers?.find(c => c.stations.some(st => st.id === room.station))?.id;
            const stages = room.stages ?? [];

            return actsOn(center, stages.find(st => actsOn(center, st)) ?? '') ? undefined : { center, stage: stages[0] };
        }

        const found = room.encounterId ? findOpen(e => e.encounterId === room.encounterId) : undefined;

        if (found) {
            const center = found.entry.center ?? centerOfClinic(found.entry.clinic);

            return actsOn(center, found.stage) ? undefined : { center, stage: found.stage };
        }

        // No encounter yet: `waiting` in some center.
        return CENTER_LIST.some(c => actsOn(c.id, 'waiting')) ? undefined : { stage: 'waiting' };
    }

    /**
     * What a control needs of the role's Acting, said as a kind and what it concerns, and what the role lacks of it: the
     * same rules as the service's, so that the screen locks the controls the service would refuse (ADR 0030).
     *
     * `enc:<id>`: an open encounter, its center and current stage. `done:<id>`: reopening, `done` in its center.
     * `queue:`: starting an encounter, `waiting` where there is a clinic to queue at. `room:<name>`: a room.
     * `move:<from>|<to>`: both ends. `bypass:`: every center.
     *
     * @param {string} need - The need.
     * @returns {Object|undefined} Nothing when the role may, or when the screen does not know enough to say.
     */
    function lackOf(need: string): ILack | undefined {
        if (!ROLE || !latest) {
            return undefined;
        }

        const at = need.indexOf(':');
        const kind = need.slice(0, at);
        const arg = need.slice(at + 1);

        if (kind === 'enc') {
            const found = findOpen(e => e.encounterId === arg);
            const center = found && (found.entry.center ?? centerOfClinic(found.entry.clinic));

            return !found || actsOn(center, found.stage) ? undefined : { center, stage: found.stage };
        }
        if (kind === 'done') {
            const found = latest.done?.find(d => d.encounterId === arg);
            const center = found && centerOfClinic(found.clinic);

            return !found || actsOn(center, 'done') ? undefined : { center, stage: 'done' };
        }
        if (kind === 'queue') {
            const clinics = latest.clinics;

            return (clinics.length ? queueClinics().length : actsOn(centerOfClinic(), 'waiting'))
                ? undefined : { center: clinics.length ? undefined : centerOfClinic(), stage: 'waiting' };
        }
        if (kind === 'room') {
            return roomLack(arg);
        }
        if (kind === 'move') {
            const [ from, to ] = arg.split('|');

            return (from ? roomLack(from) : undefined) ?? (to ? roomLack(to) : undefined);
        }
        if (kind === 'bypass') {
            const missing = CENTER_LIST.find(c => !ROLE?.acting.centers.includes(c.id));

            return missing ? { center: missing.id } : undefined;
        }

        return undefined;
    }

    /**
     * Says in words what a role lacks.
     *
     * @param {Object} lack - What it lacks.
     * @returns {string}
     */
    function lackText(lack: ILack): string {
        const stage = lack.stage ? `ขั้น “${STAGE_NAMES[lack.stage] ?? lack.stage}”` : '';
        const center = lack.center ? `ศูนย์ “${CENTER_NAMES[lack.center] ?? lack.center}”` : '';

        return `บทบาท “${ROLE?.name ?? ''}” ไม่มีสิทธิ์ดำเนินการ${stage || center ? ` ที่${[ stage, center ].filter(Boolean).join(' ใน')}` : ''}`;
    }

    /**
     * Marks a control with what it needs of the role's Acting. One the role lacks stays in place, greyed with a lock, and
     * pressing it says why.
     *
     * @param {HTMLElement} node - The control.
     * @param {string} need - The need, as `lackOf` has it.
     * @returns {HTMLElement} The control.
     */
    function needs<T extends HTMLElement>(node: T, need: string): T {
        node.dataset.need = need;
        node.dataset.title = node.title;
        lockControl(node);

        return node;
    }

    /**
     * Greys a control, with a lock, while its role lacks what it needs; brings it back when it does not.
     *
     * @param {HTMLElement} node - The control.
     * @returns {void}
     */
    function lockControl(node: HTMLElement): void {
        const lack = lackOf(node.dataset.need ?? '');
        const was = node.classList.contains('locked');

        // The lock itself is drawn by the stylesheet, on the class.
        node.classList.toggle('locked', Boolean(lack));
        if (lack) {
            node.setAttribute('aria-disabled', 'true');
            node.title = lackText(lack);
        } else if (was) {
            node.removeAttribute('aria-disabled');
            node.title = node.dataset.title ?? '';
        }
    }

    /**
     * Brings every marked control up to date with the role's Acting and the board as it is now.
     *
     * @returns {void}
     */
    function lockControls(): void {
        document.querySelectorAll<HTMLElement>('[data-need]').forEach(lockControl);
    }

    // A locked control is pressed in place: the press says what the role lacks, and goes no further.
    document.addEventListener('click', event => {
        const node = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-need]');
        const lack = node && lackOf(node.dataset.need ?? '');

        if (lack) {
            event.preventDefault();
            event.stopImmediatePropagation();
            say(lackText(lack), 'warn');
        }
    }, true);

    /**
     * The tier a wait falls in.
     *
     * @param {number} seconds - How long.
     * @returns {string}
     */
    function tierOf(seconds: number): Tier {
        if (seconds >= WAIT_LONG_SECONDS) {
            return 'long';
        }

        return seconds >= WAIT_WARN_SECONDS ? 'warn' : 'ok';
    }

    /**
     * How many of these entries wait in each tier.
     *
     * @param {Object[]} entries - Queue entries.
     * @returns {Object} The count by tier.
     */
    function tierCounts(entries: IQueueEntry[]): Record<Tier, number> {
        const counts = { long: 0,
            ok: 0,
            warn: 0 };

        entries.forEach(entry => counts[tierOf(entry.waitedSeconds)]++);

        return counts;
    }

    /**
     * Whether an encounter's patient is in their own room: it is open, with a patient in it.
     *
     * @param {Object|undefined} room - The encounter's room, if it has one.
     * @returns {boolean}
     */
    function isPatientIn(room?: IRoom): boolean {
        return Boolean(room?.open && room.occupants.some(o => o.role === 'patient'));
    }

    /**
     * What is wrong with an encounter's own room, as last read: its consultation is not being recorded, or its patient
     * is not in it. A patient's room that is closed is not among the rooms.
     *
     * @param {Object} entry - The encounter's entry in its queue.
     * @returns {Object}
     */
    function roomTroubles(entry: IQueueEntry): { notInRoom: boolean; unrecorded: boolean; } {
        const room = latest?.rooms.find(r => r.kind === 'patient' && r.encounterId === entry.encounterId);

        return { notInRoom: !isPatientIn(room),
            unrecorded: Boolean(room?.unrecorded) };
    }

    /**
     * Whether a patient waits to be called: they are in their own room, and no staff member is with them.
     *
     * @param {Object} entry - The encounter's entry in its queue.
     * @param {Object[]} rooms - The rooms now.
     * @returns {boolean}
     */
    function awaitsCall(entry: IQueueEntry, rooms: IRoom[]): boolean {
        const room = rooms.find(r => r.kind === 'patient' && r.encounterId === entry.encounterId);

        return !entry.at?.length && isPatientIn(room) && !room?.occupants.some(o => o.role === 'staff');
    }

    /**
     * Makes what a column's head says of its queue: a bar of its wait tiers, then the longest wait, how many are past
     * the limit, and its station's free staff.
     *
     * @returns {HTMLElement}
     */
    function createColumnStats(): HTMLElement {
        const box = el('div', undefined, 'col-stats');
        const bar = el('div', undefined, 'tier-bar');
        const facts = el('div', undefined, 'col-facts');
        const fact = (className: string, iconName: string) => {
            const node = el('span', undefined, `col-fact ${className}`);

            node.append(icon(iconName), el('span'));

            return node;
        };

        bar.setAttribute('role', 'img');
        TIERS.forEach(([ tier ]) => bar.appendChild(el('span')).setAttribute('data-tier', tier));
        facts.append(fact('col-longest', 'clock'), fact('col-over', 'alert'), fact('col-staff', 'users'));
        box.append(bar, facts);

        return box;
    }

    /**
     * Brings a column's head up to date with the patients shown in the column.
     *
     * @param {HTMLElement} box - What createColumnStats made.
     * @param {Object[]} entries - The column's entries.
     * @param {Object[]} teams - The teams of the stations that serve its stage.
     * @param {Object[]} rooms - The rooms now.
     * @returns {void}
     */
    function updateColumnStats(box: HTMLElement, entries: IQueueEntry[], teams: ITeam[], rooms: IRoom[]): void {
        const find = (selector: string) => box.querySelector(selector) as HTMLElement;
        const counts = tierCounts(entries);

        TIERS.forEach(([ tier, label ]) => {
            const segment = find(`.tier-bar [data-tier="${tier}"]`);
            const count = counts[tier];

            segment.hidden = !count;
            segment.style.flexGrow = String(count);
            segment.title = `${label}: ${count} ราย (${Math.round(count * 100 / (entries.length || 1))}%)`;
        });
        find('.tier-bar').setAttribute('aria-label',
            TIERS.map(([ tier, label ]) => `${label} ${counts[tier]} ราย`).join(', '));

        const longest = Math.max(0, ...entries.map(e => e.waitedSeconds));

        find('.col-longest').dataset.tier = tierOf(longest);
        setText(find('.col-longest span'), `นานสุด ${waited(longest)}`);
        find('.col-over').hidden = !counts.long;
        setText(find('.col-over span'), `เกินเกณฑ์ ${counts.long}`);

        // A stage that no station serves says nothing of staff.
        const staff = find('.col-staff');
        const free = teams.reduce((n, team) => n + team.free.length, 0);
        const callable = entries.some(entry => awaitsCall(entry, rooms));
        let mood = '';
        let text = `ว่าง ${free} คน`;

        if (callable && free) {
            mood = 'idle';
            text += ' เรียกได้';
        } else if (callable) {
            mood = 'none';
            text = 'ไม่มีคนว่าง';
        }
        staff.hidden = !teams.length;
        staff.dataset.mood = mood;
        setText(find('.col-staff span'), text);

        const listed = (members: ITeamMember[]) => members.map(m => m.name || 'ไม่ระบุชื่อ').join(', ') || '—';

        staff.title = teams
            .map(team => `${team.name ?? team.id}: ว่าง ${listed(team.free)} · ไม่ว่าง ${listed(team.busy)}`)
            .join('\n');
    }

    /**
     * Draws the legend of the columns' wait bars, with the whole board's count in each tier.
     *
     * @param {Object} queues - The queues by stage.
     * @returns {void}
     */
    function drawLegend(queues: Record<string, IQueueEntry[]>): void {
        const legend = $('tier-legend');

        if (!legend.childElementCount) {
            legend.appendChild(el('span', 'เวลารอ', 'tier-legend-title'));
            TIERS.forEach(([ tier, label, iconName ]) => {
                const key = el('span', undefined, 'tier-key');

                key.dataset.tier = tier;
                key.append(el('i', undefined, 'swatch'), icon(iconName), el('span', label, 'tier-name'), el('b'));
                legend.appendChild(key);
            });
        }

        const counts = tierCounts(STAGES.flatMap(([ id ]) => queues[id] ?? []));

        TIERS.forEach(([ tier ]) => setText(
            legend.querySelector(`[data-tier="${tier}"] b`) as Element, String(counts[tier])));
    }

    /**
     * Draws each station as a team in a slim strip: a dot for each of its staff, how many are free and busy, and
     * behind that who they are, each busy one with the patient they are with.
     *
     * @param {Object[]} teams - The teams.
     * @returns {void}
     */
    function drawTeams(teams: ITeam[]): void {
        // The wait legend shares the strip's row, and stays when there is no station.
        $('teams-label').hidden = !teams.length && !OUTSIDE_STATIONS.length;
        arrange($('team-list'), [ ...teams.map(team => {
            const node = kept(teamNodes, team.id, () => createTeam(team.id));

            updateTeam(node, team);

            return node;
        }), ...OUTSIDE_STATIONS.map(station => kept(outsideNodes, station.id, () => createOutsideStation(station.id))) ]);
        outsideNodes.forEach((_, key) => OUTSIDE_STATIONS.some(s => s.id === key) || outsideNodes.delete(key));
    }

    /**
     * Makes the chip of a station beyond the role's Viewing: dashed, with its id and a lock, and nothing of its staff.
     *
     * @param {string} station - The station's id.
     * @returns {HTMLElement}
     */
    function createOutsideStation(station: string): HTMLElement {
        const chip = el('span', undefined, 'team outside-station');

        chip.dataset.station = station;
        chip.title = `สถานี ${station}: อยู่นอกบทบาทนี้`;
        chip.append(icon('lock'), el('b', station));

        return chip;
    }

    /**
     * Makes a station's team: its counts, which open the names.
     *
     * @param {string} station - The station's id.
     * @returns {HTMLDetailsElement}
     */
    function createTeam(station: string): HTMLDetailsElement {
        const node = el('details', undefined, 'team');
        const summary = el('summary');

        node.dataset.station = station;
        summary.append(el('b'), el('span', undefined, 'team-dots'), el('span', undefined, 'team-free'),
            el('span', undefined, 'team-busy'));
        node.append(summary, el('div', undefined, 'team-pop'));

        return node;
    }

    /**
     * Brings a station's team up to date.
     *
     * @param {HTMLDetailsElement} node - The team's element.
     * @param {Object} team - The team.
     * @returns {void}
     */
    function updateTeam(node: HTMLDetailsElement, team: ITeam): void {
        const pop = node.querySelector('.team-pop') as HTMLElement;
        const stage = stageNames(team.stages);

        setText(node.querySelector('summary b') as Element, team.name ?? team.id);
        setText(node.querySelector('.team-free') as Element, `ว่าง ${team.free.length}`);
        setText(node.querySelector('.team-busy') as Element, `ไม่ว่าง ${team.busy.length}`);
        (node.querySelector('summary') as HTMLElement).title = stage;

        const dots = node.querySelector('.team-dots') as HTMLElement;

        if (changed(dots, [ team.free, team.busy ])) {
            const dot = (state: 'busy' | 'free', m: ITeamMember, doing: string) => {
                const mark = el('i', undefined, 'team-dot');

                mark.dataset.state = state;
                mark.title = `${m.name || 'ไม่ระบุชื่อ'}: ${doing}`;

                return mark;
            };

            dots.textContent = '';
            dots.append(...team.free.map(m => dot('free', m, 'ว่าง')),
                ...team.busy.map(m => dot('busy', m, `กับ ${m.hn}`)));
        }
        if (!changed(pop, [ stage, team.free, team.busy ])) {
            return;
        }

        const member = (m: ITeamMember, hn?: string) => {
            const line = el('div', undefined, 'team-member');
            const who = m.name || 'ไม่ระบุชื่อ';

            line.dataset.state = hn === undefined ? 'free' : 'busy';
            line.append(el('span', initials(who), 'avatar'), el('span', who, 'person-name'),
                el('span', hn === undefined ? 'ว่าง' : `กับ ${hn}`, 'team-with'));

            return line;
        };

        pop.textContent = '';
        pop.appendChild(el('div', `ขั้น: ${stage}`, 'team-stage'));
        team.free.forEach(m => pop.appendChild(member(m)));
        team.busy.forEach(m => pop.appendChild(member(m, m.hn)));
    }

    /**
     * The rooms of the patients who are in their own room with no encounter, so in no queue, the longest wait first.
     *
     * @param {Object[]} rooms - The rooms now.
     * @returns {Object[]}
     */
    function unqueuedRooms(rooms: IRoom[]): IRoom[] {
        return rooms.filter(r => r.kind === 'patient' && !r.encounterId && isPatientIn(r))
            .sort((a, b) => (b.unqueuedSeconds ?? 0) - (a.unqueuedSeconds ?? 0) || a.name.localeCompare(b.name));
    }

    /**
     * Draws the strip of the patients in no queue, whom nobody calls. It is the center's: they have no clinic yet, so
     * the clinic filter leaves it alone.
     *
     * @param {Object[]} rooms - The rooms now.
     * @returns {void}
     */
    function drawUnqueued(rooms: IRoom[]): void {
        const waiting = unqueuedRooms(rooms);
        const strip = $('unqueued');
        const focused = document.activeElement as HTMLElement | null;

        strip.hidden = !waiting.length;
        setText(strip.querySelector('.count') as Element, String(waiting.length));
        arrange(strip.querySelector('.uq-list') as Element, waiting.map(room => {
            const card = kept(unqueuedNodes, room.name, () => createUnqueued(room.name));

            updateUnqueued(card, room);

            return card;
        }));
        unqueuedNodes.forEach((card, key) => card.isConnected || unqueuedNodes.delete(key));
        if (focused?.isConnected && document.activeElement !== focused) {
            focused.focus({ preventScroll: true });
        }
    }

    /**
     * Makes the card of a patient in no queue: their HN, their wait, what the HIS said, and the button that queues
     * them, which asks the clinic first when the center has more than one.
     *
     * @param {string} hn - The patient's HN, which names their room.
     * @returns {HTMLElement}
     */
    function createUnqueued(hn: string): HTMLElement {
        const card = el('div', undefined, 'uq-card');
        const wait = el('span', undefined, 'uq-wait');
        const go = needs(button('เข้าคิว', 'uq-go primary', 'arrow'), 'queue:');

        card.dataset.hn = hn;
        wait.append(icon('clock'), el('span', undefined, 'wait'));
        card.append(el('b', hn, 'uq-hn'), wait, el('span', undefined, 'badge uq-appointment'),
            joinButton(hn, 'uq-join secondary'), createQueueAction(hn, go));

        return card;
    }

    /**
     * Makes the button that queues a patient in no queue, with the choice of clinic it asks first when the center has
     * more than one.
     *
     * @param {string} hn - The patient's HN.
     * @param {HTMLButtonElement} go - The button.
     * @returns {HTMLElement} Both.
     */
    function createQueueAction(hn: string, go: HTMLButtonElement): HTMLElement {
        const action = el('div', undefined, 'uq-action');
        const choice = el('div', undefined, 'uq-clinics');

        choice.hidden = true;
        choice.setAttribute('role', 'group');
        choice.setAttribute('aria-label', `เลือกคลินิกของ HN ${hn}`);
        go.addEventListener('click', () => {
            // Only the clinics whose center the role acts on `waiting` in are offered.
            const clinics = latest?.clinics.length ? queueClinics() : [];

            if (clinics.length < 2) {
                queuePatient(hn, clinics[0], go);

                return;
            }

            const open = Boolean(choice.hidden);

            closeClinicChoices();
            choice.hidden = !open;
            go.setAttribute('aria-expanded', String(open));
            if (open) {
                choice.querySelector('button')?.focus();
            }
        });
        action.append(go, choice);
        drawClinicChoice(action, hn, go);

        return action;
    }

    /**
     * Fills the choice of clinic with the center's clinics, leaving it alone while they are the same.
     *
     * @param {HTMLElement} action - The button that queues and its choice, or an element that holds them.
     * @param {string} hn - The patient's HN.
     * @param {HTMLButtonElement} go - The button.
     * @returns {void}
     */
    function drawClinicChoice(action: HTMLElement, hn: string, go: HTMLButtonElement): void {
        const choice = action.querySelector('.uq-clinics') as HTMLElement;
        const clinics = queueClinics();

        if (!changed(choice, clinics)) {
            return;
        }

        choice.textContent = '';
        choice.appendChild(el('p', 'เข้าคิวคลินิกไหน'));
        clinics.forEach(clinic => {
            const pick = button(clinic.name, 'secondary');

            pick.dataset.clinic = clinic.id;
            pick.addEventListener('click', () => {
                closeClinicChoices();
                queuePatient(hn, clinic, go);
            });
            choice.appendChild(pick);
        });
    }

    /**
     * Brings the card of a patient in no queue up to date.
     *
     * @param {HTMLElement} card - The card.
     * @param {Object} room - The patient's room.
     * @returns {void}
     */
    function updateUnqueued(card: HTMLElement, room: IRoom): void {
        const seconds = room.unqueuedSeconds ?? 0;
        const badge = card.querySelector('.uq-appointment') as HTMLElement;

        card.dataset.tier = tierOf(seconds);
        setText(card.querySelector('.wait') as Element, waited(seconds));

        // Without the HIS, or before it was asked, there is nothing to say of their appointments.
        badge.hidden = !room.appointment;
        if (changed(badge, room.appointment ?? '') && room.appointment) {
            const [ iconName, text ] = UNQUEUED_APPOINTMENTS[room.appointment];

            badge.dataset.appointment = room.appointment;
            badge.textContent = '';
            badge.append(icon(iconName), el('span', text));
        }
        drawClinicChoice(card, room.name, card.querySelector('.uq-go') as HTMLButtonElement);
    }

    /**
     * Starts the encounter of a patient in no queue, which puts them in waiting. Refused, they stay in the strip and
     * the coordinator is told why.
     *
     * @param {string} hn - The patient's HN.
     * @param {Object|undefined} clinic - The clinic, if the center has any.
     * @param {HTMLButtonElement} trigger - The button that asked.
     * @returns {void}
     */
    function queuePatient(hn: string, clinic: IClinic | undefined, trigger: HTMLButtonElement): void {
        say();
        hold(trigger, act('/encounters', { clinic: clinic?.id,
            hn }), result => {
            if (!failed(result)) {
                say(`HN ${hn} เข้าคิวแล้ว${clinic ? ` (${clinic.name})` : ''}`, 'ok');

                return;
            }

            const error = result.body.error ?? '';
            let why = '';

            if (error.includes('recorder bot')) {
                why = ': ระบบบันทึกรับห้องนี้ไม่ได้ (อาจเต็ม)';
            } else if (error.includes('clinic')) {
                why = ': ระบบไม่รู้จักคลินิกนี้';
            }
            say(`เข้าคิว HN ${hn} ไม่สำเร็จ${why}`, 'error');
        });
    }

    /**
     * Closes every open choice of clinic.
     *
     * @returns {HTMLElement|undefined} The button of the one that was open, if any was.
     */
    function closeClinicChoices(): HTMLElement | undefined {
        let was: HTMLElement | undefined;

        document.querySelectorAll<HTMLElement>('.uq-action').forEach(action => {
            const choice = action.querySelector('.uq-clinics') as HTMLElement;
            const go = action.firstElementChild as HTMLElement;

            if (!choice.hidden) {
                was = go;
                choice.hidden = true;
                go.setAttribute('aria-expanded', 'false');
            }
        });

        return was;
    }

    /**
     * Takes the coordinator to the strip of the patients in no queue.
     *
     * @returns {void}
     */
    function revealUnqueued(): void {
        $('unqueued').scrollIntoView({
            behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
            block: 'nearest'
        });
        $('unqueued').querySelector<HTMLElement>('.uq-go')?.focus({ preventScroll: true });
    }

    /**
     * Draws the clinic filter, and below it the board with the patients of the clinic picked, or of every clinic. So
     * does the header's figure of appointments; its other figures and everything else stay the center's.
     *
     * @param {Object} state - The state.
     * @returns {void}
     */
    function drawBoard(state: IState): void {
        CLINIC_NAMES = Object.fromEntries(state.clinics.map(c => [ c.id, c.name ]));
        CENTER_NAMES = Object.fromEntries((state.centers ?? []).map(c => [ c.id, c.name ]));
        PATHWAY_NAMES = Object.fromEntries((state.centers ?? []).flatMap(c => c.pathways).map(p => [ p.id, p.name ]));
        STATION_NAMES = Object.fromEntries((state.centers ?? []).flatMap(c => c.stations).map(s => [ s.id, s.name ]));

        // A clinic kept from before that the center no longer has shows all of them.
        CLINIC_SHOWN = state.clinics.some(c => c.id === clinicPick) ? clinicPick : '';
        drawClinicFilter(state);
        drawAppointments(state.telemed);

        const shown = (entries: IQueueEntry[]) =>
            CLINIC_SHOWN ? entries.filter(e => e.clinic === CLINIC_SHOWN) : entries;
        const eachShown = (lists: Record<string, IQueueEntry[]>) =>
            Object.fromEntries(Object.entries(lists).map(([ key, entries ]) => [ key, shown(entries) ]));

        drawQueues(eachShown(state.queues), {
            doctors: eachShown(state.examination.doctors),
            unassigned: shown(state.examination.unassigned)
        }, state.teams, state.rooms);
    }

    /**
     * Draws the choice of all clinics and each of the center's clinics, each with how many patients it has. A center
     * with no clinics has nothing to choose.
     *
     * @param {Object} state - The state.
     * @returns {void}
     */
    function drawClinicFilter(state: IState): void {
        const entries = Object.values(state.queues).flat();

        $('clinic-filter').hidden = !state.clinics.length;
        $('clinic-filter').previousElementSibling?.toggleAttribute('hidden', !state.clinics.length);
        arrange($('clinic-filter'), [ { id: '', name: 'ทุกคลินิก' }, ...state.clinics ].map(({ id, name }) => {
            const choice = kept(clinicNodes, id, () => {
                const node = button('', '');

                node.dataset.clinic = id;
                node.addEventListener('click', () => pickClinic(id));

                return node;
            });

            // A clinic of a center beyond Viewing stays in the list, greyed and struck through, and is not chosen.
            const outside = Boolean(id) && !seesCenter(state.clinics.find(c => c.id === id)?.center);

            setText(choice.firstElementChild as Element, name);
            choice.classList.toggle('outside', outside);
            choice.title = outside ? `${name}: อยู่นอกบทบาทนี้` : '';
            choice.setAttribute('aria-disabled', String(outside));
            choice.dataset.count = outside ? '' : String(id ? entries.filter(e => e.clinic === id).length : entries.length);
            choice.setAttribute('aria-pressed', String(id === CLINIC_SHOWN));

            return choice;
        }));
    }

    /**
     * Follows a clinic, or all of them, and keeps that for this tab.
     *
     * @param {string} id - The clinic, or none for all.
     * @returns {void}
     */
    function pickClinic(id: string): void {
        if (id && latest && !seesCenter(latest.clinics.find(c => c.id === id)?.center)) {
            return;
        }
        clinicPick = id;
        sessionStorage.setItem(CLINIC_KEY, id);
        if (latest) {
            drawBoard(latest);
            loadToday();
        }
    }

    /**
     * Opens or closes today's figures.
     *
     * @param {boolean} open - Whether they are shown.
     * @returns {void}
     */
    function showToday(open: boolean): void {
        $('today').hidden = !open;
        $('today-toggle').setAttribute('aria-expanded', String(open));
    }

    /**
     * Reads today's figures of the clinic followed and draws them. Figures that cannot be read leave the last ones: the
     * state's refresh tells of a service that cannot be reached.
     *
     * @returns {void}
     */
    function loadToday(): void {
        const token = sessionStorage.getItem(TOKEN_KEY);
        const clinic = CLINIC_SHOWN;

        fetch(`screen/api/today?clinic=${encodeURIComponent(clinic)}`, { headers: { Authorization: `Bearer ${token}` } })
            .then(response => response.ok ? response.json() : undefined)
            .then((figures?: ITodayFigures) => {
                // Another clinic may have been picked, or the coordinator signed out, while these were on their way.
                if (figures && clinic === CLINIC_SHOWN && sessionStorage.getItem(TOKEN_KEY) === token) {
                    $('today').dataset.clinic = clinic;
                    drawToday(figures);
                }
            })
            .catch(() => undefined);
    }

    /**
     * Describes how long something took, in hours and minutes.
     *
     * @param {number} seconds - How long.
     * @returns {string}
     */
    function duration(seconds: number): string {
        const minutes = Math.floor(seconds / 60);

        return minutes < 60 ? `${minutes} นาที` : `${Math.floor(minutes / 60)} ชม. ${minutes % 60} นาที`;
    }

    /**
     * Fills one of today's tiles.
     *
     * @param {string} id - The tile.
     * @param {string} value - Its figure.
     * @param {string} note - What the figure is of.
     * @returns {void}
     */
    function drawTile(id: string, value: string, note: string): void {
        setText($(id).querySelector('strong') as Element, value);
        setText($(id).querySelector('.today-note') as Element, note);
    }

    /**
     * Draws today's figures, and today's completions on the button that opens them.
     *
     * @param {Object} figures - The figures.
     * @returns {void}
     */
    function drawToday(figures: ITodayFigures): void {
        const { averageSeconds, done, longest, started } = figures;

        setText($('today-toggle-text'), seesStage('done') ? `สถิติวันนี้ · เสร็จ ${done}` : 'สถิติวันนี้');
        const doneSeen = seesStage('done');

        drawTile('today-done', doneSeen ? String(done) : '–', doneSeen ? `จาก ${started} ราย ที่เข้ามา` : 'ขั้นเสร็จสิ้นอยู่นอกบทบาทนี้');
        drawTile('today-average', averageSeconds === undefined ? '–' : duration(averageSeconds),
            doneSeen ? averageSeconds === undefined ? 'ยังไม่มีรายที่เสร็จ' : 'ของที่เสร็จแล้ววันนี้' : 'ขั้นเสร็จสิ้นอยู่นอกบทบาทนี้');
        drawTile('today-longest', longest ? duration(longest.seconds) : '–', longest
            ? `${STAGE_NAMES[longest.stage] ?? longest.stage} ตั้งแต่ ${clockTime(longest.since)}`
            : 'ยังไม่มีการรอ');
        drawStageAverages(figures.stages);
        drawHours(figures.hours);
    }

    /**
     * Draws the average wait of each stage as a bar against the 15-minute limit.
     *
     * @param {Object[]} stages - The stages, in order.
     * @returns {void}
     */
    function drawStageAverages(stages: ITodayFigures['stages']): void {
        const titles = stages.map(s => STAGE_NAMES[s.id] ?? s.id);

        if (!changed($('today-stages'), [ stages, titles ])) {
            return;
        }

        // The scale leaves room past the limit, so that its line shows even when every stage is short.
        const max = Math.max(WAIT_LONG_SECONDS * 1.4, ...stages.map(s => s.averageSeconds ?? 0));

        $('today-stages').replaceChildren(...stages.map(({ averageSeconds }, i) => {
            if (averageSeconds === null) {
                return lockedRow(stages[i]?.id ?? '', titles[i]);
            }

            const seconds = averageSeconds ?? 0;
            const minutes = averageSeconds === undefined ? '–' : (averageSeconds / 60).toFixed(1);
            const over = tierOf(seconds) === 'long';
            const row = el('div', undefined, 'hbar');
            const track = el('span', undefined, 'hbar-track');
            const fill = el('span', undefined, 'hbar-fill');
            const limit = el('span', undefined, 'hbar-limit');
            const value = el('span', undefined, 'hbar-value');

            row.dataset.stage = stages[i]?.id ?? '';
            row.dataset.tier = tierOf(seconds);
            row.title = averageSeconds === undefined
                ? `${titles[i]}: วันนี้ยังไม่มีรายที่ผ่านขั้นนี้`
                : `${titles[i]}: เฉลี่ย ${minutes} นาที${over ? ' (เกินเกณฑ์ 15 นาที)' : ''}`;
            fill.style.width = `${seconds * 100 / max}%`;
            limit.style.left = `${WAIT_LONG_SECONDS * 100 / max}%`;
            track.append(fill, limit);
            if (over) {
                value.appendChild(icon('alert'));
            }
            value.appendChild(el('span', minutes));
            row.append(el('span', titles[i], 'hbar-name'), track, value);

            return row;
        }));
    }

    /**
     * Makes the row of a stage beyond the role's Viewing in the chart of the stages' averages: its name and a lock.
     *
     * @param {string} id - The stage's id.
     * @param {string} title - Its name.
     * @returns {HTMLElement}
     */
    function lockedRow(id: string, title: string): HTMLElement {
        const row = el('div', undefined, 'hbar locked');

        row.dataset.stage = id;
        row.title = `${title}: อยู่นอกบทบาทนี้`;
        row.append(el('span', title, 'hbar-name'), el('span', undefined, 'hbar-track'), el('span', undefined, 'hbar-value'));
        (row.lastElementChild as HTMLElement).appendChild(icon('lock'));

        return row;
    }

    /**
     * Draws the encounters started and done in each hour, side by side.
     *
     * @param {Object[]} hours - The hours, the one it is now last.
     * @returns {void}
     */
    function drawHours(hours: ITodayFigures['hours']): void {
        if (!changed($('today-hours'), hours)) {
            return;
        }

        const top = Math.max(1, ...hours.flatMap(h => [ h.started, h.done ]));

        $('today-hourly').dataset.wide = String(hours.length > 12);
        $('today-hours-none').hidden = hours.length > 0;
        $('today-hours').replaceChildren(...hours.map(({ done, hour, started }, i) => {
            const time = `${String(hour).padStart(2, '0')}:00`;
            const group = el('div', undefined, 'hour-group');
            const bars = el('div', undefined, 'hour-bars');
            const label = el('span', undefined, 'hour-label');
            const series: [string, number, string][] = [ [ 'in', started, 'เข้าใหม่' ], [ 'out', done, 'เสร็จ' ] ];

            series.forEach(([ key, count, name ]) => {
                const bar = el('span', undefined, `hour-bar ${key}`);

                bar.style.height = `${count * 100 / top}%`;
                bar.title = `${time}: ${name} ${count} ราย`;
                bar.appendChild(el('span', String(count), 'hour-value'));
                bars.appendChild(bar);
            });
            label.appendChild(el('span', time));
            if (i === hours.length - 1) {
                label.appendChild(el('span', 'ตอนนี้'));
            }
            group.append(bars, label);

            return group;
        }));

        // The latest hours are the ones to see.
        $('today-hours').scrollLeft = $('today-hours').scrollWidth;
    }

    /**
     * Draws the board: a column for each stage, in the pathway's order, with a card for each of its patients. A stage
     * with nobody collapses to a narrow strip.
     *
     * @param {Object} queues - The queues by stage.
     * @param {Object} examination - Examination's queue split by doctor.
     * @param {Object[]} teams - The stations' teams.
     * @param {Object[]} rooms - The rooms now.
     * @returns {void}
     */
    function drawQueues(queues: Record<string, IQueueEntry[]>, examination: IExamination, teams: ITeam[],
            rooms: IRoom[]): void {
        const list = $('queue-list');
        const focused = document.activeElement as HTMLElement | null;
        const drawn = new Set<string>();

        arrange(list, [ ...STAGES.map(([ id, name, iconName ], index) => {
            const column = kept(columnNodes, id, () => createColumn(id, name, iconName));
            const entries = queues[id] ?? [];
            const body = column.querySelector('.col-body') as HTMLElement;
            const card = (entry: IQueueEntry, position: number, noDoctor = false) => {
                const key = `${id}|${entry.encounterId}`;
                const ticket = kept(ticketNodes, key, () => createTicket(entry));

                drawn.add(key);
                updateTicket(ticket, entry, position, index, noDoctor);

                return ticket;
            };

            // A stage beyond Viewing is a lane of its own kind: hatched, locked, with nothing in it (ADR 0030).
            const outside = !seesStage(id);

            column.classList.toggle('outside', outside);
            column.classList.toggle('collapsed', !outside && !entries.length);
            column.title = outside ? `${name}: อยู่นอกบทบาทนี้` : entries.length ? '' : `${name}: ไม่มีผู้ป่วย`;
            setText(column.querySelector('.stage-name') as Element, name);
            setText(column.querySelector('h3 .count') as Element, String(entries.length));
            drawLaneActing(column, id);
            updateColumnStats(column.querySelector('.col-stats') as HTMLElement, entries,
                teams.filter(team => team.stages.includes(id)), rooms);
            if (id === 'examination') {
                drawExamination(body, examination, card);
            } else {
                arrange(body, entries.map((entry, position) => card(entry, position)));
            }

            return column;
        }), drawDoneLane() ]);
        // A column with patients shares the width, up to a card's comfortable width: a lone column stretched across
        // the screen pushes a card's wait and action far from its HN.
        list.style.gridTemplateColumns = STAGES
            .map((([ id ]) => queues[id]?.length ? 'minmax(14rem, 24rem)' : seesStage(id) ? '2.8rem' : '3.6rem') as (stage: [string, string, string]) => string)
            .concat(!seesStage('done') ? '3.6rem' : doneNodes.size && !doneLaneFolded ? 'minmax(14rem, 20rem)' : '2.8rem')
            .join(' ');
        ticketNodes.forEach((_, key) => drawn.has(key) || ticketNodes.delete(key));

        // A card that changed its place was taken out of the page for a moment, which takes the focus off it.
        if (focused?.isConnected && document.activeElement !== focused) {
            focused.focus({ preventScroll: true });
        }
    }

    /**
     * Draws the last lane of the board: today's done encounters, newest first, which can be reopened (ADR 0032). It
     * folds to a strip, and is a strip while there is nothing in it.
     *
     * @returns {HTMLElement}
     */
    function drawDoneLane(): HTMLElement {
        const column = kept(columnNodes, '#done', createDoneColumn);
        const entries = (latest?.done ?? []).filter(d => !CLINIC_SHOWN || d.clinic === CLINIC_SHOWN);
        const outside = !seesStage('done');
        const folded = doneLaneFolded && entries.length > 0;
        const body = column.querySelector('.col-body') as HTMLElement;
        const fold = column.querySelector('.lane-fold') as HTMLButtonElement;
        const drawn = new Set<string>();

        column.classList.toggle('outside', outside);
        column.classList.toggle('collapsed', !outside && (folded || !entries.length));
        fold.setAttribute('aria-expanded', String(!folded && entries.length > 0));
        fold.title = outside ? 'อยู่นอกบทบาทนี้' : folded ? 'กดเพื่อดูรายการที่เสร็จสิ้นวันนี้' : entries.length ? 'กดเพื่อย่อช่องนี้' : '';
        setText(column.querySelector('h3 .count') as Element, String(entries.length));
        drawLaneActing(column, 'done');
        arrange(body, entries.map(d => {
            const card = kept(doneNodes, d.encounterId, () => createDoneCard(d));

            drawn.add(d.encounterId);
            updateDoneCard(card, d);

            return card;
        }));
        doneNodes.forEach((_, key) => drawn.has(key) || doneNodes.delete(key));

        return column;
    }

    /**
     * Makes the done lane: its head, which folds it, and the body its cards go in.
     *
     * @returns {HTMLElement}
     */
    function createDoneColumn(): HTMLElement {
        const column = el('div', undefined, 'queue');
        const title = el('h3');
        const fold = el('button', DONE_LANE, 'stage-name lane-fold');

        column.id = 'queue-done';
        column.dataset.stage = 'done';
        fold.type = 'button';
        fold.addEventListener('click', () => {
            doneLaneFolded = !doneLaneFolded;
            if (latest) {
                drawBoard(latest);
            }
        });
        title.appendChild(el('span', undefined, 'tile')).appendChild(icon('check'));
        title.append(fold, el('span', undefined, 'count'), el('span', undefined, 'lane-acting'));
        column.append(title, createOutsideNote(), el('div', undefined, 'col-body'));

        return column;
    }

    /**
     * Makes the card of a done encounter. A click anywhere on it opens its panel.
     *
     * @param {Object} done - The done encounter.
     * @returns {HTMLElement}
     */
    function createDoneCard(done: IDoneEntry): HTMLElement {
        const ticket = el('div', undefined, 'ticket done-card');
        const face = el('div', undefined, 'queue-entry');
        const open = el('button', undefined, 'card-open');
        const hn = button(done.hn, 'hn-link');

        open.type = 'button';
        open.setAttribute('aria-haspopup', 'dialog');
        open.setAttribute('aria-label', `รายละเอียดของ ${done.hn} ที่เสร็จสิ้นแล้ว`);
        open.addEventListener('click', () => openDoneDetail(done.encounterId));
        ticket.addEventListener('click', event => {
            if (event.detail < 2 && !(event.target as Element).closest('button')) {
                openDoneDetail(done.encounterId);
            }
        });
        hn.title = 'ดูห้องของผู้ป่วย';
        hn.addEventListener('click', () => revealRoom(done.hn));
        face.dataset.encounter = done.encounterId;
        face.append(open, el('div', undefined, 'card-line'), el('div', undefined, 'done-meta'));
        face.querySelector('.card-line')?.append(hn, el('span', undefined, 'done-time'));
        ticket.appendChild(face);

        return ticket;
    }

    /**
     * The name a done encounter's marker goes by.
     *
     * @param {Object} done - The done encounter.
     * @returns {string}
     */
    function doneByName(done: IDoneEntry): string {
        if (done.doneBy === 'system') {
            return 'ระบบโรงพยาบาล';
        }

        return done.doneByName || done.doneBy || '—';
    }

    /**
     * Brings a done card up to date: when it was done, by whom, from which stage, and whether its patient has left.
     *
     * @param {HTMLElement} card - The card.
     * @param {Object} done - The done encounter.
     * @returns {void}
     */
    function updateDoneCard(card: HTMLElement, done: IDoneEntry): void {
        const meta = card.querySelector('.done-meta') as HTMLElement;
        const line = card.querySelector('.card-line') as HTMLElement;

        setText(line.querySelector('.done-time') as Element, clockTime(done.doneAt));
        if (changed(meta, [ done, CLINIC_NAMES[done.clinic ?? ''] ])) {
            meta.textContent = '';
            if (done.clinic && !CLINIC_SHOWN) {
                meta.appendChild(el('span', CLINIC_NAMES[done.clinic] ?? done.clinic, 'badge clinic'));
            }
            meta.append(el('span', `ก่อนเสร็จ: ${done.stageBeforeName}`), el('span', `โดย ${doneByName(done)}`));
            if (!done.inRoom) {
                meta.appendChild(el('span', 'ออกจากห้องแล้ว'));
            }
        }
        card.dataset.selected = String(selectedDone && selected === done.encounterId);
    }

    /**
     * Opens a done encounter's panel over the board.
     *
     * @param {string} encounterId - The encounter.
     * @returns {void}
     */
    function openDoneDetail(encounterId: string): void {
        selected = encounterId;
        selectedDone = true;
        reopenAsk = false;
        $('detail').hidden = false;
        setBehindDetail(true);
        drawDetail();
        $('detail').querySelector<HTMLElement>('.sheet-close')?.focus();
    }

    /**
     * What stops a done encounter being reopened, if the screen can tell: its patient has another open encounter, or
     * the stage before done has left its pathway.
     *
     * @param {Object} done - The done encounter.
     * @returns {Object|undefined} The words, and the other encounter's card when there is one.
     */
    function reopenBlock(done: IDoneEntry): { go?: string; text: string; } | undefined {
        const other = allEntries().find(e => e.hn === done.hn);

        if (other) {
            const stage = STAGE_NAMES[stageOf(other)] ?? stageOf(other);
            const clinic = other.clinic ? CLINIC_NAMES[other.clinic] ?? other.clinic : '';

            return { go: other.encounterId,
                text: `เปิดกลับไม่ได้: HN นี้มี encounter อื่นเปิดอยู่${clinic ? `ที่คลินิก ${clinic}` : ''} ขั้น “${stage}” ต้องจัดการอันนั้นก่อน` };
        }
        if (!done.pathwayStages.includes(done.stageBefore)) {
            return { text: `เปิดกลับไม่ได้: ขั้น “${done.stageBeforeName}” ไม่อยู่ใน pathway ของคลินิกนี้แล้ว` };
        }

        return undefined;
    }

    /**
     * The stage an open encounter is in, by its entry's history.
     *
     * @param {Object} entry - The encounter's entry in its queue.
     * @returns {string}
     */
    function stageOf(entry: IQueueEntry): string {
        return entry.history[entry.history.length - 1]?.stage ?? '';
    }

    /**
     * The place a done encounter would have in its stage's queue if it were reopened now: where its time in that stage
     * puts it among those waiting there (in examination, among its doctor's).
     *
     * @param {Object} done - The done encounter.
     * @returns {number}
     */
    function reopenPlace(done: IDoneEntry): number {
        const since = Date.parse(done.history[done.history.length - 2]?.at ?? done.doneAt);
        const queue = done.stageBefore === 'examination'
            ? (done.doctor === undefined ? latest?.examination.unassigned : latest?.examination.doctors[done.doctor])
            : latest?.queues[done.stageBefore];

        return 1 + (queue ?? []).filter(e => Date.parse(e.history[e.history.length - 1]?.at ?? '') < since).length;
    }

    /**
     * Draws the open panel of a done encounter: the facts, its pathway with where it will return to, and in the foot the
     * way to reopen it, or why that cannot be.
     *
     * @param {Object} done - The done encounter.
     * @returns {void}
     */
    function drawDoneDetail(done: IDoneEntry): void {
        const holder = $('detail');
        let sheet = holder.querySelector<HTMLElement>('.sheet');

        if (sheet && sheet.dataset.kind !== 'done') {
            sheet.remove();
            sheet = null;
        }
        if (!sheet) {
            sheet = holder.appendChild(createDoneSheet(done));
        }
        if (sheet.dataset.key !== done.encounterId) {
            sheet.dataset.key = done.encounterId;
            reopenAsk = false;
        }

        const block = reopenBlock(done);
        const place = reopenPlace(done);

        if (changed(sheet, [ done, block, place, reopenAsk, CLINIC_NAMES, ROLE?.acting ])) {
            fillDoneSheet(sheet, done, block, place);
        }
        doneNodes.forEach((card, key) => {
            card.dataset.selected = String(key === done.encounterId);
        });
    }

    /**
     * Makes the panel of a done encounter, with the places its parts are drawn in.
     *
     * @param {Object} done - The done encounter.
     * @returns {HTMLElement}
     */
    function createDoneSheet(done: IDoneEntry): HTMLElement {
        const sheet = el('aside', undefined, 'sheet');
        const head = el('div', undefined, 'sheet-head');
        const top = el('div', undefined, 'sheet-top');
        const title = el('div', undefined, 'sheet-title');
        const hn = button(done.hn, 'hn-link sheet-hn');
        const close = el('button', undefined, 'sheet-close ghost');

        sheet.dataset.kind = 'done';
        sheet.setAttribute('role', 'dialog');
        sheet.setAttribute('aria-modal', 'true');
        sheet.setAttribute('aria-label', `รายละเอียดผู้ป่วย HN ${done.hn} ที่เสร็จสิ้นแล้ว`);
        hn.title = 'ดูห้องของผู้ป่วย';
        hn.addEventListener('click', () => revealRoom(done.hn));
        close.type = 'button';
        close.setAttribute('aria-label', 'ปิด');
        close.appendChild(icon('x'));
        close.addEventListener('click', () => closeDetail());
        title.append(el('span', 'ผู้ป่วย HN · เสร็จสิ้นแล้ว', 'sheet-eyebrow'), hn);
        top.append(title, close);
        head.append(top, el('div', undefined, 'sheet-alerts'), el('dl', undefined, 'facts'));
        sheet.append(head, el('div', undefined, 'sheet-body'), el('div', undefined, 'sheet-foot'));

        return sheet;
    }

    /**
     * Draws the parts of a done encounter's panel that follow what the service says.
     *
     * @param {HTMLElement} sheet - The panel.
     * @param {Object} done - The done encounter.
     * @param {Object|undefined} block - What stops it being reopened, if anything.
     * @param {number} place - The place it would have in its queue.
     * @returns {void}
     */
    function fillDoneSheet(sheet: HTMLElement, done: IDoneEntry, block: { go?: string; text: string; } | undefined,
            place: number): void {
        const alerts = sheet.querySelector('.sheet-alerts') as HTMLElement;
        const facts = sheet.querySelector('.facts') as HTMLElement;
        const body = sheet.querySelector('.sheet-body') as HTMLElement;
        const foot = sheet.querySelector('.sheet-foot') as HTMLElement;
        const where = (stage: string) => STAGE_NAMES[stage] ?? stage;

        const lack = lackOf(`done:${done.encounterId}`);

        alerts.textContent = '';

        // Reopening needs Acting on `done` in the encounter's center.
        if (lack) {
            const alert = el('div', undefined, 'sheet-alert');

            alert.dataset.kind = 'locked';
            alert.setAttribute('role', 'alert');
            alert.append(icon('lock'), el('span', `${lackText(lack)}: เปิดกลับไม่ได้`));
            alerts.appendChild(alert);
        }
        if (block) {
            const alert = el('div', undefined, 'sheet-alert');
            const words = el('span', block.text);

            alert.dataset.kind = 'not-in-room';
            alert.setAttribute('role', 'alert');
            alert.append(icon('alert'), words);
            if (block.go) {
                const goTo = el('button', 'ไปที่การ์ดนั้น', 'ghost goto-card');
                const target = block.go;

                goTo.type = 'button';
                goTo.addEventListener('click', () => {
                    closeDetail(false);
                    goToCard({ encounterId: target });
                });
                words.append(' · ', goTo);
            }
            alerts.appendChild(alert);
        }
        if (!done.inRoom) {
            const alert = el('div', undefined, 'sheet-alert');

            alert.dataset.kind = 'info';
            alert.append(icon('info'), el('span', 'ผู้ป่วยออกจากห้องแล้ว: เปิดกลับได้ การ์ดจะขึ้นว่าไม่อยู่ในห้อง'));
            alerts.appendChild(alert);
        }
        alerts.hidden = !alerts.children.length;

        const rows: [ string, string, string ][] = [
            [ 'clipboard', 'คลินิก', done.clinic ? CLINIC_NAMES[done.clinic] ?? done.clinic : '—' ],
            [ 'clock', 'เสร็จเมื่อ', `${clockTime(done.doneAt)} (${Math.max(0, Math.floor((latestAt - Date.parse(done.doneAt)) / 60_000))} นาทีที่แล้ว)` ],
            [ 'users', 'โดย', doneByName(done) ],
            [ 'swap', 'ก่อนเสร็จ', done.stageBeforeName ],
            [ 'stethoscope', 'แพทย์', done.doctor ?? '—' ]
        ];

        facts.textContent = '';
        rows.forEach(([ iconName, label, value ]) => {
            const box = el('div');
            const name = el('dt');

            name.append(icon(iconName), el('span', label));
            box.append(name, el('dd', value));
            facts.appendChild(box);
        });

        const section = createSection('stages', 'swap', 'ขั้นของผู้ป่วย');
        const steps = el('ol', undefined, 'steps');
        const path = done.pathwayStages.includes(done.stageBefore)
            ? done.pathwayStages
            : [ ...done.pathwayStages.slice(0, -1), done.stageBefore, 'done' ];

        path.forEach((id, i) => {
            const step = el('li', undefined, 'step');
            const row = el('div', undefined, 'step-pick');
            const mark = el('span', undefined, 'step-mark');
            const target = id === done.stageBefore;
            const current = id === 'done';
            const left = target && !done.pathwayStages.includes(id);

            step.dataset.stage = id;
            step.dataset.state = current ? 'current' : 'past';
            step.classList.toggle('target', target);
            if (current) {
                step.setAttribute('aria-current', 'step');
            }
            if (left) {
                mark.appendChild(icon('x'));
            } else if (current) {
                mark.appendChild(icon('check'));
            } else {
                mark.textContent = String(i + 1);
            }
            row.append(mark, el('span', `${STAGE_NAMES[id] ?? id}${left ? ' (ไม่อยู่ใน pathway แล้ว)' : ''}`, 'step-name'));
            if (current || target) {
                row.appendChild(el('span', current ? 'อยู่ที่นี่' : 'จะกลับไป', 'sheet-tag'));
            }
            step.appendChild(row);
            steps.appendChild(step);
        });
        section.append(steps, el('p', 'เปิดกลับได้ถึงเที่ยงคืน ไปที่ขั้นก่อนเสร็จเท่านั้น ถ้าจะไปขั้นอื่น ให้เปิดกลับแล้วเปลี่ยนขั้นตามปกติ', 'sheet-hint'));
        body.textContent = '';
        body.appendChild(section);

        foot.textContent = '';
        if (block) {
            return;
        }
        if (reopenAsk) {
            const ask = el('div', undefined, 'reopen-confirm');
            const buttons = el('div');
            const yes = button('ยืนยัน เปิดกลับ', 'primary reopen-yes', 'swap');
            const no = button('ไม่', 'secondary reopen-no');
            const clinic = done.clinic ? ` คลินิก ${CLINIC_NAMES[done.clinic] ?? done.clinic}` : '';

            ask.appendChild(el('p', `เปิด HN ${done.hn} กลับไปขั้น “${where(done.stageBefore)}”${clinic} ลำดับที่ ${place}${done.inRoom ? '' : ' · ผู้ป่วยออกจากห้องแล้ว'}`));
            yes.addEventListener('click', event => {
                if (event.detail < 2) {
                    reopen(done, yes);
                }
            });
            no.addEventListener('click', () => {
                reopenAsk = false;
                drawDetail();
                sheet.querySelector<HTMLElement>('.reopen-go')?.focus();
            });
            buttons.append(yes, no);
            ask.appendChild(buttons);
            foot.appendChild(ask);
            if (!sheet.contains(document.activeElement)) {
                yes.focus();
            }

            return;
        }

        const go = needs(button(`เปิดกลับไป ${where(done.stageBefore)}`, 'stage-go primary reopen-go', 'swap'),
            `done:${done.encounterId}`);

        go.addEventListener('click', () => {
            reopenAsk = true;
            drawDetail();
            sheet.querySelector<HTMLElement>('.reopen-yes')?.focus();
        });
        foot.appendChild(go);
    }

    /**
     * Reopens a done encounter, and picks its card out at its old place once it is back on the board.
     *
     * @param {Object} done - The done encounter.
     * @param {HTMLButtonElement} trigger - The button that asked, held down until the answer.
     * @returns {void}
     */
    function reopen(done: IDoneEntry, trigger: HTMLButtonElement): void {
        trigger.disabled = true;
        act(`/encounters/${encodeURIComponent(done.encounterId)}/reopen`, {}).then(async result => {
            if (failed(result)) {
                const clinic = result.body.clinic ? CLINIC_NAMES[result.body.clinic] ?? result.body.clinic : '';
                const stage = result.body.stage ? STAGE_NAMES[result.body.stage] ?? result.body.stage : '';

                say(result.status === 0 || result.status >= 500
                    ? 'ติดต่อระบบไม่ได้ เปิดกลับไม่สำเร็จ'
                    : `${REOPEN_REFUSALS[result.body.error ?? ''] ?? 'เปิดกลับไม่สำเร็จ'}${clinic || stage ? ` (${[ clinic, stage ].filter(Boolean).join(' ขั้น ')})` : ''}`, 'warn');
                reopenAsk = false;
                await refresh();
                trigger.disabled = false;

                return;
            }
            say(`เปิด HN ${done.hn} กลับไปขั้น “${STAGE_NAMES[result.body.stage ?? ''] ?? done.stageBeforeName}” แล้ว ลำดับที่ ${result.body.queuePosition ?? '—'}`, 'ok');
            closeDetail(false);
            await refresh();
            if (CLINIC_SHOWN && done.clinic !== CLINIC_SHOWN) {
                pickClinic('');
            }

            const card = Array.from(ticketNodes).find(([ key ]) => key.endsWith(`|${done.encounterId}`))?.[1];

            if (card) {
                spotlight(card);
            }
            trigger.disabled = false;
        });
    }

    /**
     * Takes the coordinator from an appointment's chip to the card of its encounter in the done lane, picked out for a
     * moment.
     *
     * @param {string} encounterId - The done encounter.
     * @returns {void}
     */
    function goToDone(encounterId: string): void {
        closeAppointments(false);
        showView('queue');
        say();
        if (latest && (doneLaneFolded || (CLINIC_SHOWN && !doneNodes.has(encounterId)))) {
            doneLaneFolded = false;
            if (CLINIC_SHOWN && latest.done?.find(d => d.encounterId === encounterId)?.clinic !== CLINIC_SHOWN) {
                pickClinic('');
            } else {
                drawBoard(latest);
            }
        }

        const card = doneNodes.get(encounterId);

        if (!card) {
            say('ไม่พบการ์ดในช่องเสร็จสิ้นวันนี้ อาจเปิดกลับไปแล้ว', 'warn');

            return;
        }
        spotlight(card);
        card.querySelector<HTMLElement>('.card-open')?.focus({ preventScroll: true });
    }

    /**
     * Says on a lane the role sees what it may not do there: "view only" where it acts in no center, "some centers" where
     * it acts in some of those it views (ADR 0030).
     *
     * @param {HTMLElement} column - The lane.
     * @param {string} stage - Its stage.
     * @returns {void}
     */
    function drawLaneActing(column: HTMLElement, stage: string): void {
        const note = column.querySelector('.lane-acting') as HTMLElement;
        const viewed = ROLE?.viewing.centers ?? [];
        const acts = ROLE?.acting.stages.includes(stage) ? ROLE.acting.centers.filter(c => viewed.includes(c)) : viewed;
        const text = !ROLE || !seesStage(stage) ? '' : !acts.length ? 'ดูอย่างเดียว' : acts.length < viewed.length ? 'บางศูนย์' : '';

        setText(note, text);
        note.hidden = !text;
        note.title = text === 'ดูอย่างเดียว' ? 'บทบาทนี้ทำอะไรในขั้นนี้ไม่ได้' : text ? 'บทบาทนี้ทำได้เฉพาะบางศูนย์ในขั้นนี้' : '';
    }

    /**
     * Makes what a lane beyond the role's Viewing says: a lock and "outside the role". Only such a lane shows it.
     *
     * @returns {HTMLElement}
     */
    function createOutsideNote(): HTMLElement {
        const note = el('div', undefined, 'outside-note');

        note.append(icon('lock'), el('span', 'นอกบทบาท'));

        return note;
    }

    /**
     * Makes a stage's column: its head, what the head says of its queue, and the body its cards go in.
     *
     * @param {string} id - The stage's id.
     * @param {string} name - Its name.
     * @param {string} iconName - Its icon.
     * @returns {HTMLElement}
     */
    function createColumn(id: string, name: string, iconName: string): HTMLElement {
        const column = el('div', undefined, 'queue');
        const title = el('h3');

        column.id = `queue-${id}`;
        column.dataset.stage = id;
        title.appendChild(el('span', undefined, 'tile')).appendChild(icon(iconName));
        title.append(el('span', name, 'stage-name'), el('span', undefined, 'count'), el('span', undefined, 'lane-acting'));
        column.append(title, createOutsideNote(), createColumnStats(), el('div', undefined, 'col-body'));

        return column;
    }

    /**
     * Draws examination's column split by doctor: a group for each doctor, then the patients with no doctor.
     *
     * @param {HTMLElement} body - The examination column's body.
     * @param {Object} examination - Examination's queue split by doctor.
     * @param {Function} card - Draws an entry's card.
     * @returns {void}
     */
    function drawExamination(body: HTMLElement, examination: IExamination,
            card: (entry: IQueueEntry, position: number, noDoctor?: boolean) => HTMLElement): void {
        const groups: [string, string, IQueueEntry[]][] = Object.keys(examination.doctors).map(
            doctor => [ doctor, `แพทย์ ${doctor}`, examination.doctors[doctor] ?? [] ]);

        groups.push([ '', 'ยังไม่กำหนดแพทย์', examination.unassigned ]);
        arrange(body, groups.filter(group => group[2].length).map(([ doctor, title, entries ]) => {
            const section = kept(groupNodes, doctor, () => {
                const node = el('div', undefined, 'doctor-group');
                const heading = el('h4');

                node.dataset.doctor = doctor;
                heading.append(el('span', title), el('span', undefined, 'count'));
                node.append(heading, el('div', undefined, 'group-body'));

                return node;
            });

            setText(section.querySelector('h4 .count') as Element, String(entries.length));
            arrange(section.querySelector('.group-body') as Element,
                entries.map((entry, position) => card(entry, position, !doctor)));

            return section;
        }));
    }

    /**
     * Makes an encounter's card: the position, HN, wait, badges and the action that sends the patient on. A click
     * anywhere else on it opens the encounter's panel, as does a button the keyboard reaches.
     *
     * @param {Object} entry - The encounter's entry in its queue.
     * @returns {HTMLElement}
     */
    function createTicket(entry: IQueueEntry): HTMLElement {
        const ticket = el('div', undefined, 'ticket');
        const face = el('div', undefined, 'queue-entry');
        const line = el('div', undefined, 'card-line');
        const hn = button(entry.hn || '—', 'hn-link');
        const wait = el('span', undefined, 'wait');
        const go = el('button', undefined, 'card-go primary');
        const open = el('button', undefined, 'card-open');

        open.type = 'button';
        open.setAttribute('aria-haspopup', 'dialog');
        open.setAttribute('aria-label', `รายละเอียดของ ${entry.hn || 'ผู้ป่วย'}`);
        open.addEventListener('click', () => openDetail(entry.encounterId));
        ticket.addEventListener('click', event => {
            // A second click is the rest of a double click, which was meant for what was there before.
            if (event.detail < 2 && !(event.target as Element).closest('button')) {
                openDetail(entry.encounterId);
            }
        });
        face.dataset.encounter = entry.encounterId;
        hn.title = 'ดูห้องของผู้ป่วย';
        hn.addEventListener('click', () => revealRoom(entry.hn || ''));
        wait.append(icon('clock'), el('span'));
        go.type = 'button';
        go.appendChild(icon('arrow'));
        go.addEventListener('click', event => {
            // The second click of a double click would send on whichever card has moved under the pointer.
            if (event.detail < 2) {
                changeStage(entry, go.dataset.to ?? '', go);
            }
        });
        const end = el('span', undefined, 'card-end');

        end.append(wait, joinButton(entry.hn || '', 'card-join', true), needs(go, `enc:${entry.encounterId}`));
        line.append(el('span', undefined, 'position'), hn, end);
        face.append(open, line, el('div', undefined, 'card-badges'));
        ticket.appendChild(face);

        return ticket;
    }

    /**
     * Brings a card up to date.
     *
     * @param {HTMLElement} ticket - The card.
     * @param {Object} entry - The encounter's entry in its queue.
     * @param {number} position - Its place in the queue.
     * @param {number} index - The stage's place in the stages.
     * @param {boolean} noDoctor - Whether it is in examination with no doctor.
     * @returns {void}
     */
    function updateTicket(ticket: HTMLElement, entry: IQueueEntry, position: number, index: number,
            noDoctor: boolean): void {
        const find = <T extends Element = HTMLElement>(selector: string) => ticket.querySelector(selector) as unknown as T;
        const face = find('.queue-entry');
        const wait = find('.wait');
        const nhso = NHSO_STATUSES[entry.encounterId];
        const seconds = entry.waitedSeconds;

        const tier = tierOf(seconds);

        ticket.dataset.tier = tier === 'ok' ? '' : tier;

        const { notInRoom, unrecorded } = roomTroubles(entry);

        // A card in trouble wears the same red bar as one that has waited too long.
        ticket.dataset.trouble = String(unrecorded || noDoctor || nhso === 'unavailable');

        // A patient who is not in their room is to be passed over: their card is greyed, and their room not joined.
        ticket.dataset.notInRoom = String(notInRoom);
        find<HTMLButtonElement>('.card-join').hidden = notInRoom || !entry.hn;
        face.classList.toggle('suggested', Boolean(entry.suggested));

        // Staff of a station are with the patient: they are at that station, whatever their stage's queue says.
        face.classList.toggle('at-station', Boolean(entry.at?.length));
        setText(find('.position'), String(position + 1));
        setText(wait.lastElementChild as Element, waited(seconds));
        wait.title = `รอมาแล้ว ${waitedInWords(seconds)}`;

        // The next stage of the encounter's own pathway, which may skip a column of the board.
        const to = entry.pathwayStages[entry.pathwayStages.indexOf(STAGES[index][0]) + 1] ?? 'done';
        const next = to === 'done' ? undefined : STAGE_NAMES[to] ?? to;
        const go = find<HTMLButtonElement>('.card-go');
        const who = entry.hn || 'ผู้ป่วย';

        go.dataset.to = to;
        go.title = next ? `ส่งต่อไป ${next}` : 'เสร็จสิ้น';
        go.setAttribute('aria-label', next ? `ส่ง ${who} ไป ${next}` : `${who} เสร็จสิ้น`);
        go.querySelector('use')?.setAttribute('href', next ? '#i-arrow' : '#i-check');
        // Lateness matters only while the patient has not got past the doctor, which one sent back after has.
        const beforeDoctorDone = index <= STAGES.findIndex(stage => stage[0] === 'examination')
            && !entry.history.slice(0, -1).some(entered => entered.stage === 'examination');

        drawBadges(find('.card-badges'), entry, beforeDoctorDone, nhso);
    }

    /**
     * Draws a card's badges, each with an icon and words: what else there is to know about the patient.
     *
     * @param {HTMLElement} row - Where they go.
     * @param {Object} entry - The encounter's entry in its queue.
     * @param {boolean} beforeDoctorDone - Whether it has not got past examination.
     * @param {string|undefined} nhso - Its NHSO authentication, if it has one.
     * @returns {void}
     */
    function drawBadges(row: HTMLElement, entry: IQueueEntry, beforeDoctorDone: boolean, nhso?: NhsoStatus): void {
        const badges: { hint?: string; icon: string; kind: string; text: string; }[] = [];

        // With one clinic picked, every card is that clinic's: the tag would say nothing.
        if (entry.clinic && !CLINIC_SHOWN) {
            badges.push({ hint: 'คลินิก', icon: 'clipboard', kind: 'clinic', text: CLINIC_NAMES[entry.clinic] ?? entry.clinic });
        }

        const { notInRoom, unrecorded } = roomTroubles(entry);

        if (unrecorded) {
            badges.push({ hint: UNRECORDED_HINT, icon: 'recoff', kind: 'unrecorded', text: UNRECORDED });
        }
        if (notInRoom) {
            badges.push({ icon: 'useroff', kind: 'not-in-room', text: NOT_IN_ROOM });
        }
        if (entry.suggested) {
            badges.push({ icon: 'arrow', kind: 'next', text: 'ถัดไป' });
        }
        if (entry.at?.length) {
            badges.push({ icon: 'users', kind: 'at', text: `อยู่ที่ ${entry.at.join(', ')}` });
        }

        // An authenticated patient is the ordinary case, and says nothing.
        if (nhso && nhso !== 'authenticated') {
            const [ text, hint ] = NHSO_LABELS[nhso];

            badges.push({ hint, icon: 'key', kind: `nhso nhso-${nhso}`, text });
        }
        if (PLAYING_VIDEOS.has(entry.encounterId)) {
            badges.push({ icon: 'play', kind: 'video', text: 'กำลังเล่นวิดีโอ' });
        }

        const late = entry.appointmentTime ? minutesPast(entry.appointmentTime) : 0;

        if (beforeDoctorDone && late >= APPOINTMENT_LATE_MINUTES) {
            badges.push({ icon: 'calendar', kind: 'late', text: `เลยนัด ${entry.appointmentTime} มา ${late} นาที` });
        }

        // A questionnaire closed without an answer can no longer be answered: it counts as neither.
        const asked = (questionnaires.sent[entry.encounterId] ?? []).filter(q => q.answers || !q.closedAt);
        const pending = asked.filter(q => !q.answers).length;

        if (pending) {
            badges.push({ icon: 'clipboard', kind: 'qwait', text: `รอคำตอบแบบสอบถาม ${pending}` });
        } else if (asked.length) {
            badges.push({ icon: 'clipboard', kind: 'qdone', text: 'ตอบแบบสอบถามแล้ว' });
        }

        const inSystem = secondsInSystem(entry);

        if (inSystem >= LONG_TOTAL_SECONDS) {
            badges.push({ icon: 'hourglass', kind: 'total', text: `อยู่ในระบบ ${duration(inSystem)}` });
        }
        if (!changed(row, badges)) {
            return;
        }
        row.textContent = '';
        badges.forEach(b => {
            const badge = el('span', undefined, `badge ${b.kind}`);

            badge.title = b.hint ?? '';
            badge.append(icon(b.icon), el('span', b.text));
            row.appendChild(badge);
        });
    }

    /**
     * Opens an encounter's panel over the board. What is behind it takes neither clicks nor the keyboard.
     *
     * @param {string} encounterId - The encounter.
     * @returns {void}
     */
    function openDetail(encounterId: string): void {
        selected = encounterId;
        selectedDone = false;
        $('detail').hidden = false;
        setBehindDetail(true);
        drawDetail();
        $('detail').querySelector<HTMLElement>('.sheet-close')?.focus();
    }

    /**
     * Closes the encounter's panel, if one is open.
     *
     * @param {boolean} [refocus] - Whether the focus goes back to the encounter's card.
     * @returns {void}
     */
    function closeDetail(refocus = true): void {
        if (selected === undefined) {
            return;
        }

        const encounterId = selected;

        selected = undefined;
        selectedDone = false;
        reopenAsk = false;
        $('detail').hidden = true;
        $('detail').querySelector('.sheet')?.remove();
        setBehindDetail(false);

        let card: HTMLElement | undefined;

        doneNodes.forEach(card => {
            card.dataset.selected = 'false';
        });
        ticketNodes.forEach((ticket, key) => {
            ticket.dataset.selected = 'false';
            if (key.endsWith(`|${encounterId}`)) {
                card = ticket;
            }
        });

        // A patient opened from the attention list may have no card: the clinic filter keeps it off the board.
        if (refocus) {
            (card ? card.querySelector<HTMLElement>('.card-open') : $('att-toggle'))?.focus();
        }
    }

    /**
     * Takes the page behind the panel out of reach, or gives it back.
     *
     * @param {boolean} inert - Whether it is out of reach.
     * @returns {void}
     */
    function setBehindDetail(inert: boolean): void {
        (document.querySelector('.topbar') as HTMLElement).inert = inert;
        $('view-queue').inert = inert;
    }

    /**
     * Draws the open panel from the queues last read. Only the sections of its body are made anew, when its encounter
     * changes stage; it closes when the encounter is in no queue any more.
     *
     * @returns {void}
     */
    function drawDetail(): void {
        if (selected === undefined) {
            return;
        }

        const isIt = (e: IQueueEntry) => e.encounterId === selected;
        const queues = latest?.queues ?? {};
        const index = STAGES.findIndex(stage => queues[stage[0]]?.some(isIt));
        const stage = STAGES[index]?.[0];
        const entry = stage === undefined ? undefined : queues[stage]?.find(isIt);

        const done = entry || !selectedDone ? undefined : latest?.done?.find(d => d.encounterId === selected);

        if (done) {
            drawDoneDetail(done);

            return;
        }
        if (!entry) {
            closeDetail();

            return;
        }

        const key = `${stage}|${selected}`;
        const holder = $('detail');

        // The encounter was reopened while its done panel was open: the panel is of an open encounter now.
        if (holder.querySelector<HTMLElement>('.sheet')?.dataset.kind === 'done') {
            holder.querySelector('.sheet')?.remove();
        }
        const sheet = holder.querySelector<HTMLElement>('.sheet') ?? holder.appendChild(createSheet(entry));

        if (sheet.dataset.key !== key) {
            // The pinned action stays where it was: a key pressed again must not send the patient on once more.
            const focused = sheet.dataset.key
                && (sheet.contains(document.activeElement) || document.activeElement === document.body);

            sheet.dataset.key = key;
            drawStageSections(sheet, entry, index);
            if (focused) {
                sheet.querySelector<HTMLElement>('.sheet-close')?.focus();
            }
        }
        updateSheet(sheet, entry, index);
        ticketNodes.forEach((ticket, ticketKey) => {
            ticket.dataset.selected = String(ticketKey === key);
        });
    }

    /**
     * Makes an encounter's panel: the HN, the wait and the facts on top; a place for the sections of what can be done;
     * and the action that sends the patient on, pinned at the bottom.
     *
     * @param {Object} entry - The encounter's entry in its queue.
     * @returns {HTMLElement}
     */
    function createSheet(entry: IQueueEntry): HTMLElement {
        const sheet = el('aside', undefined, 'sheet');
        const head = el('div', undefined, 'sheet-head');
        const top = el('div', undefined, 'sheet-top');
        const title = el('div', undefined, 'sheet-title');
        const hn = button(entry.hn || '—', 'hn-link sheet-hn');
        const close = el('button', undefined, 'sheet-close ghost');
        const body = el('div', undefined, 'sheet-body');
        const foot = el('div', undefined, 'sheet-foot');
        const go = button('', 'stage-go primary', 'arrow');
        const done = button('เสร็จสิ้น', 'stage-done secondary', 'check');

        sheet.setAttribute('role', 'dialog');
        sheet.setAttribute('aria-modal', 'true');
        sheet.setAttribute('aria-label', `รายละเอียดผู้ป่วย HN ${entry.hn || ''}`);
        hn.title = 'ดูห้องของผู้ป่วย';
        hn.addEventListener('click', () => revealRoom(entry.hn || ''));
        close.type = 'button';
        close.setAttribute('aria-label', 'ปิด');
        close.appendChild(icon('x'));
        close.addEventListener('click', () => closeDetail());
        title.append(el('span', 'ผู้ป่วย HN', 'sheet-eyebrow'), hn);
        top.append(title, joinButton(entry.hn || '', 'sheet-join secondary'), close);
        head.append(top, el('div', undefined, 'sheet-alerts'), createMeter(), el('dl', undefined, 'facts'));
        needs(go, `enc:${entry.encounterId}`);
        needs(done, `enc:${entry.encounterId}`);

        // The second click of a double click would send the patient on twice.
        go.addEventListener('click', event => {
            if (event.detail < 2) {
                changeStage(entry, sheet.dataset.target ?? '', go);
            }
        });
        done.addEventListener('click', event => {
            if (event.detail < 2) {
                changeStage(entry, 'done', done);
            }
        });
        foot.append(go, done);
        sheet.append(head, body, foot);

        return sheet;
    }

    /**
     * Makes the panel's sections for the stage its encounter is in.
     *
     * @param {HTMLElement} sheet - The panel.
     * @param {Object} entry - The encounter's entry in its queue.
     * @param {number} index - The stage's place in the stages.
     * @returns {void}
     */
    function drawStageSections(sheet: HTMLElement, entry: IQueueEntry, index: number): void {
        const body = sheet.querySelector('.sheet-body') as HTMLElement;
        const [ stage ] = STAGES[index];

        body.textContent = '';
        body.appendChild(createStepper(sheet, entry, stage));
        if (stage === 'examination') {
            body.appendChild(createDoctorSection(entry));
        }
        body.append(createVideoSection(entry), createQuestionnaireSection());
    }

    /**
     * Brings the panel up to date, leaving alone what has not changed.
     *
     * @param {HTMLElement} sheet - The panel.
     * @param {Object} entry - The encounter's entry in its queue.
     * @param {number} index - The stage's place in the stages.
     * @returns {void}
     */
    function updateSheet(sheet: HTMLElement, entry: IQueueEntry, index: number): void {
        const { doctor } = entry;

        drawRoomAlerts(sheet.querySelector('.sheet-alerts') as HTMLElement, entry);
        (sheet.querySelector('.sheet-join') as HTMLButtonElement).hidden = roomTroubles(entry).notInRoom || !entry.hn;
        updateMeter(sheet.querySelector('.meter') as HTMLElement, entry.waitedSeconds);
        drawFacts(sheet.querySelector('.facts') as HTMLElement, entry, index, doctor);
        updateStepper(sheet);
        updateDoctorSection(sheet, entry, doctor);
        updateVideoSection(sheet, entry);
        updateQuestionnaireSection(sheet, entry);
    }

    /**
     * Puts what is wrong with the patient's room at the top of the panel.
     *
     * @param {HTMLElement} box - Where the alerts go.
     * @param {Object} entry - The encounter's entry in its queue.
     * @returns {void}
     */
    function drawRoomAlerts(box: HTMLElement, entry: IQueueEntry): void {
        const { notInRoom, unrecorded } = roomTroubles(entry);
        const alerts: { icon: string; kind: string; text: string; }[] = [];
        const lack = lackOf(`enc:${entry.encounterId}`);

        // Without Acting on its center and stage the panel is to be read only, and every control in it is locked.
        if (lack) {
            alerts.push({ icon: 'lock', kind: 'locked', text: `${lackText(lack)}: ดูได้อย่างเดียว ปุ่มทั้งหมดในหน้านี้ถูกล็อก` });
        }
        if (unrecorded) {
            alerts.push({ icon: 'recoff', kind: 'unrecorded', text: `ห้องนี้${UNRECORDED}: ${UNRECORDED_HINT}` });
        }
        if (notInRoom) {
            alerts.push({ icon: 'useroff',
                kind: 'not-in-room',
                text: `${NOT_IN_ROOM}ตอนนี้: ส่งเจ้าหน้าที่ไปจะไม่พบใคร` });
        }
        box.hidden = !alerts.length;

        // Left alone while it says the same, so that a screen reader does not say it again at every refresh.
        if (!changed(box, alerts)) {
            return;
        }
        box.textContent = '';
        alerts.forEach(a => {
            const alert = el('div', undefined, 'sheet-alert');

            alert.dataset.kind = a.kind;
            alert.setAttribute('role', 'alert');
            alert.append(icon(a.icon), el('span', a.text));
            box.appendChild(alert);
        });
    }

    /**
     * Makes a section of the panel, with its heading.
     *
     * @param {string} className - The class.
     * @param {string} iconName - The heading's icon.
     * @param {string} title - The heading.
     * @returns {HTMLElement}
     */
    function createSection(className: string, iconName: string, title: string): HTMLElement {
        const section = el('section', undefined, `sheet-section ${className}`);
        const heading = el('h3');

        heading.append(icon(iconName), el('span', title));
        section.appendChild(heading);

        return section;
    }

    /**
     * Makes the meter of the patient's wait against the limit, with a tick where a wait starts to be long.
     *
     * @returns {HTMLElement}
     */
    function createMeter(): HTMLElement {
        const meter = el('div', undefined, 'meter');
        const top = el('div', undefined, 'meter-top');
        const label = el('span', undefined, 'meter-label');
        const value = el('span', undefined, 'meter-value');
        const track = el('div', undefined, 'meter-track');
        const tick = el('span', undefined, 'meter-tick');
        const scale = el('div', undefined, 'meter-scale');
        const warnAt = el('span', String(WAIT_WARN_SECONDS / 60), 'meter-warn-at');
        const caption = el('div', undefined, 'meter-caption');
        const atWarn = `${WAIT_WARN_SECONDS * 100 / WAIT_LONG_SECONDS}%`;

        label.append(icon('clock'), el('span', 'รอมาแล้ว'));
        value.append(el('b'), el('span', ` / ${waited(WAIT_LONG_SECONDS)} นาที`));
        top.append(label, value);
        tick.style.left = atWarn;
        track.append(el('span', undefined, 'meter-fill'), tick);
        warnAt.style.left = atWarn;
        scale.append(el('span', '0'), warnAt, el('span', String(WAIT_LONG_SECONDS / 60)));
        caption.append(icon('check'), el('span'));
        meter.append(top, track, scale, caption);

        return meter;
    }

    /**
     * Fills the meter: its colour is the wait's tier, which the caption says with an icon and words.
     *
     * @param {HTMLElement} meter - The meter.
     * @param {number} seconds - How long the patient has waited.
     * @returns {void}
     */
    function updateMeter(meter: HTMLElement, seconds: number): void {
        const tier = tierOf(seconds);
        const text = {
            long: `เกินเกณฑ์ ${WAIT_LONG_SECONDS / 60} นาทีมาแล้ว ${Math.floor((seconds - WAIT_LONG_SECONDS) / 60)} นาที`,
            ok: `ยังไม่ถึง ${WAIT_WARN_SECONDS / 60} นาที`,
            warn: `เกิน ${WAIT_WARN_SECONDS / 60} นาที อีก ${Math.ceil((WAIT_LONG_SECONDS - seconds) / 60)} นาทีถึงเกณฑ์`
        }[tier];
        const iconName = TIERS.find(t => t[0] === tier)?.[2] ?? 'clock';

        meter.dataset.tier = tier;
        setText(meter.querySelector('.meter-value b') as Element, waited(seconds));
        (meter.querySelector('.meter-fill') as HTMLElement).style.width
            = `${Math.min(100, seconds * 100 / WAIT_LONG_SECONDS)}%`;
        meter.querySelector('.meter-caption use')?.setAttribute('href', `#i-${iconName}`);
        setText(meter.querySelector('.meter-caption span') as Element, text);
    }

    /**
     * Draws the facts a coordinator checks first, in two columns.
     *
     * @param {HTMLElement} list - Their place.
     * @param {Object} entry - The encounter's entry in its queue.
     * @param {number} index - The stage's place in the stages.
     * @param {string|undefined} doctor - The encounter's doctor, if it has one.
     * @returns {void}
     */
    function drawFacts(list: HTMLElement, entry: IQueueEntry, index: number, doctor?: string): void {
        const [ stage, stageName, stageIcon ] = STAGES[index];
        const nhso = NHSO_STATUSES[entry.encounterId];
        const facts: { icon: string; key: string; label: string; tone?: string; value: string; }[] = [
            { icon: stageIcon, key: 'stage', label: 'ขั้นปัจจุบัน', value: stageName },
            { icon: 'stethoscope',
                key: 'doctor',
                label: 'แพทย์',
                value: doctor ?? (stage === 'examination' ? 'ยังไม่กำหนด' : '—') },

            // No status means there is nothing to say of it, as when there is no NHSO API to ask.
            ...nhso
                ? [ { icon: 'key', key: 'nhso', label: 'สปสช.', tone: nhso,
                    value: NHSO_LABELS[nhso][0].replace('สปสช. ', '') } ]
                : [],
            { icon: 'users',
                key: 'at',
                label: 'เจ้าหน้าที่อยู่ด้วย',
                value: entry.at?.map(id => STATION_NAMES[id] ?? id).join(', ') || 'ไม่มี' }
        ];

        if (entry.center && CENTER_NAMES[entry.center]) {
            facts.push({ icon: 'door', key: 'center', label: 'ศูนย์', value: CENTER_NAMES[entry.center] });
        }
        if (entry.pathway && PATHWAY_NAMES[entry.pathway] && PATHWAY_NAMES[entry.pathway] !== 'default') {
            facts.push({ icon: 'swap', key: 'pathway', label: 'เส้นทาง', value: PATHWAY_NAMES[entry.pathway] });
        }

        if (entry.clinic) {
            facts.push({ icon: 'clipboard', key: 'clinic', label: 'คลินิก', value: CLINIC_NAMES[entry.clinic] ?? entry.clinic });
        }
        facts.push({ icon: 'hourglass',
            key: 'total',
            label: 'อยู่ในระบบมาแล้ว',
            value: duration(secondsInSystem(entry)) });
        if (entry.appointmentTime) {
            const late = minutesPast(entry.appointmentTime);

            facts.push({ icon: 'calendar',
                key: 'appointment',
                label: 'นัด',
                tone: late >= APPOINTMENT_LATE_MINUTES ? 'late' : undefined,
                value: `${entry.appointmentTime} · ${late > 0 ? `เลยมา ${late}` : `อีก ${-late}`} นาที` });
        }

        if (!changed(list, facts)) {
            return;
        }
        list.textContent = '';
        facts.forEach(fact => {
            const box = el('div');
            const name = el('dt');

            box.dataset.fact = fact.key;
            box.dataset.tone = fact.tone ?? '';
            name.append(icon(fact.icon), el('span', fact.label));
            box.append(name, el('dd', fact.value));
            list.appendChild(box);
        });
    }

    /**
     * Makes the encounter's pathway as a vertical stepper: past stages ticked, the current one filled, and any other can
     * be picked as the stage to send the patient to; the next one is picked to begin with.
     *
     * @param {HTMLElement} sheet - The panel, which holds the picked stage.
     * @param {Object} entry - The encounter's entry in its queue.
     * @param {string} stage - The stage the encounter is in.
     * @returns {HTMLElement}
     */
    function createStepper(sheet: HTMLElement, entry: IQueueEntry, stage: string): HTMLElement {
        const section = createSection('stages', 'swap', 'เปลี่ยนขั้น');
        const steps = el('ol', undefined, 'steps');

        section.appendChild(el('p', 'กดเลือกขั้นที่จะส่งไป แล้วกดปุ่มด้านล่าง', 'sheet-hint'));
        const path = entry.pathwayStages.filter(id => id !== 'done');
        const index = path.indexOf(stage);

        sheet.dataset.target = path[index + 1] ?? 'done';
        path.forEach((id, i) => {
            const step = el('li', undefined, 'step');
            const current = i === index;
            const row = el(current ? 'div' : 'button', undefined, 'step-pick');
            const mark = el('span', undefined, 'step-mark');
            const tag = el('span', undefined, 'sheet-tag');

            step.dataset.stage = id;
            step.dataset.state = i < index ? 'past' : current ? 'current' : 'future';
            if (i < index) {
                mark.appendChild(icon('check'));
            } else {
                mark.textContent = String(i + 1);
            }
            tag.textContent = current ? 'อยู่ที่นี่' : seesStage(id) ? 'จะส่งไป' : 'บทบาทนี้ไม่เห็นขั้นนี้';
            if (!current && !seesStage(id)) {
                step.classList.add('outside');
                row.title = `${STAGE_NAMES[id] ?? id}: อยู่นอกบทบาทนี้`;
            }
            row.append(mark, el('span', STAGE_NAMES[id] ?? id, 'step-name'), tag);

            // A stage ahead, even one the patient was sent back from, shows no time: only what is behind them does.
            const spent = i < index ? secondsSpent(entry, id) : undefined;

            if (spent !== undefined) {
                tag.before(createStepTime(spent));
            }
            if (current) {
                step.setAttribute('aria-current', 'step');
            } else {
                row.setAttribute('type', 'button');
                needs(row, `enc:${entry.encounterId}`);
                row.addEventListener('click', () => {
                    sheet.dataset.target = id;
                    updateStepper(sheet);
                });
            }
            step.appendChild(row);
            steps.appendChild(step);
        });
        section.appendChild(steps);

        return section;
    }

    /**
     * Makes the mark of how long a past stage took: a bar in the colour of its wait tier, and the minutes.
     *
     * @param {number} seconds - How long.
     * @returns {HTMLElement}
     */
    function createStepTime(seconds: number): HTMLElement {
        const tier = tierOf(seconds);
        const box = el('span', undefined, 'step-time');
        const bar = el('span', undefined, 'step-time-bar');

        // The longer the stage, the longer the bar, up to the limit.
        bar.style.width = `${Math.min(1, seconds / WAIT_LONG_SECONDS) * 4.5}rem`;
        box.dataset.tier = tier;
        box.title = `อยู่ในขั้นนี้ ${duration(seconds)} (${TIERS.find(t => t[0] === tier)?.[1]})`;
        box.append(bar, el('span', `${Math.floor(seconds / 60)} นาที`));

        return box;
    }

    /**
     * Marks the picked stage, and names it on the pinned action.
     *
     * @param {HTMLElement} sheet - The panel.
     * @returns {void}
     */
    function updateStepper(sheet: HTMLElement): void {
        const target = sheet.dataset.target ?? 'done';
        const toDone = target === 'done';
        const go = sheet.querySelector('.stage-go') as HTMLElement;

        sheet.querySelectorAll<HTMLElement>('.step').forEach(step => {
            const picked = step.dataset.stage === target;

            step.classList.toggle('target', picked);
            if (step.dataset.state !== 'current') {
                step.querySelector('button')?.setAttribute('aria-pressed', String(picked));
                (step.querySelector('.sheet-tag') as HTMLElement).hidden = !picked;
            }
        });
        setText(go.lastElementChild as Element, toDone ? 'เสร็จสิ้น' : `ส่งไป ${STAGE_NAMES[target] ?? target}`);
        go.querySelector('use')?.setAttribute('href', toDone ? '#i-check' : '#i-arrow');
        (sheet.querySelector('.stage-done') as HTMLElement).hidden = toDone;
    }

    /**
     * Makes the section that changes an encounter's doctor: a chip for each doctor who has patients, and a field for
     * another doctor's code.
     *
     * @param {Object} entry - The encounter's entry in the examination queue.
     * @returns {HTMLElement}
     */
    function createDoctorSection(entry: IQueueEntry): HTMLElement {
        const section = createSection('doctors', 'stethoscope', 'แพทย์');
        const other = el('div', undefined, 'doctor-other');
        const input = el('input', undefined, 'doctor-to');
        const set = button('กำหนด', 'doctor-set secondary');

        input.autocomplete = 'off';
        input.setAttribute('aria-label', `รหัสแพทย์ของ ${entry.hn || 'ผู้ป่วย'}`);
        input.placeholder = 'รหัสแพทย์อื่น';
        input.addEventListener('keydown', event => {
            if (event.key === 'Enter' && !set.disabled) {
                set.click();
            }
        });
        set.addEventListener('click', () => {
            const doctor = input.value.trim();

            input.value = '';
            setDoctor(entry, doctor || null, set);
        });
        needs(set, `enc:${entry.encounterId}`);
        needs(input, `enc:${entry.encounterId}`);
        other.append(input, set);
        section.append(el('div', undefined, 'doctor-chips'), other);

        return section;
    }

    /**
     * Draws the doctor chips, the encounter's own pressed.
     *
     * @param {HTMLElement} sheet - The panel.
     * @param {Object} entry - The encounter's entry in its queue.
     * @param {string|undefined} doctor - The encounter's doctor.
     * @returns {void}
     */
    function updateDoctorSection(sheet: HTMLElement, entry: IQueueEntry, doctor?: string): void {
        const chips = sheet.querySelector<HTMLElement>('.doctor-chips');
        const known = Object.keys(latest?.examination.doctors ?? {});

        if (!chips) {
            return;
        }

        const made = new Map(Array.from(chips.querySelectorAll<HTMLButtonElement>('.doctor-chip'))
            .map(chip => [ chip.dataset.doctor, chip ]));

        arrange(chips, [ ...known, '' ].map(id => {
            const chip = made.get(id) ?? createDoctorChip(entry, id);

            chip.setAttribute('aria-pressed', String(id === (doctor ?? '')));

            return chip;
        }));
    }

    /**
     * Makes the chip that gives an encounter a doctor, or takes the doctor away.
     *
     * @param {Object} entry - The encounter's entry in its queue.
     * @param {string} id - The doctor's identity id, or none.
     * @returns {HTMLButtonElement}
     */
    function createDoctorChip(entry: IQueueEntry, id: string): HTMLButtonElement {
        const chip = el('button', id || 'ยังไม่กำหนด', 'doctor-chip');

        chip.type = 'button';
        chip.dataset.doctor = id;
        needs(chip, `enc:${entry.encounterId}`);
        chip.addEventListener('click', () => {
            if (chip.getAttribute('aria-pressed') !== 'true') {
                setDoctor(entry, id || null, chip);
            }
        });

        return chip;
    }

    /**
     * Makes the section of waiting videos: the stage's own, which plays and stops, and then the catalogue.
     *
     * @param {Object} entry - The encounter's entry in its queue.
     * @returns {HTMLElement}
     */
    function createVideoSection(entry: IQueueEntry): HTMLElement {
        const section = createSection('videos', 'play', 'วิดีโอระหว่างรอ');
        const now = el('div', undefined, 'sheet-item video-stage');
        const toggle = button('', 'video-toggle secondary', 'play');

        needs(toggle, `enc:${entry.encounterId}`);
        toggle.addEventListener('click', () => toggleVideo(entry, PLAYING_VIDEOS.has(entry.encounterId), toggle));
        now.append(el('span', undefined, 'sheet-item-name video-now'), toggle);

        const list = el('div', undefined, 'sheet-list');

        list.append(now, el('div', undefined, 'video-list'));
        section.appendChild(list);

        return section;
    }

    /**
     * Brings the waiting videos up to date. While one plays, only it can be stopped: another cannot be played over it.
     *
     * @param {HTMLElement} sheet - The panel.
     * @param {Object} entry - The encounter's entry in its queue.
     * @returns {void}
     */
    function updateVideoSection(sheet: HTMLElement, entry: IQueueEntry): void {
        const list = sheet.querySelector('.video-list') as HTMLElement;
        const toggle = sheet.querySelector('.video-toggle') as HTMLElement;
        const playing = PLAYING_VIDEOS.get(entry.encounterId);
        const title = VIDEO_CATALOGUE.find(v => v.id === playing)?.title ?? playing;
        const stage = sheet.dataset.key?.split('|')[0] ?? '';

        if (changed(list, VIDEO_CATALOGUE)) {
            list.textContent = '';
            VIDEO_CATALOGUE.forEach(video => {
                const row = el('div', undefined, 'sheet-item');
                const tag = el('span', undefined, 'sheet-tag');
                const choose = button('ตั้งประจำขั้น', 'video-choose ghost');
                const play = button('เล่น', 'video-play secondary', 'play');

                row.dataset.video = video.id;
                tag.append(icon('play'), el('span', 'กำลังเล่น'));
                choose.dataset.video = video.id;
                choose.title = 'ตั้งเป็นวิดีโอของขั้นนี้สำหรับผู้ป่วยรายนี้';
                choose.setAttribute('aria-label', `ตั้ง ${video.title} เป็นวิดีโอของขั้นนี้`);
                needs(choose, `enc:${entry.encounterId}`);
                needs(play, `enc:${entry.encounterId}`);
                choose.addEventListener('click', () => chooseVideo(entry, stage, video.id, choose));
                play.dataset.video = video.id;
                play.setAttribute('aria-label', `เล่น ${video.title}`);
                play.addEventListener('click', () => toggleVideo(entry, false, play, video.id));
                row.append(el('span', video.title, 'sheet-item-name'), tag, choose, play);
                list.appendChild(row);
            });
        }
        list.querySelectorAll<HTMLElement>('.sheet-item').forEach(row => {
            row.classList.toggle('playing', row.dataset.video === playing);
            (row.querySelector('.sheet-tag') as HTMLElement).hidden = row.dataset.video !== playing;
            (row.querySelector('.video-play') as HTMLElement).hidden = playing !== undefined;
        });
        (toggle.parentElement as HTMLElement).classList.toggle('playing', playing !== undefined);
        setText(sheet.querySelector('.video-now') as Element,
            playing === undefined ? 'วิดีโอประจำขั้นนี้' : `กำลังเล่น: ${title}`);
        setText(toggle.lastElementChild as Element, playing === undefined ? 'เล่น' : 'หยุด');
        toggle.querySelector('use')?.setAttribute('href', playing === undefined ? '#i-play' : '#i-x');
    }

    /**
     * Makes the section of health questionnaires.
     *
     * @returns {HTMLElement}
     */
    function createQuestionnaireSection(): HTMLElement {
        const section = createSection('questionnaires', 'clipboard', 'แบบสอบถามสุขภาพ');

        section.appendChild(el('div', undefined, 'sheet-list'));

        return section;
    }

    /**
     * Draws the health questionnaires: each that can be sent or was sent, with what became of each sending, and the
     * answers.
     *
     * @param {HTMLElement} sheet - The panel.
     * @param {Object} entry - The encounter's entry in its queue.
     * @returns {void}
     */
    function updateQuestionnaireSection(sheet: HTMLElement, entry: IQueueEntry): void {
        const section = sheet.querySelector('.sheet-section.questionnaires') as HTMLElement;
        const list = section.querySelector('.sheet-list') as HTMLElement;
        const { catalogue } = questionnaires;
        const sent = questionnaires.sent[entry.encounterId] ?? [];

        section.hidden = !catalogue.length && !sent.length;
        if (!changed(list, [ catalogue, sent ])) {
            return;
        }
        list.textContent = '';

        // One that has left the catalogue since it was sent is still listed, to be read.
        const titles = new Map([ ...sent.map(q => [ q.questionnaire, q.title ] as const),
            ...catalogue.map(q => [ q.id, q.title ] as const) ]);

        titles.forEach((title, id) => {
            const row = el('div', undefined, 'sheet-item questionnaire');
            const sendings = sent.filter(q => q.questionnaire === id);

            row.dataset.questionnaire = id;
            row.appendChild(el('span', title, 'sheet-item-name'));
            if (catalogue.some(q => q.id === id)) {
                const send = button(sendings.length ? 'ส่งอีกครั้ง' : 'ส่ง', 'questionnaire-send secondary', 'arrow');

                needs(send, `enc:${entry.encounterId}`);
                send.setAttribute('aria-label', `ส่งแบบสอบถาม ${title}`);
                send.addEventListener('click', () => sendQuestionnaire(entry, id, send));
                row.appendChild(send);
            }
            sendings.forEach(q => {
                const [ tone, iconName, state ] = q.answers ? [ 'ok', 'check', 'ตอบแล้ว' ]
                    : q.closedAt ? [ '', 'ban', 'ปิดแล้ว (เจ้าหน้าที่เข้าห้อง)' ] : [ 'warn', 'clock', 'รอคำตอบ' ];
                const sending = el('div', undefined, 'sending');
                const tag = el('span', undefined, `sheet-tag ${tone}`);

                tag.append(icon(iconName), el('span', state));
                sending.appendChild(tag);
                q.answers?.forEach((answer, i) => {
                    sending.appendChild(el('div', `${q.questions[i].text} — ${q.questions[i].choices[answer]}`, 'answer'));
                });
                row.appendChild(sending);
            });
            list.appendChild(row);
        });
    }

    /**
     * Sends a health questionnaire to a patient.
     *
     * @param {Object} entry - The encounter's entry in its queue.
     * @param {string} questionnaire - The questionnaire's id.
     * @param {HTMLButtonElement} trigger - The button that asked, held down until the answer.
     * @returns {void}
     */
    function sendQuestionnaire(entry: IQueueEntry, questionnaire: string, trigger: HTMLButtonElement): void {
        const path = `/encounters/${encodeURIComponent(entry.encounterId)}/questionnaires`;

        hold(trigger, act(path, { questionnaire }), result => {
            if (result.status === 409) {
                say('encounter นี้เสร็จสิ้นแล้ว', 'warn');
            } else if (failed(result)) {
                say('ส่งแบบสอบถามไม่สำเร็จ', 'error');
            } else {
                say(`ส่งแบบสอบถามให้ ${entry.hn || 'ผู้ป่วย'} แล้ว`, 'ok');
            }
        });
    }

    /**
     * Shows one of the page's two views: the queue, or the rooms and their moves.
     *
     * @param {string} view - Which: queue or rooms.
     * @returns {void}
     */
    function showView(view: string): void {
        document.querySelectorAll<HTMLElement>('#views button').forEach(b => {
            b.setAttribute('aria-pressed', String(b.dataset.view === view));
        });
        $('view-queue').hidden = view !== 'queue';
        $('view-rooms').hidden = view !== 'rooms';
    }

    /**
     * Brings a patient's room into view and picks it out for a moment.
     *
     * @param {string} hn - The patient's HN, which names the room.
     * @returns {void}
     */
    function revealRoom(hn: string): void {
        const name = hn.toLowerCase();
        const card = Array.from(document.querySelectorAll<HTMLElement>('.room'))
            .find(c => c.dataset.room?.toLowerCase() === name);

        if (!card) {
            say(`ห้อง ${hn} ยังไม่เปิด`, 'warn');

            return;
        }
        closeDetail(false);
        if (card.hidden) {
            setFilter('', '');
        }
        showView('rooms');
        spotlight(card, card.dataset.room);
    }

    /**
     * Brings a card into view and picks it out, alone, for a moment.
     *
     * @param {HTMLElement} card - The card.
     * @param {string} [room] - The room, for a room's card, which stays picked out when drawn anew.
     * @returns {void}
     */
    function spotlight(card: HTMLElement, room = ''): void {
        const unspot = () => {
            spotlitRoom = '';
            document.querySelectorAll('.spotlight').forEach(node => node.classList.remove('spotlight'));
        };

        clearTimeout(spotlightTimer);
        unspot();
        spotlitRoom = room;
        card.classList.add('spotlight');
        spotlightTimer = setTimeout(unspot, SPOTLIGHT_MS);
        card.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
            block: 'center',
            inline: 'nearest' });
    }

    /**
     * Describes a room's kind.
     *
     * @param {Object} room - The room.
     * @returns {string}
     */
    function kindName(room: IRoom): string {
        if (room.kind === 'lounge') {
            const stage = stageNames(room.stages ?? []);

            return stage ? `ห้องพักเจ้าหน้าที่: ${stage}` : 'ห้องพักเจ้าหน้าที่';
        }

        return 'ห้องผู้ป่วย';
    }

    /**
     * Asks to move someone.
     *
     * @param {string} room - Where they are.
     * @param {string} endpointId - Which of the room's occupants.
     * @param {string} destination - The room to send them to.
     * @param {HTMLButtonElement} trigger - The button that asked, held down until the answer.
     * @returns {void}
     */
    function move(room: string, endpointId: string, destination: string, trigger: HTMLButtonElement): void {
        if (!destination) {
            return;
        }

        // Both ends need Acting: the room they are in, and the one they go to.
        const lack = lackOf(`move:${room}|${destination}`);

        if (lack) {
            say(lackText(lack), 'warn');

            return;
        }
        trigger.disabled = true;
        act('/moves', { from: { endpointId,
            room },
        to: { room: destination } }).then(result => {
            if (failed(result)) {
                say(result.status === 503 || result.status === 0 ? 'ติดต่อระบบไม่ได้ ย้ายไม่สำเร็จ' : 'ย้ายไม่สำเร็จ', 'error');
            } else if (result.body.state === 'refused') {
                say(`${OUTCOMES.refused}: ${REASONS[result.body.reason ?? ''] || result.body.reason}`, 'warn');
            } else {
                say(`ส่งคำขอย้าย ${names[endpointId] || 'ผู้เข้าร่วม'} ไป ${destination} แล้ว`, 'ok');
            }
            refresh();
        });
    }

    /**
     * Joins a patient's room as staff, in a tab of its own (ADR 0024). The tab is named by the room, so that a second
     * click on the same patient brings that tab forward instead of joining a second time.
     *
     * The tab is opened at once, in the click, since a browser blocks one opened after waiting for the service. The
     * meeting is on the screen's own site, behind the same web server (ADR 0008), so the tab can be read.
     *
     * @param {string} hn - The patient's HN, which names their room.
     * @param {HTMLButtonElement} trigger - The button that asked, held down until the answer.
     * @returns {void}
     */
    function joinRoom(hn: string, trigger: HTMLButtonElement): void {
        const path = `/${encodeURIComponent(hn)}`;
        // Lowercased as the meeting's room names are, so that every button of one room finds the same tab.
        const tab = window.open('', `room-${hn.toLowerCase()}`);

        if (!tab) {
            say('เบราว์เซอร์บล็อกการเปิดแท็บใหม่: อนุญาต pop-up ของหน้านี้แล้วลองอีกครั้ง', 'error');

            return;
        }

        let inRoom: boolean;

        try {
            inRoom = tab.location.href !== 'about:blank'
                && decodeURIComponent(tab.location.pathname).toLowerCase() === `/${hn}`.toLowerCase();
        } catch {
            // Somewhere the screen cannot read: left alone.
            inRoom = true;
        }
        if (inRoom) {
            tab.focus();

            return;
        }

        // The meeting has no business with the screen's own tab, nor its token.
        tab.opener = null;
        say();
        hold(trigger, act(`/rooms/${encodeURIComponent(hn)}/join`, {}), result => {
            if (failed(result) || !result.body.token) {
                tab.close();
                say(result.status === 409
                    ? `เข้าห้อง ${hn} ไม่ได้: ${JOIN_REFUSALS[result.body.error ?? ''] || result.body.error}`
                    : 'ติดต่อระบบไม่ได้ เข้าห้องไม่สำเร็จ', 'error');

                return;
            }
            // With the microphone and camera on, as one who comes to attend to the patient (ADR 0024). Said in the
            // hash, as a move does: jitsi-meet reads it there or from the browser's saved settings, not config.js.
            tab.location.replace(`${location.origin}${path}?jwt=${encodeURIComponent(result.body.token)}`
                + '#config.startWithAudioMuted=false&config.startWithVideoMuted=false');
        });
    }

    /**
     * Makes the button that joins a patient's room.
     *
     * @param {string} hn - The patient's HN.
     * @param {string} className - The button's class.
     * @param {boolean} iconOnly - Whether it shows its icon only, its words left to its label.
     * @returns {HTMLButtonElement}
     */
    function joinButton(hn: string, className: string, iconOnly = false): HTMLButtonElement {
        const join = iconOnly ? el('button', undefined, className) : button('เข้าห้อง', className, 'video');

        if (iconOnly) {
            join.type = 'button';
            join.appendChild(icon('video'));
        }
        join.title = 'เข้าห้องของผู้ป่วยในแท็บใหม่';
        join.setAttribute('aria-label', `เข้าห้องของ ${hn} ในแท็บใหม่`);
        needs(join, `room:${hn}`);
        join.addEventListener('click', event => {
            // The second click of a double click would ask again before the tab has left about:blank.
            if (event.detail < 2) {
                joinRoom(hn, join);
            }
        });

        return join;
    }

    /**
     * Puts an encounter in a stage.
     *
     * @param {Object} entry - The encounter's entry in its queue.
     * @param {string} stage - The stage.
     * @param {HTMLButtonElement} trigger - The button that asked, held down until the answer.
     * @returns {void}
     */
    function changeStage(entry: IQueueEntry, stage: string, trigger: HTMLButtonElement): void {
        const hn = entry.hn || 'ผู้ป่วย';
        const path = `/encounters/${encodeURIComponent(entry.encounterId)}/stage`;

        hold(trigger, act(path, { stage }), result => {
            if (result.status === 409) {
                say('encounter นี้เสร็จสิ้นแล้ว', 'warn');
            } else if (failed(result)) {
                say('เปลี่ยนขั้นไม่สำเร็จ', 'error');
            } else if (!seesStage(stage)) {
                // Sent beyond the role's Viewing, the card leaves the board: the next state has nothing of it.
                say(`ส่ง ${hn} ไปขั้น “${STAGE_NAMES[stage] ?? stage}” แล้ว การ์ดออกจากบอร์ดนี้เพราะขั้นนั้นอยู่นอกบทบาท “${ROLE?.name ?? ''}”`, 'ok');
            } else if (stage === 'done') {
                say(`${hn} เสร็จสิ้นแล้ว`, 'ok');
            } else {
                say(`ส่ง ${hn} ไปขั้น “${STAGES.find(s => s[0] === stage)?.[1] ?? stage}” แล้ว`, 'ok');
            }
        });
    }

    /**
     * Plays a waiting video in the patient's room, or stops the one that plays.
     *
     * @param {Object} entry - The encounter's entry in its queue.
     * @param {boolean} playing - Whether a video plays now, so that the click stops it.
     * @param {HTMLButtonElement} trigger - The button that asked, held down until the answer.
     * @param {string} [video] - Which video to play; unset for the one of the patient's stage.
     * @returns {void}
     */
    function toggleVideo(entry: IQueueEntry, playing: boolean, trigger: HTMLButtonElement, video?: string): void {
        const hn = entry.hn || 'ผู้ป่วย';
        const path = `/encounters/${encodeURIComponent(entry.encounterId)}/video${playing ? '/stop' : ''}`;

        hold(trigger, act(path, video ? { video } : {}), result => {
            if (failed(result)) {
                say(playing ? 'หยุดวิดีโอไม่สำเร็จ' : 'เล่นวิดีโอไม่ได้ ขั้นนี้อาจไม่มีวิดีโอ หรือระบบเล่นวิดีโอไม่พร้อม', 'error');
            } else {
                say(playing ? `หยุดวิดีโอของ ${hn} แล้ว` : `เริ่มเล่นวิดีโอให้ ${hn} แล้ว`, 'ok');
            }
        });
    }

    /**
     * Chooses the waiting video a patient gets at a stage.
     *
     * @param {Object} entry - The encounter's entry in its queue.
     * @param {string} stage - The stage.
     * @param {string} video - The video.
     * @param {HTMLButtonElement} trigger - The button that asked, held down until the answer.
     * @returns {void}
     */
    function chooseVideo(entry: IQueueEntry, stage: string, video: string, trigger: HTMLButtonElement): void {
        const path = `/encounters/${encodeURIComponent(entry.encounterId)}/video-choice`;

        hold(trigger, act(path, { stage,
            video }), result => {
            say(failed(result) ? 'เลือกวิดีโอไม่สำเร็จ' : `เลือกวิดีโอของ ${entry.hn || 'ผู้ป่วย'} แล้ว`,
                failed(result) ? 'error' : 'ok');
        });
    }

    /**
     * Sets, changes or takes away an encounter's doctor.
     *
     * @param {Object} entry - The encounter's entry in its queue.
     * @param {string|null} doctor - The doctor's identity id; null takes the doctor away.
     * @param {HTMLButtonElement} trigger - The button that asked, held down until the answer.
     * @returns {void}
     */
    function setDoctor(entry: IQueueEntry, doctor: string | null, trigger: HTMLButtonElement): void {
        const hn = entry.hn || 'ผู้ป่วย';
        const path = `/encounters/${encodeURIComponent(entry.encounterId)}/doctor`;

        hold(trigger, act(path, { doctor }), result => {
            if (result.status === 409) {
                say('encounter นี้เสร็จสิ้นแล้ว', 'warn');
            } else if (failed(result)) {
                say('เปลี่ยนแพทย์ไม่สำเร็จ', 'error');
            } else {
                say(doctor ? `กำหนดแพทย์ ${doctor} ให้ ${hn} แล้ว` : `ยกเลิกแพทย์ของ ${hn} แล้ว`, 'ok');
            }
        });
    }

    /**
     * Draws the rooms and who is in them, a group for each kind of room.
     *
     * @param {Object[]} rooms - The rooms.
     * @param {Object[]} moves - The moves under way and recent.
     * @returns {void}
     */
    function drawRooms(rooms: IRoom[], moves: IMove[]): void {
        const list = $('rooms');

        list.textContent = '';
        KINDS.forEach(([ kind, name, iconName ]) => {
            const ofKind = rooms.filter(r => r.kind === kind)
                .sort((a, b) => Number(b.open) - Number(a.open) || a.name.localeCompare(b.name));

            if (!ofKind.length) {
                return;
            }

            const group = el('div', undefined, 'room-group');
            const head = el('h3', undefined, 'group-head');
            const grid = el('div', undefined, 'grid');

            group.dataset.kind = kind;
            head.append(icon(iconName), el('span', name), el('span', String(ofKind.length), 'count'));
            ofKind.forEach(room => grid.appendChild(drawRoom(room, rooms, moves)));
            group.append(head, grid);
            list.appendChild(group);
        });
        if (OUTSIDE_STATIONS.length) {
            const note = el('div', undefined, 'room-group outside-stations');
            const head = el('h3', undefined, 'group-head');

            head.append(icon('lock'), el('span', 'สถานีนอกบทบาทนี้'));
            note.append(head, ...OUTSIDE_STATIONS.map(station => createOutsideStation(station.id)));
            list.appendChild(note);
        }
        document.querySelectorAll<HTMLElement>('#kind-filter button').forEach(b => {
            const count = b.dataset.kind ? rooms.filter(r => r.kind === b.dataset.kind).length : rooms.length;

            b.dataset.count = String(count);
        });
        applyRoomFilter();
    }

    /**
     * Draws a room's card.
     *
     * @param {Object} room - The room.
     * @param {Object[]} rooms - Every room, to move to.
     * @param {Object[]} moves - The moves under way and recent.
     * @returns {HTMLElement}
     */
    function drawRoom(room: IRoom, rooms: IRoom[], moves: IMove[]): HTMLElement {
        const card = el('div', undefined, 'card room');
        const head = el('div', undefined, 'room-head');
        const title = el('div', undefined, 'room-title');
        const badges = el('div', undefined, 'badges');
        const people = room.occupants.filter(o => o.role !== 'hidden');
        const unstarted = room.kind === 'patient' && room.open && !room.encounterId;

        card.dataset.room = room.name;
        card.dataset.kind = room.kind;
        card.dataset.open = String(room.open);
        card.dataset.search = [ room.name, ...room.occupants.map(o => o.identity?.name || o.displayName || '') ]
            .join(' ').toLowerCase();
        if (spotlitRoom === room.name) {
            card.classList.add('spotlight');
        }
        head.appendChild(el('span', undefined, 'tile')).appendChild(icon(KINDS.find(k => k[0] === room.kind)?.[2] ?? 'door'));
        title.append(el('h4', room.name), el('span', kindName(room), 'kind-name'));
        head.appendChild(title);
        if (!room.open) {
            badges.appendChild(el('span', 'ปิดอยู่', 'badge'));
        }
        if (unstarted) {
            badges.appendChild(el('span', 'ยังไม่มี encounter', 'badge warn'));
        }
        if (unstarted && room.appointment) {
            const badge = el('span', APPOINTMENT_BADGES[room.appointment][0], 'badge warn appointment');

            badge.title = APPOINTMENT_BADGES[room.appointment][1];
            badges.appendChild(badge);
        }
        if (people.length !== room.occupants.length) {
            badges.appendChild(el('span', 'กำลังบันทึก', 'badge rec'));
        }
        if (room.unrecorded) {
            const badge = el('span', 'ไม่ได้บันทึก', 'badge warn');

            badge.title = 'ผู้บันทึกของห้องนี้หยุดทำงาน และไม่มีผู้บันทึกอื่นว่าง';
            badges.appendChild(badge);
        }
        head.appendChild(badges);
        if (room.kind === 'patient' && isPatientIn(room)) {
            head.appendChild(joinButton(room.name, 'room-join secondary'));
        }
        card.appendChild(head);
        if (unstarted) {
            const start = button('เริ่ม encounter', 'start-encounter primary', 'play');

            card.appendChild(createQueueAction(room.name, start));
        }
        people.forEach(o => card.appendChild(drawOccupant(o, room, rooms, moves)));
        if (!people.length) {
            card.appendChild(el('div', 'ไม่มีใครอยู่', 'empty'));
        }

        return card;
    }

    /**
     * Draws someone in a room, and how to move them, unless they are being moved.
     *
     * @param {Object} o - The occupant.
     * @param {Object} room - Their room.
     * @param {Object[]} rooms - Every room, to move to.
     * @param {Object[]} moves - The moves under way and recent.
     * @returns {HTMLElement}
     */
    function drawOccupant(o: IOccupant, room: IRoom, rooms: IRoom[], moves: IMove[]): HTMLElement {
        const who = (o.identity?.name) || o.displayName || 'ไม่ระบุชื่อ';
        const line = el('div', undefined, 'occupant');
        const person = el('div', undefined, 'person');
        const label = el('div', undefined, 'person-text');
        const moving = moves.find(m => isUnderWay(m) && m.origin === room.name && m.endpointId === o.endpointId);

        names[o.endpointId] = who;
        line.dataset.role = o.role;
        line.dataset.endpoint = o.endpointId;
        label.append(el('span', who, 'person-name'), el('span', ROLES[o.role] || o.role, 'person-role'));
        person.append(el('span', initials(who), 'avatar'), label);
        line.appendChild(person);
        if (moving) {
            const badge = el('span', `กำลังย้ายไป ${moving.destination || '…'}`, 'badge moving');

            badge.title = 'ผู้ถูกย้ายเห็นการนับถอยหลังอยู่';
            line.appendChild(badge);
        } else if (o.role === 'staff') {
            // Patients stay in their own room (ADR 0011): only staff are moved.
            line.appendChild(moveControls(o, room, rooms));
        }

        return line;
    }

    /**
     * Draws the controls that move a staff member: the rooms they may go to, and a field for a room by its HN.
     *
     * @param {Object} o - The occupant.
     * @param {Object} room - Their room.
     * @param {Object[]} rooms - Every room.
     * @returns {HTMLElement}
     */
    function moveControls(o: IOccupant, room: IRoom, rooms: IRoom[]): HTMLElement {
        const key = `move|${room.name}|${o.endpointId}`;
        const controls = el('div', undefined, 'move');
        const pick = el('select', undefined, 'move-to');
        const go = needs(button('ย้าย', 'move-go primary', 'arrow'), `move:${room.name}|`);

        // A patient's room that is in no list can be named by its HN; the service refuses it while it is closed.
        const typed = el('input', undefined, 'move-hn');
        const destination = () => typed.value.trim() || pick.value;
        const update = () => {
            go.disabled = !destination();
        };

        pick.setAttribute('aria-label', `ย้าย ${names[o.endpointId]} ไปห้อง`);
        addDestinations(pick, room, rooms);
        pick.value = choices[key] || '';
        pick.addEventListener('change', () => {
            choices[key] = pick.value;
            update();
        });
        controls.appendChild(pick);
        typed.type = 'text';
        typed.placeholder = 'หรือพิมพ์ HN';
        typed.autocomplete = 'off';
        typed.setAttribute('aria-label', 'HN ของห้องปลายทาง');
        typed.value = choices[`hn|${key}`] || '';
        typed.addEventListener('input', () => {
            choices[`hn|${key}`] = typed.value;
            update();
        });
        typed.addEventListener('keydown', event => {
            if (event.key === 'Enter' && !go.disabled) {
                go.click();
            }
        });
        controls.appendChild(typed);
        go.addEventListener('click', () => {
            const to = destination();

            delete choices[key];
            delete choices[`hn|${key}`];
            move(room.name, o.endpointId, to, go);
        });
        update();
        controls.appendChild(go);

        return controls;
    }

    /**
     * Lists the rooms a staff member may be moved to, grouped by kind: the open patients' rooms, and the lounges, open
     * or not (ADR 0011).
     *
     * @param {HTMLSelectElement} pick - The list.
     * @param {Object} o - The occupant.
     * @param {Object} room - Their room, which is not offered.
     * @param {Object[]} rooms - Every room.
     * @returns {void}
     */
    function addDestinations(pick: HTMLSelectElement, room: IRoom, rooms: IRoom[]): void {
        const blank = el('option', 'ย้ายไปห้อง…');

        blank.value = '';
        pick.appendChild(blank);
        [ 'patient', 'lounge' ].forEach(kind => {
            const group = el('optgroup');

            group.label = KINDS.find(k => k[0] === kind)?.[1] ?? kind;
            rooms.filter(other => other.kind === kind && other.name !== room.name)
                .forEach(other => {
                    const notes = [ other.kind === 'lounge' ? stageNames(other.stages ?? []) : '' ].filter(Boolean);
                    const option = el('option',
                        other.name + (notes.length ? ` — ${notes.join(' · ')}` : '') + (other.open ? '' : ' (ปิดอยู่)'));

                    option.value = other.name;
                    group.appendChild(option);
                });
            if (group.children.length) {
                pick.appendChild(group);
            }
        });
    }

    /**
     * Shows only the rooms that the search and the chosen kind let through.
     *
     * @returns {void}
     */
    function applyRoomFilter(): void {
        let shown = 0;

        document.querySelectorAll<HTMLElement>('.room-group').forEach(group => {
            let inGroup = 0;

            group.querySelectorAll<HTMLElement>('.room').forEach(card => {
                card.hidden = Boolean((filter.kind && card.dataset.kind !== filter.kind)
                    || (filter.text && !card.dataset.search?.includes(filter.text)));
                inGroup += card.hidden ? 0 : 1;
            });
            group.hidden = !inGroup;
            shown += inGroup;
        });
        $('rooms-none').hidden = shown > 0;
        $('rooms-none').textContent = filter.kind || filter.text ? 'ไม่พบห้องที่ตรงกับการค้นหา' : 'ยังไม่มีห้อง';
    }

    /**
     * Chooses which rooms are shown.
     *
     * @param {string} text - The search.
     * @param {string} kind - The kind of room, or nothing for all.
     * @returns {void}
     */
    function setFilter(text: string, kind: string): void {
        filter.text = text.trim().toLowerCase();
        filter.kind = kind;
        $<HTMLInputElement>('room-filter').value = text;
        document.querySelectorAll<HTMLElement>('#kind-filter button').forEach(b => {
            b.setAttribute('aria-pressed', String((b.dataset.kind ?? '') === kind));
        });
        applyRoomFilter();
    }

    /**
     * Draws what came of the moves, so that a cancellation or a failure is seen.
     *
     * @param {Object[]} moves - The moves under way and recent.
     * @returns {void}
     */
    function drawOutcomes(moves: IMove[]): void {
        const list = $('outcomes');

        list.textContent = '';
        moves.filter(m => OUTCOMES[m.state])
            .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
            .forEach(m => {
                const text = `${names[m.endpointId] || 'ผู้เข้าร่วม'}: ${OUTCOMES[m.state]}${
                    m.reason ? ` (${REASONS[m.reason] || m.reason})` : ''}`;
                const item = el('li', undefined, `outcome ${m.state}`);
                const body = el('div');

                item.dataset.move = m.id;
                body.append(el('span', text, 'outcome-text'),
                    el('span', `${m.origin} → ${m.destination || '?'} · ${clock(new Date(m.startedAt))}`, 'outcome-meta'));
                item.append(icon(OUTCOME_ICONS[m.state]), body);
                list.appendChild(item);
            });
    }

    /** Today's NHSO bypass day, as the last refresh found it. */
    let bypass: IBypassDay | null = null;

    /**
     * Draws the NHSO chip and its control: today's bypass day and who declared it, with the button that declares or
     * cancels it.
     *
     * @param {Object|null} day - Today's bypass day, if there is one.
     * @param {boolean} checked - Whether there is an NHSO API to ask: the chip cannot say all is well without one.
     * @returns {void}
     */
    function drawNhso(day: IBypassDay | null, checked: boolean): void {
        bypass = day;
        $('nhso-chip').dataset.bypass = String(Boolean(day));
        $('nhso-state').textContent = day ? 'วันนี้ bypass สปสช.' : checked ? 'สปสช. ปกติ' : 'สปสช.';
        $('nhso-text').textContent = day
            ? `วันนี้ bypass สปสช. (API ล่ม) ประกาศโดย ${day.declaredBy} เวลา ${clockTime(day.declaredAt)} ถึงเที่ยงคืน`
            : 'ยืนยันตัวตน สปสช.: ถ้า API ของ สปสช. ล่มทั้งวัน ให้ประกาศ bypass วันนี้';
        $('nhso-toggle').textContent = day ? 'ยกเลิก bypass' : 'ประกาศ bypass วันนี้';
    }

    /**
     * Opens or closes the control behind the NHSO chip.
     *
     * @param {boolean} open - Whether it is to be seen.
     * @returns {void}
     */
    function showNhsoControl(open: boolean): void {
        $('nhso-pop').hidden = !open;
        $('nhso-chip').setAttribute('aria-expanded', String(open));
    }

    /**
     * Formats a time of day, as the coordinator's clock shows it.
     *
     * @param {string} at - An ISO time.
     * @returns {string}
     */
    function clockTime(at: string): string {
        return new Date(at).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' });
    }

    /**
     * Reads what the tab keeps under a key.
     *
     * @param {string} key - The key.
     * @returns {Array} The list kept, or an empty one.
     */
    function stored<T>(key: string): T[] {
        try {
            return JSON.parse(sessionStorage.getItem(key) ?? '[]');
        } catch {
            return [];
        }
    }

    /**
     * Keeps the moves that failed or were refused, but for those dismissed: the state names a move for two minutes
     * only, and one that nobody saw must not go unnoticed.
     *
     * @param {Object[]} moves - The moves under way and recent.
     * @returns {void}
     */
    function keepFailedMoves(moves: IMove[]): void {
        const dismissed = new Set(stored<string>(DISMISSED_MOVES_KEY));
        const failures = new Map(stored<IFailedMove>(FAILED_MOVES_KEY).map(m => [ m.id, m ]));

        moves.filter(m => (m.state === 'failed' || m.state === 'refused') && !dismissed.has(m.id))
            .forEach(({ destination, endpointId, id, origin, reason, startedAt, state }) => {
                failures.set(id, { destination,
                    id,
                    origin,
                    reason,
                    startedAt,
                    state,
                    who: names[endpointId] ?? failures.get(id)?.who });
            });
        sessionStorage.setItem(FAILED_MOVES_KEY, JSON.stringify(Array.from(failures.values())));
    }

    /**
     * Takes a failed or refused move off this tab's attention list, for good.
     *
     * @param {string} id - The move.
     * @returns {void}
     */
    function dismissMove(id: string): void {
        sessionStorage.setItem(DISMISSED_MOVES_KEY,
            JSON.stringify([ ...stored<string>(DISMISSED_MOVES_KEY), id ]));
        sessionStorage.setItem(FAILED_MOVES_KEY,
            JSON.stringify(stored<IFailedMove>(FAILED_MOVES_KEY).filter(m => m.id !== id)));
        drawAttention();
        $('att-toggle').focus();
    }

    /**
     * Every patient of the center who is in a queue, whatever the clinic filter shows, in the stages' order.
     *
     * @returns {Object[]}
     */
    function allEntries(): IQueueEntry[] {
        return STAGES.flatMap(([ id ]) => latest?.queues[id] ?? []);
    }

    /**
     * Names patients by their HNs.
     *
     * @param {Object[]} entries - Their queue entries.
     * @returns {string}
     */
    function hnList(entries: IQueueEntry[]): string {
        return entries.map(e => e.hn || '—').join(', ');
    }

    /*
     * The kinds of trouble the attention list holds. Each function returns the items of its kind there are now; to add
     * a kind, write one and put it in ATTENTION_KINDS at its place in the order of urgency.
     */

    /**
     * The database cannot be read: what the screen shows is from before.
     *
     * @returns {Object[]}
     */
    function databaseAttention(): IAttention[] {
        return unread === 'database'
            ? [ { icon: 'alert',
                key: 'database',
                kind: 'database',
                severity: 'high',
                text: 'เชื่อมต่อฐานข้อมูลไม่ได้ หน้าจออาจไม่อัปเดต' } ]
            : [];
    }

    /**
     * The patients whose rooms are not being recorded.
     *
     * @returns {Object[]}
     */
    function unrecordedAttention(): IAttention[] {
        const entries = allEntries().filter(e => roomTroubles(e).unrecorded);

        return patientsAttention('unrecorded', 'high', 'recoff', entries,
            `${UNRECORDED} ${entries.length} ห้อง: HN ${hnList(entries)}`);
    }

    /**
     * The moves that failed or were refused and that this tab has not dismissed, the latest first.
     *
     * @returns {Object[]}
     */
    function moveAttention(): IAttention[] {
        return stored<IFailedMove>(FAILED_MOVES_KEY)
            .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
            .map(m => {
                const who = `${m.who || 'ผู้เข้าร่วม'} ไป ${m.destination || '?'}`;
                const what = m.state === 'refused' ? `${OUTCOMES.refused} ${who}` : `ย้าย ${who} ไม่สำเร็จ`;
                const why = m.reason ? `: ${REASONS[m.reason] || m.reason}` : '';

                return { dismiss: () => dismissMove(m.id),
                    icon: 'swap',
                    key: `move|${m.id}`,
                    kind: 'move',
                    open: () => {
                        showView('rooms');
                        revealRoom(m.origin);
                    },
                    severity: 'high',
                    text: `${what}${why} (${clockTime(m.startedAt)})` };
            });
    }

    /**
     * The patients who are in their own room with no encounter, so that nobody calls them.
     *
     * @returns {Object[]}
     */
    function unqueuedAttention(): IAttention[] {
        const rooms = unqueuedRooms(latest?.rooms ?? []);

        return rooms.length
            ? [ { icon: 'door',
                key: 'unqueued',
                kind: 'unqueued',
                open: revealUnqueued,
                severity: 'high',
                text: `อยู่ในห้องแต่ยังไม่เข้าคิว ${rooms.length} ราย: HN ${rooms.map(r => r.name).join(', ')}` } ]
            : [];
    }

    /**
     * The long waits, one item for each stage that has any, which leads to the longest.
     *
     * @returns {Object[]}
     */
    function longWaitAttention(): IAttention[] {
        return STAGES.flatMap(([ id, name ]): IAttention[] => {
            const long = (latest?.queues[id] ?? []).filter(e => tierOf(e.waitedSeconds) === 'long');

            if (!long.length) {
                return [];
            }

            const longest = long.reduce((a, b) => b.waitedSeconds > a.waitedSeconds ? b : a);

            return [ { icon: 'clock',
                key: `long-wait|${id}`,
                kind: 'long-wait',
                open: () => openDetail(longest.encounterId),
                severity: 'high',
                text: `รอนานเกิน ${WAIT_LONG_SECONDS / 60} นาที: ${name} ${long.length} ราย (นานสุด HN ${
                    longest.hn || '—'} ${Math.floor(longest.waitedSeconds / 60)} นาที)` } ];
        });
    }

    /**
     * One item for the patients it is about, if there are any, which leads to the first of them.
     *
     * @param {string} kind - The kind of trouble.
     * @param {string} severity - How urgent it is.
     * @param {string} iconName - Its icon.
     * @param {Object[]} entries - The patients' queue entries.
     * @param {string} text - What the item says.
     * @returns {Object[]}
     */
    function patientsAttention(kind: string, severity: IAttention['severity'], iconName: string,
            entries: IQueueEntry[], text: string): IAttention[] {
        return entries.length
            ? [ { icon: iconName,
                key: kind,
                kind,
                open: () => openDetail(entries[0].encounterId),
                severity,
                text } ]
            : [];
    }

    /**
     * The patients whose NHSO authentication cannot be asked.
     *
     * @returns {Object[]}
     */
    function nhsoUnavailableAttention(): IAttention[] {
        const entries = allEntries().filter(e => NHSO_STATUSES[e.encounterId] === 'unavailable');

        return patientsAttention('nhso-unavailable', 'high', 'key', entries,
            `${NHSO_LABELS.unavailable[0]} ${entries.length} ราย: HN ${hnList(entries)}`);
    }

    /**
     * The patients who are not in their own room.
     *
     * @returns {Object[]}
     */
    function notInRoomAttention(): IAttention[] {
        const entries = allEntries().filter(e => roomTroubles(e).notInRoom);

        return patientsAttention('not-in-room', 'mid', 'useroff', entries,
            `${NOT_IN_ROOM} ${entries.length} ราย: HN ${hnList(entries)}`);
    }

    /**
     * The patients in examination who have no doctor.
     *
     * @returns {Object[]}
     */
    function noDoctorAttention(): IAttention[] {
        const entries = latest?.examination.unassigned ?? [];

        return patientsAttention('no-doctor', 'mid', 'stethoscope', entries,
            `${STAGE_NAMES.examination}: ${entries.length} รายยังไม่มีแพทย์`);
    }

    /**
     * The patients who have not authenticated with the NHSO yet.
     *
     * @returns {Object[]}
     */
    function nhsoNotYetAttention(): IAttention[] {
        const entries = allEntries().filter(e => NHSO_STATUSES[e.encounterId] === 'not_yet');

        return patientsAttention('nhso-not-yet', 'mid', 'key', entries,
            `${NHSO_LABELS.not_yet[0]} ${entries.length} ราย`);
    }

    /** The kinds of trouble, the most urgent first. */
    const ATTENTION_KINDS: (() => IAttention[])[] = [
        databaseAttention,
        unrecordedAttention,
        moveAttention,
        unqueuedAttention,
        longWaitAttention,
        nhsoUnavailableAttention,
        notInRoomAttention,
        noDoctorAttention,
        nhsoNotYetAttention
    ];

    /**
     * Draws the attention list, and puts its count in the tab's title, where it is seen from other programs.
     *
     * @returns {void}
     */
    function drawAttention(): void {
        const items = ATTENTION_KINDS.flatMap(kind => kind());
        const calm = !items.length;
        const banner = $('attention');
        const list = $('att-list');
        const toggle = $('att-toggle');
        const focused = document.activeElement as HTMLElement | null;

        document.title = calm ? SCREEN_NAME : `(${items.length}) ${SCREEN_NAME}`;

        // A screen that cannot read the state does not say that all is well.
        banner.hidden = calm && unread !== '';
        banner.dataset.calm = String(calm);
        setText($('att-count'), String(items.length));
        setText($('att-first'), calm ? 'ไม่มีเรื่องที่ต้องจัดการ' : `ต้องจัดการ · ${items[0].text}`);
        setText(toggle, attentionOpen ? 'ซ่อน' : `ดูทั้งหมด (${items.length})`);
        toggle.setAttribute('aria-expanded', String(attentionOpen));
        toggle.hidden = calm;
        list.hidden = calm || !attentionOpen;
        arrange(list, items.map(item => {
            const row = kept(attentionNodes, item.key, () => createAttention(item));

            updateAttention(row, item);

            return row;
        }));
        attentionNodes.forEach((row, key) => row.isConnected || attentionNodes.delete(key));
        if (focused?.isConnected && document.activeElement !== focused) {
            focused.focus({ preventScroll: true });
        }
    }

    /**
     * Makes a row of the attention list: its kind's icon and what it says, which lead to what it is about if it can
     * be led to, and its dismissal if it can be dismissed.
     *
     * @param {Object} item - The item.
     * @returns {HTMLLIElement}
     */
    function createAttention(item: IAttention): HTMLLIElement {
        const row = el('li', undefined, 'att-item');
        const what = el(item.open ? 'button' : 'span', undefined, 'att-open');

        row.dataset.key = item.key;
        row.dataset.kind = item.kind;
        row.dataset.sev = item.severity;
        if (item.open) {
            what.setAttribute('type', 'button');
        }
        what.append(icon(item.icon), el('span', undefined, 'att-text'));
        row.appendChild(what);
        if (item.dismiss) {
            row.appendChild(el('button', 'รับทราบ', 'att-dismiss ghost')).setAttribute('type', 'button');
        }

        return row;
    }

    /**
     * Brings a row of the attention list up to date.
     *
     * @param {HTMLLIElement} row - The row.
     * @param {Object} item - Its item now.
     * @returns {void}
     */
    function updateAttention(row: HTMLLIElement, item: IAttention): void {
        const dismiss = row.querySelector<HTMLElement>('.att-dismiss');

        setText(row.querySelector('.att-text') as Element, item.text);
        (row.querySelector('.att-open') as HTMLElement).onclick = () => item.open?.();
        if (dismiss) {
            // The second click of a double click would dismiss whichever item has moved under the pointer.
            dismiss.onclick = event => {
                if (event.detail < 2) {
                    item.dismiss?.();
                }
            };
        }
    }

    $('att-toggle').addEventListener('click', () => {
        attentionOpen = !attentionOpen;
        drawAttention();
    });
    $('stat-moves').addEventListener('click', () => showView('rooms'));
    $('stat-appt').addEventListener('click', () => popup.open ? closeAppointments() : openAppointments());
    $('appts-close').addEventListener('click', () => closeAppointments());
    $('appts-scrim').addEventListener('click', () => closeAppointments());
    window.addEventListener('resize', () => popup.open && placeAppointments());
    $('nhso-chip').addEventListener('click', () => showNhsoControl(Boolean($('nhso-pop').hidden)));

    /**
     * Closes the names of the teams, but for the team that holds an element.
     *
     * @param {Node} [keep] - The element.
     * @returns {void}
     */
    function closeTeams(keep?: Node): void {
        teamNodes.forEach(team => {
            if (!keep || !team.contains(keep)) {
                team.open = false;
            }
        });
    }

    // A click elsewhere, or Escape, closes the NHSO control, a team's names and a choice of clinic. With none open,
    // Escape closes the encounter's panel.
    document.addEventListener('click', event => {
        closeTeams(event.target as Node);
        if (!(event.target as Element).closest('.nhso')) {
            showNhsoControl(false);
        }
        if (!(event.target as Element).closest('.uq-action')) {
            closeClinicChoices();
        }
    });
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') {
            return;
        }

        // The popup of appointments leaves nothing else open to close.
        if (popup.open) {
            closeAppointments();

            return;
        }

        const choosing = closeClinicChoices();
        const popover = choosing || !$('nhso-pop').hidden || Array.from(teamNodes.values()).some(team => team.open);

        choosing?.focus();
        if (!popover) {
            closeDetail();
        }
        closeTeams();
        if (!$('nhso-pop').hidden) {
            showNhsoControl(false);
            $('nhso-chip').focus();
        }
    });
    // The second click of a double click on a card lands on the scrim, and must not close what the first opened.
    $('scrim').addEventListener('click', event => {
        if (event.detail < 2) {
            closeDetail();
        }
    });
    $('nhso-toggle').dataset.need = 'bypass:';
    $('nhso-toggle').addEventListener('click', () => {
        const cancel = Boolean(bypass);
        const sure = cancel
            ? 'ยกเลิก bypass ของวันนี้? การยกเลิกจะถูกบันทึกใน audit log'
            : 'ประกาศว่า API ของ สปสช. ล่มทั้งวันนี้? ทุก encounter ของวันนี้จะถูกนับเป็น bypass จนถึงเที่ยงคืน และบันทึกใน audit log ว่าใครประกาศ';

        if (!window.confirm(sure)) {
            return;
        }
        showNhsoControl(false);
        $<HTMLButtonElement>('nhso-toggle').disabled = true;
        act(cancel ? '/nhso/bypass/cancel' : '/nhso/bypass', {}).then(result => {
            $<HTMLButtonElement>('nhso-toggle').disabled = false;
            if (failed(result)) {
                say(cancel ? 'ยกเลิก bypass ไม่สำเร็จ' : 'ประกาศ bypass ไม่สำเร็จ', 'error');
            } else {
                say(cancel ? 'ยกเลิก bypass ของวันนี้แล้ว' : 'ประกาศ bypass ของวันนี้แล้ว', 'ok');
            }
            refresh();
        });
    });

    /**
     * Hides the pages of choosing a role, and the chip's list.
     *
     * @returns {void}
     */
    function hideRolePages(): void {
        choosing = false;
        $('role-picker').hidden = true;
        $('no-access').hidden = true;
        $('role-pop').hidden = true;
        $('role-chip').setAttribute('aria-expanded', 'false');
    }

    /**
     * Says in a few words what a role sees and does.
     *
     * @param {IRole} role - The role.
     * @returns {string}
     */
    function describeRole(role: IRole): string {
        const scope = (s: IRoleScope) => (s.centers.length && s.stages.length ? `${s.centers.length} ศูนย์ × ${s.stages.length} ขั้น` : 'ไม่มี');

        return `เห็น: ${scope(role.viewing)} · ทำได้: ${scope(role.acting)}`;
    }

    /**
     * Draws the buttons of a list of roles, one for each.
     *
     * @param {HTMLElement} list - Where.
     * @param {IRole[]} roles - The roles.
     * @param {string} [current] - The role the coordinator works in now.
     * @returns {void}
     */
    function drawRoleButtons(list: HTMLElement, roles: IRole[], current?: string): void {
        list.replaceChildren(...roles.map(role => {
            const button = document.createElement('button');
            const name = document.createElement('b');
            const description = document.createElement('span');

            button.type = 'button';
            button.dataset.role = role.id;
            button.setAttribute('aria-current', String(role.id === current));
            name.textContent = role.name;
            description.className = 'role-desc';
            description.textContent = describeRole(role);
            button.append(name, description);
            button.addEventListener('click', () => pickRole(role.id));

            return button;
        }));
    }

    /**
     * Shows the role the coordinator works in on the header's chip.
     *
     * @param {IRole|undefined} role - The role.
     * @returns {void}
     */
    function drawRoleChip(role?: IRole): void {
        $('role-chip').hidden = !role;
        $('role-chip-name').textContent = role?.name ?? '';
        $('role-chip').title = role ? `${role.name}: ${describeRole(role)}` : '';
    }

    /**
     * Asks the service which roles the account holds, and has the coordinator choose one: the page of choices, or the
     * page that says there is none; one role is taken without asking, unless a message has something to say first.
     *
     * @param {string} token - The token the roles are asked with.
     * @param {string} [message] - Why the coordinator is asked again.
     * @returns {Promise<void>}
     */
    function chooseRole(token: string, message?: string): Promise<void> {
        const stale = () => sessionStorage.getItem(TOKEN_KEY) !== token;

        choosing = true;
        clearTimeout(timer);

        return fetch('screen/api/roles', { headers: { Authorization: `Bearer ${token}` } })
            .then(response => {
                if (stale()) {
                    return undefined;
                }
                if (response.status === 401 || response.status === 403) {
                    return response.json().then((body: { error: string; }) => {
                        showSignIn(ERRORS[body.error] || 'เข้าสู่ระบบไม่ได้');
                    });
                }
                if (!response.ok) {
                    throw new Error('roles');
                }

                return response.json().then((body: { administrator: boolean; roles: IRole[]; }) => {
                    if (stale()) {
                        return undefined;
                    }
                    $('signin').hidden = true;
                    $('board').hidden = true;
                    $('head').hidden = true;
                    if (!body.roles.length) {
                        $('role-picker').hidden = true;
                        $('no-access').hidden = false;
                        $('no-access-admin').hidden = !body.administrator;

                        return undefined;
                    }
                    if (body.roles.length === 1 && !message) {
                        return pickRole(body.roles[0]?.id ?? '');
                    }
                    $('no-access').hidden = true;
                    $('role-picker').hidden = false;
                    $('picker-message').hidden = !message;
                    $('picker-message').textContent = message ?? '';
                    drawRoleButtons($('picker-list'), body.roles);

                    return undefined;
                });
            })
            .catch(() => {
                if (stale()) {
                    return;
                }

                // The service could not be asked: try again as the board does.
                choosing = false;
                showLive(false);
                timer = setTimeout(refresh, REFRESH_MS);
            });
    }

    /**
     * Chooses the role to work in, or switches to another: the service answers a new token that names it and ends when
     * the first one does.
     *
     * @param {string} roleId - The role's id.
     * @returns {Promise<void>}
     */
    function pickRole(roleId: string): Promise<void> {
        const token = sessionStorage.getItem(TOKEN_KEY);

        if (!token) {
            showSignIn();

            return Promise.resolve();
        }
        $('role-pop').hidden = true;

        return fetch('screen/api/role', {
            body: JSON.stringify({ role: roleId }),
            headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
            method: 'POST'
        })
            .then(response => {
                if (sessionStorage.getItem(TOKEN_KEY) !== token) {
                    return undefined;
                }
                if (response.ok) {
                    return response.json().then((body: { role: IRole; token: string; }) => {
                        const switched = !$('board').hidden;

                        sessionStorage.setItem(TOKEN_KEY, body.token);
                        hideRolePages();

                        // What was picked in one role may not exist in the next.
                        if (switched) {
                            closeDetail(false);
                            closeAppointments(false);
                            latest = undefined;
                            clinicPick = '';
                            sessionStorage.removeItem(CLINIC_KEY);
                            say(`ตอนนี้ทำงานในบทบาท "${body.role.name}"`, 'ok');
                        }

                        return refresh();
                    });
                }

                return response.json().then((body: { error: string; }) => {
                    if (body.error === 'role_withdrawn') {
                        return chooseRole(token, 'บทบาทนี้ถูกถอนออกแล้ว กรุณาเลือกบทบาทอื่น');
                    }
                    showSignIn(ERRORS[body.error] || 'เข้าสู่ระบบไม่ได้');

                    return undefined;
                });
            })
            .catch(() => {
                say('เลือกบทบาทไม่สำเร็จ ลองใหม่อีกครั้ง', 'error');
            });
    }

    $('role-chip').addEventListener('click', () => {
        const token = sessionStorage.getItem(TOKEN_KEY);
        const pop = $('role-pop');

        if (!pop.hidden) {
            pop.hidden = true;
            $('role-chip').setAttribute('aria-expanded', 'false');

            return;
        }
        if (!token) {
            return;
        }

        // The roles as they are now: an administrator may have given or taken one since the page asked.
        fetch('screen/api/roles', { headers: { Authorization: `Bearer ${token}` } })
            .then(response => (response.ok ? response.json() : undefined))
            .then((body?: { roles: IRole[]; }) => {
                if (!body || sessionStorage.getItem(TOKEN_KEY) !== token) {
                    return;
                }
                drawRoleButtons($('role-pop-list'), body.roles, latest?.role?.id);
                pop.hidden = false;
                $('role-chip').setAttribute('aria-expanded', 'true');
            })
            .catch(() => undefined);
    });
    document.addEventListener('click', event => {
        if (!$('role-pop').hidden && !(event.target as HTMLElement).closest('.role')) {
            $('role-pop').hidden = true;
            $('role-chip').setAttribute('aria-expanded', 'false');
        }
    });
    $('picker-sign-out').addEventListener('click', () => showSignIn());
    $('no-access-sign-out').addEventListener('click', () => showSignIn());
    $('no-access-admin').addEventListener('click', () => {
        window.open(`admin#jwt=${encodeURIComponent(sessionStorage.getItem(TOKEN_KEY) ?? '')}`, '_blank');
    });

    /**
     * Reads the state from the service and draws it.
     *
     * @returns {Promise<void>} Resolved once it is drawn, or could not be read.
     */
    function refresh(): Promise<void> {
        const token = sessionStorage.getItem(TOKEN_KEY);

        if (!token) {
            showSignIn();

            return Promise.resolve();
        }
        if (choosing) {
            return Promise.resolve();
        }

        // The coordinator may sign out, or another sign in, while a read is on its way: it then says nothing.
        const stale = () => sessionStorage.getItem(TOKEN_KEY) !== token;

        return fetch('screen/api/state', { headers: { Authorization: `Bearer ${token}` } })
            .then(response => {
                if (stale()) {
                    return undefined;
                }
                if (response.status === 401 || response.status === 403) {
                    return response.json().then((body: { error: string; }) => {
                        // A token that names no role is for choosing one; a role taken away sends back to the choice (ADR 0030).
                        if (body.error === 'no_role_chosen') {
                            return chooseRole(token);
                        }
                        if (body.error === 'role_withdrawn') {
                            return chooseRole(token, 'บทบาทที่ใช้อยู่ถูกถอนออกหรือเปลี่ยนแล้ว กรุณาเลือกบทบาทอีกครั้ง');
                        }
                        showSignIn(ERRORS[body.error] || 'เข้าสู่ระบบไม่ได้');
                    });
                }
                if (!response.ok) {
                    return response.json()
                        .catch(() => {
                            return {};
                        })
                        .then((body: { error?: string; }) => {
                            throw new Error(body.error);
                        });
                }

                // The desk's clock may be wrong: how long a move has run is told by the service's.
                const now = Date.parse(response.headers.get('date') ?? '') || Date.now();

                return response.json().then((state: IState) => {
                    if (stale()) {
                        return;
                    }

                    const who = state.coordinator.name || state.coordinator.id;

                    $('signin').hidden = true;
                    hideRolePages();
                    $('board').hidden = false;
                    $('head').hidden = false;
                    drawRoleChip(state.role);
                    ROLE = state.role;
                    CENTER_LIST = (state.centers ?? []).map(c => ({ id: c.id, name: c.name }));

                    // A station beyond Viewing comes by its id alone: it is drawn as a chip, and is no team.
                    const stations = state.teams as (IOutsideStation | ITeam)[];

                    OUTSIDE_STATIONS = stations.filter(t => !('stages' in t));
                    state.teams = stations.filter((t): t is ITeam => 'stages' in t);
                    $('who-name').textContent = who;
                    $('who-avatar').textContent = initials(who);
                    $('admin-open').hidden = !state.coordinator.administrator;
                    $('problem').hidden = true;
                    showLive(true);
                    useStages(state.stages);
                    questionnaires = state.questionnaires ?? { catalogue: [],
                        sent: {} };
                    drawStats(state);
                    PLAYING_VIDEOS = new Map((state.videos ?? []).map(v => [ v.encounterId, v.video ]));
                    NHSO_STATUSES = state.nhso?.statuses ?? {};
                    drawNhso(state.nhso?.bypass ?? null, state.nhso?.checked ?? false);
                    VIDEO_CATALOGUE = state.videoCatalogue ?? [];

                    drawTeams(state.teams);
                    drawLegend(state.queues);
                    latest = state;
                    latestAt = now;
                    drawBoard(state);
                    drawUnqueued(state.rooms);
                    loadToday();
                    drawDetail();

                    // The rooms are drawn anew: a list or a choice of clinic being chosen from would close, and a field
                    // being typed in would lose its place.
                    const inUse = $('rooms').querySelector('.uq-clinics:not([hidden])')
                        || ($('rooms').contains(document.activeElement)
                            && document.activeElement?.matches('select, input.move-hn'));

                    if (!inUse) {
                        drawRooms(state.rooms, state.moves);
                    }
                    drawOutcomes(state.moves);
                    lockControls();

                    // After the rooms, which tell the movers' names.
                    drawMoves(state.moves, now);
                    unread = '';
                    keepFailedMoves(state.moves);
                    drawAttention();
                });
            })
            .catch((error: Error) => {
                if (stale()) {
                    return;
                }
                showLive(false);
                $('problem').hidden = false;
                $('problem').textContent = 'ติดต่อระบบไม่ได้ กำลังลองใหม่';
                unread = error.message === 'database' ? 'database' : 'other';
                drawAttention();
            })
            .then(() => {
                // Only while the popup is open, and after the state: its cards are then on the board.
                loadAppointments();
                clearTimeout(timer);
                if (sessionStorage.getItem(TOKEN_KEY) && !choosing) {
                    timer = setTimeout(refresh, REFRESH_MS);
                }
            });
    }

    $('signin-form').addEventListener('submit', event => {
        event.preventDefault();
        sessionStorage.setItem(TOKEN_KEY, $<HTMLInputElement>('signin-token').value.trim());
        $<HTMLInputElement>('signin-token').value = '';
        refresh();
    });
    $('sign-out').addEventListener('click', () => {
        showSignIn();
    });

    // The admin page takes the session from the address's fragment, which a server never sees, as this page does after
    // AuthMedPSU's sign-in; a tab's session storage is its own.
    $('admin-open').addEventListener('click', () => {
        window.open(`admin#jwt=${encodeURIComponent(sessionStorage.getItem(TOKEN_KEY) ?? '')}`, '_blank');
    });
    $('notice-close').addEventListener('click', () => say());
    $('today-toggle').addEventListener('click', () => showToday(Boolean($('today').hidden)));
    document.querySelectorAll<HTMLElement>('#views button').forEach(b => {
        b.addEventListener('click', () => showView(b.dataset.view ?? 'queue'));
    });
    $('room-filter').addEventListener('input', () => setFilter($<HTMLInputElement>('room-filter').value, filter.kind));
    document.querySelectorAll<HTMLElement>('#kind-filter button').forEach(b => {
        b.addEventListener('click', () => setFilter($<HTMLInputElement>('room-filter').value, b.dataset.kind ?? ''));
    });

    // Shows only the ways in the service offers. Until it answers, or if it cannot, both stay.
    fetch('screen/sign-in')
        .then(response => (response.ok ? response.json() : undefined))
        .then((ways?: { sso: boolean; token: boolean; }) => {
            if (!ways || (!ways.sso && !ways.token)) {
                return;
            }
            $('signin-sso').hidden = !ways.sso;
            $('signin-token-way').hidden = !ways.token;
            $('signin-token-way').classList.toggle('only', !ways.sso);
            if (!ways.sso) {
                $<HTMLDetailsElement>('signin-token-way').open = true;
            }
        })
        .catch(() => undefined);

    // A single sign-on sends the coordinator here with the token in the address's fragment, which a server never sees;
    // the service's own AuthMedPSU sign-in sends why it could not instead (ADR 0022).
    const fromFragment = /[#&]jwt=([^&]+)/.exec(location.hash);
    const ssoError = /[#&]sso_error=([^&]+)/.exec(location.hash);

    if (fromFragment) {
        sessionStorage.setItem(TOKEN_KEY, decodeURIComponent(fromFragment[1] ?? ''));

        // It may be another coordinator's token than the tab had.
        sessionStorage.removeItem(FAILED_MOVES_KEY);
    }
    if (fromFragment || ssoError) {
        history.replaceState(null, '', location.pathname);
    }
    if (ssoError) {
        showSignIn(SSO_ERRORS[decodeURIComponent(ssoError[1] ?? '')] || 'เข้าสู่ระบบด้วยบัญชีคณะแพทย์ไม่สำเร็จ');
    } else {
        refresh();
    }
})();
