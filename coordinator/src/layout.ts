/**
 * The layout the service holds: how it is built from a source that still names stages inside pathways (the rooms
 * file), and the one check of a whole layout, the same for the file at start and for any candidate layout (ADR 0029).
 */
import { log } from './log.ts';
import { DEFAULT_PATHWAY_ID, DEFAULT_STAGES, DONE, EXAMINATION, WAITING, pathwaysOf } from './pathways.ts';
import type { IQuestionnaire } from './questionnaires.ts';
import {
    type ICatalogStage,
    type ICenter,
    type ILayout,
    type IPathway,
    type IPathwayStage,
    type IVideo,
    sameRoom
} from './rooms.ts';

/** A pathway's stage as a source writes it: it may carry the stage's name, which then goes to the catalog. */
export interface IPathwayStageSource extends IPathwayStage {
    name?: string;
}

export interface IPathwaySource extends Omit<IPathway, 'stages'> {
    stages: IPathwayStageSource[];
}

export interface ICenterSource extends Omit<ICenter, 'pathways'> {
    pathways?: IPathwaySource[];
}

/** What a layout is built from: the layout, but a pathway may name its stages, and the catalog may be left out. */
export interface ILayoutSource {
    centers: ICenterSource[];
    questionnaires?: IQuestionnaire[];
    stages?: ICatalogStage[];
    videos?: IVideo[];
}

/** The rules a layout is checked against; each refusal names the one broken. */
export type LayoutRule =
    | 'duplicate_catalog_stage'
    | 'duplicate_center'
    | 'duplicate_hiscode'
    | 'duplicate_lounge'
    | 'duplicate_pathway'
    | 'duplicate_station'
    | 'duplicate_stage_in_pathway'
    | 'duplicate_video'
    | 'pathway_must_end_with_done'
    | 'pathway_must_start_with_waiting'
    | 'pathway_stage_not_in_catalog'
    | 'station_stages'
    | 'unknown_default_video'
    | 'unknown_pathway';

/** One stage id the sources name two ways: the first name wins. */
export interface IStageNameClash {
    ignored: string;
    kept: string;
    stage: string;
    where: string;
}

export interface ILayoutRefusal {

    /** The reason, in the words the rooms file's error uses. */
    reason: string;
    rule: LayoutRule;
}

/**
 * Builds the layout the service holds from a source. The stage catalog is the source's own, then the stages its
 * pathways name, then those of the built-in default pathway where a center uses it; where one id has two names, the
 * first wins and the clash is logged.
 *
 * @param {ILayoutSource} source - The rooms file's content, or a layout.
 * @param {IStageNameClash[]} [clashes] - Where to add each clash of names, besides logging it.
 * @returns {ILayout}
 */
export function buildLayout(source: ILayoutSource, clashes?: IStageNameClash[]): ILayout {
    const catalog = new Map<string, string>();
    const offer = (id: string, name: string, where: string) => {
        const kept = catalog.get(id);

        if (kept === undefined) {
            catalog.set(id, name);
        } else if (kept !== name) {
            log.warn('a stage id has two names: the first is kept', { ignored: name, kept, stage: id, where });
            clashes?.push({ ignored: name, kept, stage: id, where });
        }
    };

    for (const stage of source.stages ?? []) {
        offer(stage.id, stage.name, 'catalog');
    }

    const centers = source.centers.map(center => {
        if (!center.pathways) {
            return center as ICenter;
        }

        const pathways = center.pathways.map(pathway => {
            for (const stage of pathway.stages) {
                if (stage.name !== undefined) {
                    offer(stage.id, stage.name, `center ${center.id}, pathway ${pathway.id}`);
                }
            }

            return {
                ...pathway,
                stages: pathway.stages.map(({ defaultVideo, id }) => ({ id, ...defaultVideo === undefined ? {} : { defaultVideo } }))
            };
        });

        return { ...center, pathways };
    });

    // The built-in default pathway serves every center that has no `default` of its own.
    if (!source.centers.length || source.centers.some(c => !c.pathways?.some(p => p.id === DEFAULT_PATHWAY_ID))) {
        for (const { id, name } of DEFAULT_STAGES) {
            if (!catalog.has(id)) {
                catalog.set(id, name);
            }
        }
    }

    return {
        centers,
        stages: [ ...catalog ].map(([ id, name ]) => ({ id, name })),
        ...source.questionnaires ? { questionnaires: source.questionnaires } : {},
        ...source.videos ? { videos: source.videos } : {}
    };
}

/**
 * Checks the stages a station serves.
 *
 * @param {string[]} stages - The station's stages.
 * @param {string[]} servable - The stages of the center's pathways other than waiting and done.
 * @returns {string|undefined} Why not; undefined when it is fine.
 */
function stationRefusal(stages: string[], servable: string[]): string | undefined {
    const choices = `stages of the center's pathways other than "${WAITING}" and "${DONE}" (${servable.join(', ')})`;

    if (!Array.isArray(stages) || !stages.length) {
        return `needs a "stage", or "stages" as a list of at least one: the ${choices}`;
    }
    for (const stage of stages) {
        if (typeof stage !== 'string' || !servable.includes(stage)) {
            return `has the stage ${JSON.stringify(stage)}, which is not one of the ${choices}`;
        }
    }
    if (new Set(stages).size !== stages.length) {
        return 'names a stage twice in "stages"';
    }
    if (stages.length > 1 && stages.includes(EXAMINATION)) {
        return `combines "${EXAMINATION}" with other stages: its queue is per doctor, so a station serves it alone `
            + '(ADR 0018)';
    }

    return undefined;
}

