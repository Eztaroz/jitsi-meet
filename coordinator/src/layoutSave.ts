/**
 * Saving a layout an administrator edited (ADR 0029): the draft is read and checked whole, what it removes is checked
 * against what is in use, and each part it adds, changes or removes becomes an entry of the audit log. Nothing here
 * writes; the admin route does, once the plan is clear.
 */
import { type IAuditEntry, type ILayoutPartSnapshot, layoutChangeEntry } from './audit.ts';
import { loadVideos } from './config.ts';
import { checkLayout } from './layout.ts';
import { type ILayoutPart, type IStoredLayout, type LayoutPartKind, layoutOfStored, storedLayoutOf } from './layoutStorage.ts';
import { DEFAULT_PATHWAY_ID } from './pathways.ts';
import { loadQuestionnaires } from './questionnaires.ts';
import type { ICoordinatorRole } from './roles.ts';
import type { ICenter, ILayout, IRoom } from './rooms.ts';
import type { IEncounter } from './rules.ts';

/** What a new id may look like: letters, digits, dots, dashes and underscores, up to 64. Ids that exist are not checked. */
const NEW_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/** A HIS clinic code: one to three letters or digits. */
const HIS_CODE = /^[A-Za-z0-9]{1,3}$/u;

/** How many HIS codes a clinic has at most. */
const MAX_HIS_CODES = 50;

const MAX_NAME = 200;

/** A part of the layout, as a refusal names it. */
export interface IPartRef {
    id: string;
    kind: LayoutPartKind;
    name?: string;

    /** The id of the center a clinic, pathway or station belongs to. */
    scope?: string;
}

/** What uses a part that is to be removed. */
export interface IUser {

    /** How many, for encounters, staff and the like. */
    count?: number;
    kind: 'default_video' | 'encounters' | 'pathways' | 'questionnaires_sent' | 'roles' | 'staff' | 'video_playing';

    /** Named users: roles, pathways. */
    names?: string[];

    /** For encounters, the stage they are in, when the refusal is about a stage taken out of a pathway. */
    stage?: string;
}

/** A save refused. */
export type SaveRefusal =
    | { code: 'in_use'; part: IPartRef; reason: string; users: IUser[]; }
    | { code: 'rule'; part?: IPartRef; reason: string; rule: string; };

/** What is in use now, asked of the service. */
export interface ILayoutUsage {
    encounters: readonly IEncounter[];
    playing: readonly { encounterId: string; video: string; }[];
    roles: readonly ICoordinatorRole[];

    /** The rooms now; needed only when a station is removed. */
    rooms: () => Promise<readonly IRoom[]>;
}

/**
 * Reads the draft an administrator sends into a layout, keeping only what a layout holds.
 *
 * @param {unknown} raw - The JSON of the draft.
 * @returns {ILayout|{reason: string}} The layout, or why the draft is malformed.
 */
export function parseDraft(raw: unknown): ILayout | { reason: string; } {
    const fail = (why: string) => new Error(why);

    try {
        const draft = raw as Record<string, unknown> | null;
        const list = (value: unknown, what: string): Record<string, unknown>[] => {
            if (!Array.isArray(value) || !value.every(v => typeof v === 'object' && v !== null && !Array.isArray(v))) {
                throw fail(`"${what}" must be a list of objects`);
            }

            return value as Record<string, unknown>[];
        };
        const text = (value: unknown, what: string): string => {
            if (typeof value !== 'string' || !value.trim() || value.length > MAX_NAME) {
                throw fail(`${what} must be a text of up to ${MAX_NAME} characters`);
            }

            return value;
        };
        const optionalText = (value: unknown, what: string) => value === undefined ? {} : { [what]: text(value, `"${what}"`) };
        const texts = (value: unknown, what: string): string[] => {
            if (!Array.isArray(value)) {
                throw fail(`${what} must be a list`);
            }

            return value.map(v => text(v, what));
        };

        if (!draft || typeof draft !== 'object') {
            throw fail('the layout must be an object');
        }

        const stages = list(draft.stages, 'stages').map(s => ({ id: text(s.id, 'a stage\'s "id"'), name: text(s.name, `stage "${s.id}": "name"`) }));
        const centers = list(draft.centers, 'centers').map((c): ICenter => {
            const id = text(c.id, 'a center\'s "id"');
            const clinics = c.clinics === undefined ? [] : list(c.clinics, `center "${id}": "clinics"`);
            const pathways = c.pathways === undefined ? [] : list(c.pathways, `center "${id}": "pathways"`);

            return {
                id,
                ...optionalText(c.name, 'name'),
                ...optionalText(c.pathway, 'pathway'),
                ...clinics.length ? {
                    clinics: clinics.map(k => ({
                        id: text(k.id, 'a clinic\'s "id"'),
                        ...optionalText(k.name, 'name'),
                        ...k.hisCodes === undefined ? {} : { hisCodes: texts(k.hisCodes, `clinic "${k.id}": "hisCodes"`) },
                        ...optionalText(k.pathway, 'pathway')
                    }))
                } : {},
                ...pathways.length ? {
                    pathways: pathways.map(p => ({
                        id: text(p.id, 'a pathway\'s "id"'),
                        ...optionalText(p.name, 'name'),
                        stages: list(p.stages, `pathway "${p.id}": "stages"`).map(s => ({
                            ...s.defaultVideo === undefined ? {} : { defaultVideo: text(s.defaultVideo, '"defaultVideo"') },
                            id: text(s.id, 'a pathway stage\'s "id"')
                        }))
                    }))
                } : {},
                stations: list(c.stations, `center "${id}": "stations"`).map(s => ({
                    id: text(s.id, 'a station\'s "id"'),
                    lounge: text(s.lounge, `station "${s.id}": "lounge"`),
                    ...optionalText(s.name, 'name'),
                    stages: texts(s.stages, `station "${s.id}": "stages"`)
                }))
            };
        });
        const questionnaires = loadQuestionnaires(draft.questionnaires, fail);
        const videos = loadVideos(draft.videos, fail);

        return { centers, stages, ...questionnaires?.length ? { questionnaires } : {}, ...videos?.length ? { videos } : {} };
    } catch (error) {
        return { reason: (error as Error).message };
    }
}

