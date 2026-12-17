/**
 * How the API describes an encounter, for the hospital system and for the coordinator screen.
 */
import type { CoordinatorService } from './coordinatorService.ts';
import { HttpError } from './http.ts';

/**
 * Describes an encounter for the API; the HN is only in what is read, never in the id. A stage of the history is
 * named by the pathway, or by its id when the configuration no longer has it.
 *
 * @param {CoordinatorService} service - The coordinator service.
 * @param {string} id - The encounter's id.
 * @returns {Object}
 */
export function encounterBody(service: CoordinatorService, id: string) {
    const e = service.describeEncounter(id);

    if (!e) {
        throw new HttpError(404, 'no such encounter');
    }

    return {
        center: e.center,
        clinic: e.clinic,
        doctor: e.doctor,
        doneBy: e.doneBy,
        history: e.history,
        hn: e.hn,
        id: e.id,
        nhso: e.stage === 'done' ? undefined : service.nhsoStatuses()[e.id],
        pathway: e.pathway,
        stage: e.stage,
        stageName: e.stageName,
        stageStartedAt: e.stageStartedAt,
        startedAt: e.startedAt,
        unfinished: e.unfinished,
        visitNumber: e.visitNumber
    };
}
