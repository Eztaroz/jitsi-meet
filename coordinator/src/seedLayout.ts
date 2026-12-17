/**
 * Seeds the layout in the database from the rooms file, once (ADR 0029): the stage catalog is built from the stages the
 * file names, the built-in `default` pathway is written like any other, and the seeding is audited.
 */
import { layoutSeededEntry } from './audit.ts';
import { loadLayout } from './config.ts';
import type { IStageNameClash } from './layout.ts';
import { checkLayout } from './layout.ts';
import { holdsLayout, storedLayoutOf } from './layoutStorage.ts';
import { DEFAULT_PATHWAY, DEFAULT_PATHWAY_ID } from './pathways.ts';
import type { ILayout } from './rooms.ts';
import type { IStore } from './store.ts';

/** What came of a seeding. */
export interface ISeeded {
    centers: number;
    clashes: IStageNameClash[];
    stages: number;
    stations: number;
    version: number;
}

/** Thrown when the database already holds a layout, which is left as it was. */
export class LayoutAlreadySeededError extends Error {
    constructor() {
        super('the database already holds a layout, which is left as it is');
        this.name = 'LayoutAlreadySeededError';
    }
}

/**
 * Gives every center the built-in default pathway as a pathway of its own, where it has no `default`, so that it is
 * kept in the database like any other.
 *
 * @param {ILayout} layout - The layout built from the file.
 * @returns {ILayout}
 */
export function withDefaultPathways(layout: ILayout): ILayout {
    return {
        ...layout,
        centers: layout.centers.map(center => center.pathways?.some(p => p.id === DEFAULT_PATHWAY_ID)
            ? center
            : { ...center, pathways: [ ...center.pathways ?? [], DEFAULT_PATHWAY ] })
    };
}

/**
 * Seeds the database from the rooms file.
 *
 * @param {IStore} store - The store.
 * @param {string} file - The rooms file.
 * @param {Date} [now] - The time of the seeding.
 * @returns {ISeeded}
 * @throws {LayoutAlreadySeededError} When the database already holds a layout.
 * @throws {Error} When the file is malformed or breaks a rule of the layout.
 */
export function seedLayoutFromFile(store: IStore, file: string, now = new Date()): ISeeded {
    if (holdsLayout(store.layout())) {
        throw new LayoutAlreadySeededError();
    }

    const clashes: IStageNameClash[] = [];
    const layout = withDefaultPathways(loadLayout(file, clashes));
    const refusal = checkLayout(layout);

    if (refusal) {
        throw new Error(refusal.reason);
    }

    const version = 1;
    const stored = storedLayoutOf(layout, version);

    store.saveLayout(stored, [ layoutSeededEntry({ at: now, count: stored.parts.length, version }) ]);

    return {
        centers: layout.centers.length,
        clashes,
        stages: layout.stages.length,
        stations: layout.centers.reduce((n, c) => n + c.stations.length, 0),
        version
    };
}