/** One part of a layout, as the plan sees it. */
interface IPart extends IPartRef {
    snapshot: ILayoutPartSnapshot;
}

/**
 * Writes a value as JSON with its keys in order, so that two values that hold the same compare as the same text.
 *
 * @param {unknown} value - The value.
 * @returns {string}
 */
function stable(value: unknown): string {
    return JSON.stringify(value, (_key, v: unknown) => v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([ a ], [ b ]) => a < b ? -1 : 1))
        : v);
}

/**
 * Names a part, as a refusal does.
 *
 * @param {IPartRef} part - The part, with or without its snapshot.
 * @returns {IPartRef}
 */
function refOf({ id, kind, name, scope }: IPartRef): IPartRef {
    return { id, kind, ...name === undefined ? {} : { name }, ...scope ? { scope } : {} };
}

const keyOf = (part: Pick<IPartRef, 'id' | 'kind' | 'scope'>) => `${part.kind}:${part.scope ? `${part.scope}/` : ''}${part.id}`;

/**
 * Lists the live parts of a layout.
 *
 * @param {ILayout} layout - The layout.
 * @returns {Map<string, IPart>} By key.
 */
function partsOf(layout: ILayout): Map<string, IPart> {
    const parts = new Map<string, IPart>();

    for (const part of storedLayoutOf(layout, 0).parts) {
        const ref: IPartRef = { id: part.id, kind: part.kind, ...part.name === undefined ? {} : { name: part.name }, ...part.scope ? { scope: part.scope } : {} };

        parts.set(keyOf(ref), { ...ref, snapshot: { data: JSON.parse(part.data), ...part.name === undefined ? {} : { name: part.name } } });
    }

    return parts;
}

/** Whether two kinds of part share their ids across centers: only pathways, which every center has a `default` of, do not. */
const globalId = (kind: LayoutPartKind) => kind !== 'pathway';

/**
 * Finds what is in use among the parts a draft removes.
 *
 * @param {ILayout} before - The layout now.
 * @param {ILayout} after - The draft.
 * @param {ILayoutUsage} usage - What is in use.
 * @returns {Promise<SaveRefusal[]>}
 */
