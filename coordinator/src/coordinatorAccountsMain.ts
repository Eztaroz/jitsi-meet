/**
 * The command that keeps the list of who may sign in to the coordinator screen through AuthMedPSU (ADR 0022):
 *
 *   node src/coordinatorAccountsMain.ts add <staff id> [<name>]
 *   node src/coordinatorAccountsMain.ts remove <staff id>
 *   node src/coordinatorAccountsMain.ts admin <staff id>
 *   node src/coordinatorAccountsMain.ts unadmin <staff id>
 *   node src/coordinatorAccountsMain.ts list
 *
 * Run it where the service's database settings are, for example in its container:
 * `docker exec <the coordinator container> node --disable-warning=ExperimentalWarning src/coordinatorAccountsMain.ts list`.
 * It writes to the same database as the running service, MariaDB when `COORDINATOR_MARIADB_HOST` is set and the SQLite
 * file in `COORDINATOR_DATA_DIR` otherwise; a removal, or taking the administrator flag away, takes effect at the next
 * request. Its changes go to the audit log, named as the command line.
 */
import { mariaDbConfig } from './config.ts';
import { runCoordinatorAccounts } from './coordinatorAccounts.ts';
import { MariaDbStore } from './mariadbStore.ts';
import { type IStore, Store } from './store.ts';

let store: IStore | undefined;

try {
    store = process.env.COORDINATOR_MARIADB_HOST?.trim()
        ? new MariaDbStore(mariaDbConfig(process.env))
        : new Store(process.env.COORDINATOR_DATA_DIR?.trim() || '/var/lib/coordinator');

    const { ok, text } = runCoordinatorAccounts(store, process.argv.slice(2));

    (ok ? process.stdout : process.stderr).write(text);
    process.exitCode = ok ? 0 : 1;
} catch (error) {
    process.stderr.write(`Nothing was changed: ${(error as Error).message}\n`);
    process.exitCode = 1;
} finally {
    store?.close();
}
