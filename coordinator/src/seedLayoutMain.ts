/**
 * The one-off command that moves the layout from the rooms file into the coordinator's database (ADR 0029):
 *
 *   node src/seedLayoutMain.ts [<rooms file>]
 *
 * The rooms file is the argument, or `COORDINATOR_ROOMS_FILE` where it is still set. It builds the stage catalog from
 * the stages the file names (the first name wins where one id has two, and it says so), writes the built-in `default`
 * pathway, and audits the seeding. It refuses a database that already holds a layout (exit status 3), and changes
 * nothing then.
 *
 * Run it where the service's database settings are, with the service's stack: seed, then remove `COORDINATOR_ROOMS_FILE`
 * from the stack in the same deploy, because the service refuses to start while it is set.
 */
import { mariaDbConfig } from './config.ts';
import { MariaDbStore } from './mariadbStore.ts';
import { LayoutAlreadySeededError, seedLayoutFromFile } from './seedLayout.ts';
import { type IStore, Store } from './store.ts';

const file = process.argv[2] || process.env.COORDINATOR_ROOMS_FILE?.trim();
let store: IStore | undefined;

try {
    if (!file) {
        throw new Error('name the rooms file: node src/seedLayoutMain.ts <rooms file>');
    }
    store = process.env.COORDINATOR_MARIADB_HOST?.trim()
        ? new MariaDbStore(mariaDbConfig(process.env))
        : new Store(process.env.COORDINATOR_DATA_DIR?.trim() || '/var/lib/coordinator');

    const seeded = seedLayoutFromFile(store, file);

    for (const clash of seeded.clashes) {
        process.stdout.write(`The stage "${clash.stage}" has two names; "${clash.kept}" is kept, "${clash.ignored}" (${clash.where}) is not.\n`);
    }
    process.stdout.write(`Seeded ${seeded.centers} center(s), ${seeded.stations} station(s) and ${seeded.stages} stage(s) from ${file} `
        + `as version ${seeded.version}. Remove COORDINATOR_ROOMS_FILE from the stack in the same deploy.\n`);
} catch (error) {
    process.stderr.write(`Nothing was changed: ${(error as Error).message}\n`);
    process.exitCode = error instanceof LayoutAlreadySeededError ? 3 : 1;
} finally {
    store?.close();
}