async function inUse(before: ILayout, after: ILayout, usage: ILayoutUsage): Promise<SaveRefusal[]> {
    const was = partsOf(before);
    const will = partsOf(after);
    const open = usage.encounters.filter(e => e.stage !== 'done');
    const firstCenter = before.centers[0]?.id;
    const centerOf = (e: IEncounter) => e.center ?? firstCenter;
    const refusals: SaveRefusal[] = [];
    const nameOf = (part: IPartRef) => part.name ?? part.id;
    const roleNames = (pick: (role: ICoordinatorRole) => boolean) => usage.roles.filter(pick).map(r => r.name);
    let rooms: readonly IRoom[] | undefined;

    for (const [ key, part ] of was) {
        if (will.has(key)) {
            continue;
        }

        const users: IUser[] = [];
        const encounters = (matches: (e: IEncounter) => boolean, stage?: string) => {
            const count = open.filter(matches).length;

            if (count) {
                users.push({ count, kind: 'encounters', ...stage === undefined ? {} : { stage } });
            }
        };
        const roles = (pick: (role: ICoordinatorRole) => boolean) => {
            const names = roleNames(pick);

            if (names.length) {
                users.push({ kind: 'roles', names });
            }
        };
        const centerGone = part.scope !== undefined && !will.has(`center:${part.scope}`);

        switch (part.kind) {
        case 'center':
            encounters(e => centerOf(e) === part.id);
            roles(r => r.viewing.centers.includes(part.id) || r.acting.centers.includes(part.id));
            break;
        case 'clinic':
            if (!centerGone) {
                encounters(e => e.clinic === part.id);
            }
            break;
        case 'pathway':
            if (!centerGone) {
                encounters(e => centerOf(e) === part.scope && e.pathway === part.id);
            }
            break;
        case 'stage': {
            encounters(e => e.stage === part.id);
            roles(r => r.viewing.stages.includes(part.id) || r.acting.stages.includes(part.id));

            const names = [ ...will.values() ].filter(p => p.kind === 'pathway'
                && (p.snapshot.data as { stages: { id: string; }[]; }).stages.some(s => s.id === part.id))
                .map(p => `${p.scope ?? ''}/${nameOf(p)}`);

            if (names.length) {
                users.push({ kind: 'pathways', names });
            }
            break;
        }
        case 'station': {
            rooms ??= await usage.rooms();

            const count = rooms.flatMap(r => r.occupants).filter(o => o.role === 'staff' && o.station === part.id).length;

            if (count) {
                users.push({ count, kind: 'staff' });
            }
            break;
        }
        case 'video': {
            const playing = usage.playing.filter(p => p.video === part.id).length;
            const defaults = [ ...will.values() ].filter(p => p.kind === 'pathway'
                && (p.snapshot.data as { stages: { defaultVideo?: string; }[]; }).stages.some(s => s.defaultVideo === part.id))
                .map(p => `${p.scope ?? ''}/${nameOf(p)}`);

            if (playing) {
                users.push({ count: playing, kind: 'video_playing' });
            }
            if (defaults.length) {
                users.push({ kind: 'default_video', names: defaults });
            }
            if (open.some(e => Object.values(e.videos ?? {}).includes(part.id))) {
                users.push({ count: open.filter(e => Object.values(e.videos ?? {}).includes(part.id)).length, kind: 'encounters' });
            }
            break;
        }
        case 'questionnaire': {
            const count = open.filter(e => e.questionnaires?.some(q => q.questionnaire === part.id && !q.answeredAt && !q.closedAt)).length;

            if (count) {
                users.push({ count, kind: 'questionnaires_sent' });
            }
            break;
        }
        }
        if (users.length) {
            refusals.push({ code: 'in_use', part: refOf(part), reason: `${part.kind} "${nameOf(part)}" is in use`, users });
        }
    }

    // A stage taken out of a pathway that stays, while encounters of that pathway are in it.
    for (const [ key, part ] of was) {
        const next = will.get(key);

        if (part.kind !== 'pathway' || !next) {
            continue;
        }

        const stagesOf = (p: IPart) => (p.snapshot.data as { stages: { id: string; }[]; }).stages.map(s => s.id);
        const kept = new Set(stagesOf(next));

        for (const stage of stagesOf(part).filter(s => !kept.has(s) && will.has(`stage:${s}`))) {
            const count = open.filter(e => centerOf(e) === part.scope && e.pathway === part.id && e.stage === stage).length;

            if (count) {
                refusals.push({
                    code: 'in_use',
                    part: refOf(part),
                    reason: `${count} open encounter${count === 1 ? '' : 's'} of pathway "${nameOf(part)}" are in the stage "${stage}"`,
                    users: [ { count, kind: 'encounters', stage } ]
                });
            }
        }
    }

    return refusals;
}

/**
 * Checks the rules of a save that the layout check does not hold: ids that are never reused, ids that are well formed
 * when new, a lounge that stays, a `default` pathway that is kept, and HIS codes.
 *
 * @param {ILayout} before - The layout now.
 * @param {ILayoutPart[]} stored - The parts the database holds, removed ones included.
 * @param {ILayout} after - The draft.
 * @returns {SaveRefusal|undefined}
 */
