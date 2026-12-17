/**
 * Starts a coordinator service over a layout the test seeds in code: the service reads its layout from the store's
 * database (ADR 0029), so the test writes it there first, as the seeding command does from the rooms file.
 */
import { CoordinatorService } from '../src/coordinatorService.ts';
import { type ILayoutSource, buildLayout } from '../src/layout.ts';
import { storedLayoutOf } from '../src/layoutStorage.ts';

export type ServiceOptions = ConstructorParameters<typeof CoordinatorService>[0] & { layout: ILayoutSource; };

/**
 * Seeds the layout in the options' store, replacing any it holds, and starts a service over it.
 *
 * @param {ServiceOptions} options - The service's options, and the layout to seed.
 * @returns {CoordinatorService}
 */
export function newCoordinatorService({ layout, ...options }: ServiceOptions): CoordinatorService {
    const held = options.store.layout();

    options.store.saveLayout(storedLayoutOf(buildLayout(layout), held.version + 1, held.parts));

    return new CoordinatorService(options);
}
