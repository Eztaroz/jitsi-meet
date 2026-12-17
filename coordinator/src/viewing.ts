/**
 * What a coordinator role sees (ADR 0030): Viewing is a list of centers times a list of stage ids. An encounter is
 * covered when its center, through its clinic, and its current stage are both listed; an outstanding appointment has no
 * stage and follows its center alone.
 */
import type { ICoordinatorRole } from './roles.ts';
import type { ICenter, ILayout, IStation } from './rooms.ts';

/** What a role's Viewing says of a layout, asked one question at a time. */
export class Viewing {
    private readonly _centers: Set<string>;
    private readonly _stages: Set<string>;
    private readonly _layout: Pick<ILayout, 'centers'>;

    /**
     * Creates a view.
     *
     * @param {ICoordinatorRole} role - The role.
     * @param {ILayout} layout - The layout now.
     */
    constructor(role: Pick<ICoordinatorRole, 'viewing'>, layout: Pick<ILayout, 'centers'>) {
        this._centers = new Set(role.viewing.centers);
        this._stages = new Set(role.viewing.stages);
        this._layout = layout;
    }

    /**
     * The center of an encounter or an appointment: the one it names, else its clinic's, else, when it names neither,
     * the layout's first, as starting an encounter and saving the layout take it. Otherwise it would be in no one's
     * Viewing.
     *
     * @param {Object} where - What it names.
     * @returns {string|undefined}
     */
    centerOf({ center, clinic }: { center?: string; clinic?: string; }): string | undefined {
        if (center !== undefined) {
            return center;
        }

        return clinic === undefined
            ? this._layout.centers[0]?.id
            : this._layout.centers.find(c => c.clinics?.some(k => k.id === clinic))?.id;
    }

    /**
     * Whether a center is in Viewing.
     *
     * @param {string|undefined} center - The center's id.
     * @returns {boolean}
     */
    seesCenter(center: string | undefined): boolean {
        return center !== undefined && this._centers.has(center);
    }

    /**
     * Whether a clinic is in Viewing: that is, whether its center is.
     *
     * @param {string} clinic - The clinic's id.
     * @returns {boolean}
     */
    seesClinic(clinic: string): boolean {
        return this.seesCenter(this.centerOf({ clinic }));
    }

    /**
     * Whether a stage is in Viewing.
     *
     * @param {string} stage - The stage's id.
     * @returns {boolean}
     */
    seesStage(stage: string): boolean {
        return this._stages.has(stage);
    }

    /**
     * Whether the role views a stage in a center.
     *
     * @param {string|undefined} center - The center's id.
     * @param {string} stage - The stage's id.
     * @returns {boolean}
     */
    sees(center: string | undefined, stage: string): boolean {
        return this.seesCenter(center) && this.seesStage(stage);
    }

    /**
     * Whether an encounter is covered.
     *
     * @param {Object} encounter - The encounter.
     * @returns {boolean}
     */
    covers(encounter: { center?: string; clinic?: string; stage: string; }): boolean {
        return this.sees(this.centerOf(encounter), encounter.stage);
    }

    /**
     * The center a station belongs to.
     *
     * @param {string} station - The station's id.
     * @returns {ICenter|undefined}
     */
    private _centerOfStation(station: string): ICenter | undefined {
        return this._layout.centers.find(c => c.stations.some(s => s.id === station));
    }

    /**
     * Whether a station is in Viewing: its center is, and so is a stage it serves.
     *
     * @param {string} station - The station's id.
     * @returns {boolean}
     */
    seesStation(station: string): boolean {
        const center = this._centerOfStation(station);
        const found: IStation | undefined = center?.stations.find(s => s.id === station);

        return Boolean(center && found && this.seesCenter(center.id) && found.stages.some(s => this.seesStage(s)));
    }
}