function savedRules(before: ILayout, stored: ILayoutPart[], after: ILayout): SaveRefusal | undefined {
    const was = partsOf(before);
    const will = partsOf(after);
    const rule = (name: string, reason: string, part?: IPartRef): SaveRefusal => ({ code: 'rule', reason, rule: name, ...part ? { part } : {} });
    const taken = (part: IPartRef) => stored.some(s => s.kind === part.kind && s.id === part.id && s.removed
        && (!globalId(part.kind) ? s.scope === (part.scope ?? '') : true))
        || [ ...was.values() ].some(w => w.kind === part.kind && w.id === part.id && !will.has(keyOf(w))
            && (!globalId(part.kind) ? w.scope === part.scope : true));

    for (const [ key, part ] of will) {
        if (was.has(key)) {
            continue;
        }
        if (!NEW_ID.test(part.id)) {
            return rule('bad_id', `the id "${part.id}" of a new ${part.kind} may hold letters, digits, dots, dashes and underscores only, up to 64`, part);
        }
        if (taken(part)) {
            return rule('id_reused', `the id "${part.id}" was a ${part.kind}'s that is removed, and an id is never used again`, part);
        }
    }

    for (const center of after.centers) {
        const wasDefault = before.centers.find(c => c.id === center.id)?.pathways?.some(p => p.id === DEFAULT_PATHWAY_ID);
        const isNew = !before.centers.some(c => c.id === center.id);

        if ((wasDefault || isNew) && !center.pathways?.some(p => p.id === DEFAULT_PATHWAY_ID)) {
            return rule('default_pathway_kept', `center "${center.id}" must keep its pathway "${DEFAULT_PATHWAY_ID}"`, { id: center.id, kind: 'center' });
        }
        for (const clinic of center.clinics ?? []) {
            const codes = clinic.hisCodes ?? [];

            if (codes.length > MAX_HIS_CODES || codes.some(c => !HIS_CODE.test(c))) {
                return rule('hiscode_format', `clinic "${clinic.id}" needs HIS codes of one to three letters or digits, at most ${MAX_HIS_CODES}`,
                    { id: clinic.id, kind: 'clinic', scope: center.id });
            }
        }
        for (const station of center.stations) {
            const old = before.centers.flatMap(c => c.stations).find(s => s.id === station.id);

            if (old && old.lounge !== station.lounge) {
                return rule('lounge_fixed', `the lounge of station "${station.id}" is fixed once made`, { id: station.id, kind: 'station', scope: center.id });
            }
        }
    }

    return undefined;
}

/** What a save does, once it is clear. */
export interface ISavePlan {
    audit: IAuditEntry[];
    layout: ILayout;
    stored: IStoredLayout;
}

/**
 * Plans a save: checks the draft and what it removes, then makes the rows to write and the audit entries.
 *
 * @param {Object} options - Options.
 * @param {ILayout} options.draft - The draft, as `parseDraft` read it.
 * @param {string} options.issuer - The administrator.
 * @param {IStoredLayout} options.stored - What the database holds now.
 * @param {ILayoutUsage} options.usage - What is in use.
 * @param {Date} options.at - When.
 * @returns {Promise<ISavePlan|{refusals: SaveRefusal[]}>}
 */
export async function planSave({ at, draft, issuer, stored, usage }: {
    at: Date;
    draft: ILayout;
    issuer: string;
    stored: IStoredLayout;
    usage: ILayoutUsage;
}): Promise<ISavePlan | { refusals: SaveRefusal[]; }> {
    const before = layoutOfStored(stored);
    const used = await inUse(before, draft, usage);

    if (used.length) {
        return { refusals: used };
    }

    const refusal = checkLayout(draft);

    if (refusal) {
        return { refusals: [ { code: 'rule', reason: refusal.reason, rule: refusal.rule } ] };
    }

    const extra = savedRules(before, stored.parts, draft);

    if (extra) {
        return { refusals: [ extra ] };
    }

    const version = stored.version + 1;
    const next = storedLayoutOf(draft, version, stored.parts, { at, by: issuer });
    const was = partsOf(before);
    const will = partsOf(draft);
    const audit: IAuditEntry[] = [];
    const entry = (action: 'add' | 'change' | 'remove', target: string, b: IPart | undefined, a: IPart | undefined) => audit.push(layoutChangeEntry({
        action, after: a?.snapshot ?? null, at, before: b?.snapshot ?? null, issuer, target, version
    }));

    for (const [ key, part ] of will) {
        const old = was.get(key);

        if (!old) {
            entry('add', key, undefined, part);
        } else if (stable(old.snapshot) !== stable(part.snapshot)) {
            entry('change', key, old, part);
        }
    }
    for (const [ key, part ] of was) {
        if (!will.has(key)) {
            entry('remove', key, part, undefined);
        }
    }

    return { audit, layout: draft, stored: next };
}