/**
 * Checks a whole layout against the rules the rooms file has always been checked with, and that a stage catalog and
 * a layout in memory share: each center's pathways start with `waiting`, end with `done` and name a stage once, each
 * in the catalog; a clinic's HIS code is in one clinic; a clinic or center follows a pathway of the center; a station
 * serves stages of its center's pathways, `examination` alone, and has an id and a lounge of its own; a video has an
 * id of its own and a default video exists.
 *
 * @param {ILayout} layout - The layout, as loaded or as a candidate.
 * @returns {ILayoutRefusal|undefined} The rule it breaks, first found; undefined when it keeps them all.
 */
export function checkLayout(layout: ILayout): ILayoutRefusal | undefined {
    const refuse = (rule: LayoutRule, reason: string): ILayoutRefusal => ({ reason, rule });
    const catalog = new Set<string>();

    for (const stage of layout.stages) {
        if (catalog.has(stage.id)) {
            return refuse('duplicate_catalog_stage', `the stage "${stage.id}" is in the stage catalog twice`);
        }
        catalog.add(stage.id);
    }

    const centerIds = new Set<string>();
    const stationIds = new Set<string>();
    const lounges: string[] = [];

    // A HIS clinic code says which clinic an appointment's encounter is at, so it may name one clinic only (ADR 0019).
    const hisCodes = new Set<string>();

    for (const center of layout.centers) {
        if (centerIds.has(center.id)) {
            return refuse('duplicate_center', `two centers are "${center.id}"`);
        }
        centerIds.add(center.id);

        const pathwayIds = new Set<string>();

        for (const p of center.pathways ?? []) {
            if (pathwayIds.has(p.id)) {
                return refuse('duplicate_pathway', `two pathways are "${p.id}"`);
            }
            pathwayIds.add(p.id);

            if (p.stages[0]?.id !== WAITING) {
                return refuse('pathway_must_start_with_waiting', `pathway "${p.id}" must start with the stage "${WAITING}"`);
            }
            if (p.stages.length < 2 || p.stages.at(-1)?.id !== DONE) {
                return refuse('pathway_must_end_with_done', `pathway "${p.id}" must end with the stage "${DONE}"`);
            }

            const seen = new Set<string>();

            for (const s of p.stages) {
                if (seen.has(s.id)) {
                    return refuse('duplicate_stage_in_pathway', `pathway "${p.id}" has the stage "${s.id}" twice`);
                }
                seen.add(s.id);
                if (!catalog.has(s.id)) {
                    return refuse('pathway_stage_not_in_catalog',
                        `stage "${s.id}" of pathway "${p.id}" is not in the stage catalog`);
                }
            }
        }

        const offered = pathwaysOf(center);

        for (const clinic of center.clinics ?? []) {
            for (const code of clinic.hisCodes ?? []) {
                if (hisCodes.has(code)) {
                    return refuse('duplicate_hiscode', `the HIS clinic code "${code}" is in two clinics`);
                }
                hisCodes.add(code);
            }
        }
        for (const [ what, id ] of [ [ `center "${center.id}"`, center.pathway ],
            ...(center.clinics ?? []).map(c => [ `clinic "${c.id}"`, c.pathway ]) ]) {
            if (id !== undefined && !offered.some(p => p.id === id)) {
                return refuse('unknown_pathway',
                    `${what} follows the pathway "${id}", which is not in the center's "pathways"`);
            }
        }

        const servable = [ ...new Set(offered.flatMap(p => p.stages.map(s => s.id))) ].filter(k => k !== WAITING && k !== DONE);

        for (const station of center.stations) {
            const why = stationRefusal(station.stages, servable);

            if (why) {
                return refuse('station_stages', `station "${station.id}" ${why}`);
            }
            if (stationIds.has(station.id)) {
                return refuse('duplicate_station', `two stations are "${station.id}"`);
            }
            if (lounges.some(l => sameRoom(l, station.lounge))) {
                return refuse('duplicate_lounge', `two stations have the lounge "${station.lounge}"`);
            }
            stationIds.add(station.id);
            lounges.push(station.lounge);
        }
    }

    const videoIds = new Set<string>();

    for (const video of layout.videos ?? []) {
        if (videoIds.has(video.id)) {
            return refuse('duplicate_video', `two videos are "${video.id}"`);
        }
        videoIds.add(video.id);
    }
    for (const center of layout.centers) {
        for (const pathway of center.pathways ?? []) {
            for (const stage of pathway.stages) {
                if (stage.defaultVideo !== undefined && !videoIds.has(stage.defaultVideo)) {
                    return refuse('unknown_default_video', `stage "${stage.id}" of pathway "${pathway.id}" has the default `
                        + `video "${stage.defaultVideo}", which is not in the "videos" catalogue`);
                }
            }
        }
    }

    return undefined;
}
