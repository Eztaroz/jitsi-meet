/**
 * How the layout is kept in the database (ADR 0029): one row per part, each with its fixed id, its name, and, once it is
 * removed, when and by whom; and one version number for the whole layout. A removed part is kept and its id is never
 * used again, so that closed encounters, the audit log and surveys still name it.
 */
import type { IQuestionnaire } from './questionnaires.ts';
import type { ICenter, IClinic, ILayout, IPathway, IStation } from './rooms.ts';

export type LayoutPartKind = 'center' | 'clinic' | 'pathway' | 'questionnaire' | 'stage' | 'station' | 'video';

/** One part of the layout as the database keeps it. */
export interface ILayoutPart {

    /** What the part holds beside its id and name, as JSON text. */
    data: string;

    /** The part's fixed id: unique among the parts of its kind and scope, removed ones included. */
    id: string;
    kind: LayoutPartKind;
    name?: string;

    /** Its place among the parts of its kind and scope. */
    position: number;

    /** When and by whom the part was removed; unset while it is in the layout. */
    removed?: { at: Date; by: string; };

    /** The id of the center a clinic, a pathway or a station belongs to; empty for every other part. */
    scope: string;
}

/** The whole layout as the database keeps it. */
export interface IStoredLayout {
    parts: ILayoutPart[];

    /** Grows with each save; 0 for a database that holds no layout. */
    version: number;
}

/** A database that holds no layout. */
export const NO_LAYOUT: IStoredLayout = { parts: [], version: 0 };

/**
 * Whether a database holds a layout: it has been saved once, or it has parts.
 *
 * @param {IStoredLayout} stored - What the database holds.
 * @returns {boolean}
 */
export function holdsLayout(stored: IStoredLayout): boolean {
    return stored.version > 0 || stored.parts.length > 0;
}

const keyOf = (part: Pick<ILayoutPart, 'id' | 'kind' | 'scope'>) => JSON.stringify([ part.kind, part.scope, part.id ]);

/**
 * Makes the rows of a layout. The parts of the layout are live; the removed parts the database already held stay, and
 * a live part may not take the id of one of them.
 *
 * @param {ILayout} layout - The layout to keep.
 * @param {number} version - Its version number.
 * @param {ILayoutPart[]} [previous] - The parts the database held before; the removed ones are carried over.
 * @param {Object} [removal] - When and by whom a save is made: the live parts of `previous` that the layout no longer has
 * are kept as removed by them. Without it they are dropped, as when a database is copied.
 * @returns {IStoredLayout}
 * @throws {Error} When a part of the layout has the id of a removed part.
 */
export function storedLayoutOf(layout: ILayout, version: number, previous: ILayoutPart[] = [],
        removal?: { at: Date; by: string; }): IStoredLayout {
    const parts: ILayoutPart[] = [];
    const add = (kind: LayoutPartKind, scope: string, id: string, position: number, name: string | undefined, data: object) => {
        parts.push({ data: JSON.stringify(data), id, kind, ...name === undefined ? {} : { name }, position, scope });
    };

    layout.stages.forEach((s, i) => add('stage', '', s.id, i, s.name, {}));
    layout.centers.forEach((center, i) => {
        add('center', '', center.id, i, center.name, center.pathway === undefined ? {} : { pathway: center.pathway });
        (center.clinics ?? []).forEach((c, j) => add('clinic', center.id, c.id, j, c.name, {
            ...c.hisCodes === undefined ? {} : { hisCodes: c.hisCodes },
            ...c.pathway === undefined ? {} : { pathway: c.pathway }
        }));
        (center.pathways ?? []).forEach((p, j) => add('pathway', center.id, p.id, j, p.name, { stages: p.stages }));
        center.stations.forEach((s, j) => add('station', center.id, s.id, j, s.name, { lounge: s.lounge, stages: s.stages }));
    });
    (layout.questionnaires ?? []).forEach((q, i) => add('questionnaire', '', q.id, i, q.title, { questions: q.questions }));
    (layout.videos ?? []).forEach((v, i) => add('video', '', v.id, i, v.title, { file: v.file }));

    const live = new Set(parts.map(keyOf));

    for (const part of previous) {
        if (!part.removed) {
            if (removal && !live.has(keyOf(part))) {
                parts.push({ ...part, removed: removal });
            }
            continue;
        }
        if (live.has(keyOf(part))) {
            throw new Error(`the id "${part.id}" of a ${part.kind} is a removed one's and is never used again`);
        }
        parts.push(part);
    }

    return { parts, version };
}

/**
 * Reads the layout the live parts make; removed parts are not in it.
 *
 * @param {IStoredLayout} stored - What the database holds.
 * @returns {ILayout} An empty layout for a database that holds none.
 */
export function layoutOfStored(stored: IStoredLayout): ILayout {
    const live = stored.parts.filter(p => !p.removed).sort((a, b) => a.position - b.position);
    const of = (kind: LayoutPartKind, scope?: string) => live.filter(p => p.kind === kind && (scope === undefined || p.scope === scope));
    const data = (part: ILayoutPart) => JSON.parse(part.data) as Record<string, unknown>;
    const named = (part: ILayoutPart) => part.name === undefined ? {} : { name: part.name };

    const centers = of('center').map((part): ICenter => {
        const clinics = of('clinic', part.id).map((c): IClinic => ({ id: c.id, ...named(c), ...data(c) }));
        const pathways = of('pathway', part.id).map((p): IPathway => ({ id: p.id, ...named(p), ...data(p) as { stages: IPathway['stages']; } }));

        return {
            id: part.id,
            ...named(part),
            ...data(part),
            ...clinics.length ? { clinics } : {},
            ...pathways.length ? { pathways } : {},
            stations: of('station', part.id).map((s): IStation => ({ id: s.id, ...named(s), ...data(s) as { lounge: string; stages: string[]; } }))
        };
    });
    const questionnaires = of('questionnaire').map((q): IQuestionnaire => ({
        id: q.id, title: q.name ?? '', ...data(q) as { questions: IQuestionnaire['questions']; }
    }));
    const videos = of('video').map(v => ({ file: (data(v) as { file: string; }).file, id: v.id, title: v.name ?? '' }));

    return {
        centers,
        stages: of('stage').map(s => ({ id: s.id, name: s.name ?? s.id })),
        ...questionnaires.length ? { questionnaires } : {},
        ...videos.length ? { videos } : {}
    };
}
