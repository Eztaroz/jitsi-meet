// The admin page's script (ADR 0030). TypeScript, like the screen's: the service strips its types once and serves it as
// JavaScript, so there is no build step. Its text is Thai, by design (CLAUDE.md).
(() => {
    const TOKEN_KEY = 'coordinator-token';

    /** What the History tab keeps of an audit entry of an account or of a role. */
    interface IHistoryEntry {
        action: 'add' | 'admin' | 'create' | 'delete' | 'grant' | 'remove' | 'revoke' | 'unadmin' | 'update';
        after: IAccountState | IRoleState | null;
        at: string;
        before: IAccountState | IRoleState | null;
        kind: 'account' | 'role_change';
        target: string;
        who: string;
    }

    /** A list of centers times a list of stage ids. */
    interface IScope {
        centers: string[];
        stages: string[];
    }

    /** A role as the Roles tab reads it. */
    interface IRole {
        acting: IScope;
        holderCount: number;
        holders: { name: string | null; staffId: string; }[];
        id: string;
        name: string;
        viewing: IScope;
    }

    /** A role an account holds. */
    interface IHeldRole {
        acting: IScope;
        id: string;
        name: string;
        viewing: IScope;
    }

    /** What the layout offers a role. */
    interface IOffered {
        centers: { id: string; name: string; }[];
        stages: { id: string; name: string; }[];
    }

    /** What the audit log keeps of a role. */
    interface IRoleState {
        acting: IScope;
        holders: string[];
        name: string;
        viewing: IScope;
    }

    /** An account as the Accounts tab lists it. */
    interface IAccount {
        administrator: boolean;
        lastChange: { action: IHistoryEntry['action']; at: string; who: string; } | null;
        name: string | null;
        roles: IHeldRole[];
        signedInAt: string | null;
        staffId: string;
    }

    /** An account as its drawer reads it. */
    interface IAccountDetail extends IAccount {
        history: IHistoryEntry[];
        lastAdministrator: boolean;
    }

    interface IAccountState {
        administrator: boolean;
        name?: string;
        roles?: string[];
    }

    /** Why the admin API refuses, in words. */
    const REFUSALS: Record<string, string> = {
        bad_signature: 'เซสชันนี้ใช้ไม่ได้ ให้เข้าสู่ระบบใหม่ที่หน้าจอผู้ประสานงาน',
        expired: 'เซสชันหมดอายุ ให้เข้าสู่ระบบใหม่ที่หน้าจอผู้ประสานงาน',
        malformed: 'เซสชันนี้ใช้ไม่ได้ ให้เข้าสู่ระบบใหม่ที่หน้าจอผู้ประสานงาน',
        not_an_administrator: 'บัญชีนี้ไม่ใช่ผู้ดูแลระบบ หรือสิทธิ์ผู้ดูแลระบบถูกถอนไปแล้ว',
        unsupported_algorithm: 'หน้านี้เปิดได้ด้วยการเข้าสู่ระบบผ่านบัญชีคณะแพทย์ (AuthMedPSU) เท่านั้น'
    };

    /** What each change of an account says it did. */
    const ACTIONS: Record<IHistoryEntry['action'], string> = {
        add: 'เพิ่มบัญชี',
        admin: 'ตั้งเป็นผู้ดูแลระบบ',
        create: 'สร้างบทบาท',
        delete: 'ลบบทบาท',
        grant: 'ให้บทบาทแก่บัญชี',
        remove: 'ลบบัญชี',
        revoke: 'ถอนบทบาทจากบัญชี',
        unadmin: 'ถอนสิทธิ์ผู้ดูแลระบบ',
        update: 'แก้บทบาท'
    };

    /** Why adding, switching or removing an account is refused, in words. */
    const ACCOUNT_REFUSALS: Record<string, string> = {
        account_exists: 'รหัสพนักงานนี้มีบัญชีอยู่แล้ว',
        last_administrator: 'นี่คือผู้ดูแลระบบคนสุดท้าย ต้องมีผู้ดูแลระบบอย่างน้อยหนึ่งคน',
        malformed_staff_id: 'รหัสพนักงานใช้ไม่ได้ ใช้ได้เฉพาะตัวอักษร ตัวเลข จุด ขีดกลาง และขีดล่าง ยาวไม่เกิน 64 ตัว'
    };

    /** Why saving or deleting a role is refused, in words. */
    const ROLE_REFUSALS: Record<string, string> = {
        acting_outside_viewing: 'ทำได้ต้องอยู่ภายในที่เห็นเสมอ',
        empty_role_name: 'ต้องตั้งชื่อบทบาท',
        role_name_taken: 'มีบทบาทชื่อนี้อยู่แล้ว ใช้ชื่ออื่น',
        unknown_account: 'มีบัญชีที่ไม่มีอยู่แล้วในรายชื่อผู้ถือบทบาท โหลดหน้าใหม่แล้วลองอีกครั้ง',
        unknown_center: 'มีศูนย์ที่ไม่มีอยู่ในผังแล้ว โหลดหน้าใหม่แล้วลองอีกครั้ง',
        unknown_stage: 'มีขั้นที่ไม่มีอยู่ในผังแล้ว โหลดหน้าใหม่แล้วลองอีกครั้ง'
    };

    const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

    let timer: ReturnType<typeof setTimeout> | undefined;

    /**
     * Shows that the page cannot be used, and why.
     *
     * @param {string} text - Why.
     * @returns {void}
     */
    function showRefused(text: string): void {
        clearTimeout(timer);
        $('head').hidden = true;
        $('admin').hidden = true;
        $('refused').hidden = false;
        $('refused-text').textContent = text;
    }

    /**
     * Asks the admin API.
     *
     * @param {string} path - The route under `admin/api`.
     * @param {string} method - The method.
     * @param {Object} [payload] - The JSON body.
     * @returns {Promise<Object|undefined>} The status and body, or nothing when the page was shown refused instead.
     */
    async function call(path: string, method = 'GET', payload?: unknown): Promise<{ body: { error?: string; }; status: number; } | undefined> {
        const token = sessionStorage.getItem(TOKEN_KEY);

        if (!token) {
            showRefused('ยังไม่ได้เข้าสู่ระบบ ให้เข้าสู่ระบบที่หน้าจอผู้ประสานงาน แล้วกดปุ่ม "จัดการระบบ"');

            return undefined;
        }

        const response = await fetch(`admin/api${path}`, {
            body: payload === undefined ? undefined : JSON.stringify(payload),
            headers: {
                Authorization: `Bearer ${token}`,
                ...payload === undefined ? {} : { 'Content-Type': 'application/json' }
            },
            method
        });
        const body = await response.json().catch(() => ({})) as { error?: string; };

        if (response.status === 401 || response.status === 403) {
            showRefused(REFUSALS[body.error ?? ''] ?? 'เข้าหน้านี้ไม่ได้');

            return undefined;
        }

        return { body, status: response.status };
    }

    /**
     * Reads from the admin API.
     *
     * @param {string} path - The route under `admin/api`.
     * @returns {Promise<Object|undefined>} The body, or nothing when the page was shown refused instead.
     */
    async function api<T>(path: string): Promise<T | undefined> {
        const result = await call(path);

        if (result && result.status >= 400) {
            throw new Error(`HTTP ${result.status}`);
        }

        return result?.body as T | undefined;
    }

    /**
     * Says what an account was, in a few words.
     *
     * @param {IAccountState|IRoleState|null} state - What it was; nothing when it did not exist.
     * @returns {string}
     */
    function describeState(state: IAccountState | IRoleState | null): string {
        if (!state) {
            return '—';
        }
        if ('viewing' in state) {
            return `${state.name} · เห็น: ${scopeWords(state.viewing)} · ทำได้: ${scopeWords(state.acting)} · `
                + `ถือโดย ${state.holders.length ? state.holders.join(', ') : 'ไม่มี'}`;
        }

        return [
            state.name,
            state.administrator ? 'ผู้ดูแลระบบ' : 'ไม่ใช่ผู้ดูแลระบบ',
            state.roles ? `บทบาท: ${state.roles.length ? state.roles.join(', ') : 'ไม่มี'}` : ''
        ].filter(Boolean).join(' · ');
    }

    /**
     * Makes a cell.
     *
     * @param {string} text - Its text.
     * @param {string} className - Its class.
     * @returns {HTMLTableCellElement}
     */
    function cell(text: string, className = ''): HTMLTableCellElement {
        const td = document.createElement('td');

        td.textContent = text;
        td.className = className;

        return td;
    }

    /**
     * Reads the History from the service and draws it.
     *
     * @returns {Promise<void>}
     */
    async function loadHistory(): Promise<void> {
        $('history-error').hidden = true;
        try {
            const body = await api<{ entries: IHistoryEntry[]; }>('/history');

            if (!body) {
                return;
            }

            const rows = body.entries.map(entry => {
                const tr = document.createElement('tr');

                tr.append(
                    cell(new Date(entry.at).toLocaleString('th-TH'), 'when'),
                    cell(whoName(entry.who), 'who'),
                    cell(`${ACTIONS[entry.action] ?? entry.action} ${entry.kind === 'role_change' ? roleNameOf(entry) : entry.target}`, 'what'),
                    cell(describeState(entry.before), 'state'),
                    cell(describeState(entry.after), 'state')
                );

                return tr;
            });

            $('history-rows').replaceChildren(...rows);
            $('history-table').hidden = rows.length === 0;
            $('history-none').hidden = rows.length > 0;
        } catch {
            $('history-error').hidden = false;
            $('history-error').textContent = 'อ่านประวัติไม่ได้ ลองโหลดใหม่';
        }
    }

    /**
     * Names who made a change.
     *
     * @param {string} who - The issuer.
     * @returns {string}
     */
    function whoName(who: string): string {
        return who === 'command-line' ? 'บรรทัดคำสั่ง' : who;
    }

    /**
     * Names the role an entry of History is about.
     *
     * @param {IHistoryEntry} entry - The entry.
     * @returns {string}
     */
    function roleNameOf(entry: IHistoryEntry): string {
        const state = (entry.after ?? entry.before) as IRoleState | null;

        return state?.name ?? entry.target;
    }

    /**
     * Says what a list of centers times a list of stages covers, in words.
     *
     * @param {IScope} scope - It.
     * @returns {string}
     */
    function scopeWords(scope: IScope): string {
        if (!scope.centers.length || !scope.stages.length) {
            return 'ไม่มี';
        }

        const list = (ids: string[], all: { id: string; name: string; }[], every: string) => ids.length === all.length && all.length
            ? every
            : ids.map(id => all.find(x => x.id === id)?.name ?? id).join(', ');

        return `${list(scope.centers, offered.centers, 'ทุกศูนย์')} · ${list(scope.stages, offered.stages, 'ทุกขั้น')}`;
    }

    let me = '';
    let offered: IOffered = { centers: [], stages: [] };
    let rolesList: IRole[] = [];
    let accounts: IAccount[] = [];
    let openStaffId: string | undefined;

    /**
     * Shows a refusal or a failure in an element.
     *
     * @param {string} id - The element.
     * @param {string|undefined} text - What to say; nothing hides it.
     * @returns {void}
     */
    function say(id: string, text?: string): void {
        $(id).hidden = !text;
        $(id).textContent = text ?? '';
    }

    /**
     * Says when, in a short form; "never" when there is no time.
     *
     * @param {string|null} at - When.
     * @returns {string}
     */
    function when(at: string | null): string {
        return at ? new Date(at).toLocaleString('th-TH') : 'ไม่เคย';
    }

    /**
     * Says what the last change of an account was.
     *
     * @param {IAccount['lastChange']} change - It.
     * @returns {string}
     */
    function describeChange(change: IAccount['lastChange']): string {
        return change ? `${ACTIONS[change.action] ?? change.action} · ${whoName(change.who)} · ${when(change.at)}` : '—';
    }

    /**
     * Draws the table of accounts, narrowed by the search box.
     *
     * @returns {void}
     */
    function drawAccounts(): void {
        const term = ($<HTMLInputElement>('accounts-search').value).trim().toLowerCase();
        const shown = accounts.filter(a => !term || a.staffId.toLowerCase().includes(term)
            || (a.name ?? '').toLowerCase().includes(term));

        $('accounts-rows').replaceChildren(...shown.map(a => {
            const tr = document.createElement('tr');
            const id = cell('', 'id');
            const open = document.createElement('button');
            const admin = cell('');

            tr.dataset.staffId = a.staffId;
            open.type = 'button';
            open.textContent = a.staffId;
            open.addEventListener('click', () => openDrawer(a.staffId));
            id.append(open);
            if (a.administrator) {
                const badge = document.createElement('span');

                badge.className = 'badge';
                badge.textContent = 'ผู้ดูแลระบบ';
                admin.append(badge);
            }
            tr.append(
                id,
                cell(a.name ?? '—'),
                cell(a.roles.length ? a.roles.map(r => r.name).join(', ') : '—', 'muted'),
                admin,
                cell(when(a.signedInAt), 'when'),
                cell(describeChange(a.lastChange), 'state')
            );

            return tr;
        }));
        $('accounts-table').hidden = shown.length === 0;
        $('accounts-none').hidden = shown.length > 0;
    }

    /**
     * Reads the accounts from the service and draws them.
     *
     * @returns {Promise<void>}
     */
    async function loadAccounts(): Promise<void> {
        say('accounts-error');
        try {
            const body = await api<{ accounts: IAccount[]; }>('/accounts');

            if (body) {
                accounts = body.accounts;
                drawAccounts();
            }
        } catch {
            say('accounts-error', 'อ่านรายชื่อบัญชีไม่ได้ ลองโหลดใหม่');
        }
    }

    /**
     * Draws an account's drawer.
     *
     * @param {IAccountDetail} account - The account, as the service read it.
     * @returns {void}
     */
    function drawDrawer(account: IAccountDetail): void {
        const own = account.staffId === me;

        openStaffId = account.staffId;
        $('drawer-title').textContent = account.name ?? account.staffId;
        $('drawer-staff-id').textContent = account.staffId;
        $('drawer-signed-in').textContent = when(account.signedInAt);
        $('drawer-last-change').textContent = describeChange(account.lastChange);
        $<HTMLInputElement>('drawer-admin').checked = account.administrator;
        $<HTMLInputElement>('drawer-admin').disabled = account.lastAdministrator;
        $<HTMLButtonElement>('remove-open').disabled = account.lastAdministrator;
        say('drawer-last-admin', account.lastAdministrator
            ? `${own ? 'คุณเป็น' : 'บัญชีนี้เป็น'}ผู้ดูแลระบบคนสุดท้าย จึงถอนสิทธิ์หรือลบบัญชีไม่ได้ ต้องมีผู้ดูแลระบบอย่างน้อยหนึ่งคน`
            : undefined);
        $('drawer-self-confirm').hidden = true;
        $('remove-confirm').hidden = true;
        drawDrawerRoles(account);
        $('drawer-history').replaceChildren(...account.history.map(h => {
            const li = document.createElement('li');
            const at = document.createElement('span');

            at.className = 'when';
            at.textContent = `${when(h.at)} · ${whoName(h.who)}`;
            li.append(at, `${ACTIONS[h.action] ?? h.action}: ${describeState(h.before)} → ${describeState(h.after)}`);

            return li;
        }));
        $('drawer-history-none').hidden = account.history.length > 0;
        $('drawer').hidden = false;
    }

    /**
     * Opens the drawer of an account.
     *
     * @param {string} staffId - The staff id.
     * @returns {Promise<void>}
     */
    async function openDrawer(staffId: string): Promise<void> {
        say('drawer-error');
        try {
            const account = await api<IAccountDetail>(`/accounts/${encodeURIComponent(staffId)}`);

            if (account) {
                drawDrawer(account);
            }
        } catch {
            closeDrawer();
            say('accounts-error', 'อ่านบัญชีนี้ไม่ได้ ลองโหลดใหม่');
            loadAccounts();
        }
    }

    /**
     * Closes the drawer.
     *
     * @returns {void}
     */
    function closeDrawer(): void {
        openStaffId = undefined;
        $('drawer').hidden = true;
    }

    /**
     * Sends a change of the open account and shows what came of it.
     *
     * @param {string} method - `PATCH` or `DELETE`.
     * @param {Object} [payload] - The body.
     * @returns {Promise<boolean>} Whether it was made.
     */
    async function changeOpenAccount(method: string, payload?: unknown): Promise<boolean> {
        if (!openStaffId) {
            return false;
        }

        const staffId = openStaffId;
        const result = await call(`/accounts/${encodeURIComponent(staffId)}`, method, payload).catch(() => undefined);

        if (!result) {
            return false;
        }
        if (result.status >= 400) {
            await openDrawer(staffId);
            say('drawer-error', ACCOUNT_REFUSALS[result.body.error ?? ''] ?? 'ทำรายการไม่สำเร็จ ลองใหม่');

            return false;
        }
        await loadAccounts();

        return true;
    }

    /**
     * Applies the administrator switch of the open account.
     *
     * @param {boolean} administrator - What it is to be.
     * @returns {Promise<void>}
     */
    async function applyAdministrator(administrator: boolean): Promise<void> {
        say('drawer-error');
        if (await changeOpenAccount('PATCH', { administrator }) && openStaffId) {
            await openDrawer(openStaffId);
        }
    }

    /**
     * Wires the Accounts tab: the search, the add form and the drawer.
     *
     * @returns {void}
     */
    function wireAccounts(): void {
        $('accounts-search').addEventListener('input', drawAccounts);
        $('account-add-open').addEventListener('click', () => {
            $('account-form').hidden = false;
            $('add-staff-id').focus();
        });
        $('add-cancel').addEventListener('click', () => {
            ($('account-form') as HTMLFormElement).reset();
            say('add-error');
            $('account-form').hidden = true;
        });
        $('account-form').addEventListener('submit', async event => {
            event.preventDefault();
            say('add-error');

            const result = await call('/accounts', 'POST', {
                administrator: $<HTMLInputElement>('add-admin').checked,
                name: $<HTMLInputElement>('add-name').value,
                staffId: $<HTMLInputElement>('add-staff-id').value
            }).catch(() => undefined);

            if (!result) {
                return;
            }
            if (result.status >= 400) {
                say('add-error', ACCOUNT_REFUSALS[result.body.error ?? ''] ?? 'เพิ่มบัญชีไม่สำเร็จ ลองใหม่');

                return;
            }
            ($('account-form') as HTMLFormElement).reset();
            $('account-form').hidden = true;
            await loadAccounts();
        });
        $('drawer-close').addEventListener('click', closeDrawer);
        $('drawer-admin').addEventListener('change', () => {
            const box = $<HTMLInputElement>('drawer-admin');

            // Taking away one's own flag asks first; the box goes back until the answer is yes.
            if (!box.checked && openStaffId === me) {
                box.checked = true;
                $('drawer-self-confirm').hidden = false;

                return;
            }
            applyAdministrator(box.checked);
        });
        $('self-yes').addEventListener('click', () => applyAdministrator(false));
        $('self-no').addEventListener('click', () => {
            $('drawer-self-confirm').hidden = true;
        });
        $('remove-open').addEventListener('click', () => {
            $('remove-text').textContent = `ลบบัญชี ${openStaffId ?? ''}: เจ้าของบัญชีจะเสียสิทธิ์ใช้หน้าจอผู้ประสานงาน `
                + 'และถูกปฏิเสธตั้งแต่คำขอถัดไป';
            $('remove-confirm').hidden = false;
        });
        $('remove-no').addEventListener('click', () => {
            $('remove-confirm').hidden = true;
        });
        $('remove-yes').addEventListener('click', async () => {
            say('drawer-error');
            if (await changeOpenAccount('DELETE')) {
                closeDrawer();
            }
        });
    }

    /**
     * Draws the roles in the drawer as checkboxes, each with its Viewing and Acting in words.
     *
     * @param {IAccountDetail} account - The account.
     * @returns {void}
     */
    function drawDrawerRoles(account: IAccountDetail): void {
        const held = new Set(account.roles.map(r => r.id));

        $('drawer-roles').replaceChildren(...rolesList.map(role => {
            const label = document.createElement('label');
            const box = document.createElement('input');
            const text = document.createElement('span');
            const sub = document.createElement('span');

            box.type = 'checkbox';
            box.checked = held.has(role.id);
            box.dataset.roleId = role.id;
            box.addEventListener('change', () => changeRoleHeld(account.staffId, role.id, box.checked));
            text.textContent = role.name;
            sub.className = 'sub';
            sub.textContent = `เห็น: ${scopeWords(role.viewing)} · ทำได้: ${scopeWords(role.acting)}`;
            text.append(sub);
            label.append(box, text);

            return label;
        }));
        $('drawer-roles-none').hidden = rolesList.length > 0;
    }

    /**
     * Gives the open account a role, or takes it away, at once.
     *
     * @param {string} staffId - The account.
     * @param {string} roleId - The role.
     * @param {boolean} held - Whether it is to hold it.
     * @returns {Promise<void>}
     */
    async function changeRoleHeld(staffId: string, roleId: string, held: boolean): Promise<void> {
        say('drawer-error');

        const result = await call(`/accounts/${encodeURIComponent(staffId)}/roles/${encodeURIComponent(roleId)}`,
            held ? 'PUT' : 'DELETE').catch(() => undefined);

        if (!result) {
            return;
        }
        if (result.status >= 400) {
            say('drawer-error', 'ทำรายการไม่สำเร็จ ลองใหม่');
        }
        await loadRoles();
        await loadAccounts();
        if (openStaffId === staffId) {
            await openDrawer(staffId);
        }
    }

    /** The role being edited: nothing for the list, an id for an existing role, an empty id for a new one. */
    interface IEditing {
        acting: { centers: Set<string>; stages: Set<string>; };
        holders: Set<string>;
        id: string;
        name: string;
        viewing: { centers: Set<string>; stages: Set<string>; };
    }

    let editing: IEditing | undefined;

    /**
     * Reads the roles, and what the layout offers them, from the service and draws the list.
     *
     * @returns {Promise<void>}
     */
    async function loadRoles(): Promise<void> {
        say('roles-error');
        try {
            const body = await api<IOffered & { roles: IRole[]; }>('/roles');

            if (body) {
                offered = { centers: body.centers, stages: body.stages };
                rolesList = body.roles;
                drawRoles();
            }
        } catch {
            say('roles-error', 'อ่านรายการบทบาทไม่ได้ ลองโหลดใหม่');
        }
    }

    /**
     * Draws the list of roles.
     *
     * @returns {void}
     */
    function drawRoles(): void {
        $('roles-rows').replaceChildren(...rolesList.map(role => {
            const tr = document.createElement('tr');
            const id = cell('', 'id');
            const open = document.createElement('button');

            tr.dataset.roleId = role.id;
            open.type = 'button';
            open.textContent = role.name;
            open.addEventListener('click', () => openEditor(role));
            id.append(open);
            tr.append(
                id,
                cell(`${role.holderCount} บัญชี`),
                cell(scopeWords(role.viewing), 'muted'),
                cell(scopeWords(role.acting), 'muted')
            );

            return tr;
        }));
        $('roles-table').hidden = rolesList.length === 0;
        $('roles-none').hidden = rolesList.length > 0;
    }

    /**
     * Opens the editor on a role, or on a new one.
     *
     * @param {IRole|undefined} role - The role; nothing for a new one.
     * @returns {void}
     */
    function openEditor(role?: IRole): void {
        editing = {
            acting: { centers: new Set(role?.acting.centers), stages: new Set(role?.acting.stages) },
            holders: new Set(role?.holders.map(h => h.staffId)),
            id: role?.id ?? '',
            name: role?.name ?? '',
            viewing: { centers: new Set(role?.viewing.centers), stages: new Set(role?.viewing.stages) }
        };
        say('role-error');
        $('role-delete-confirm').hidden = true;
        $('roles-list').hidden = true;
        $('role-editor').hidden = false;
        $('role-editor-title').textContent = role ? role.name : 'บทบาทใหม่';
        $('role-delete-open').hidden = !role;
        $<HTMLInputElement>('role-name').value = editing.name;
        drawEditor();
        $('role-name').focus();
    }

    /**
     * Closes the editor and shows the list.
     *
     * @returns {Promise<void>}
     */
    async function closeEditor(): Promise<void> {
        editing = undefined;
        $('role-editor').hidden = true;
        $('roles-list').hidden = false;
        await loadRoles();
    }

    /**
     * Makes a checkbox with a label.
     *
     * @param {string} text - The label.
     * @param {string} sub - A smaller line under it; may be empty.
     * @param {boolean} checked - Whether it is ticked.
     * @param {Object} data - The data attributes.
     * @param {Function} onChange - What to do with its new state.
     * @returns {HTMLLabelElement}
     */
    function checkbox(text: string, sub: string, checked: boolean, data: Record<string, string>, onChange: (on: boolean) => void): HTMLLabelElement {
        const label = document.createElement('label');
        const box = document.createElement('input');
        const span = document.createElement('span');

        box.type = 'checkbox';
        box.checked = checked;
        Object.assign(box.dataset, data);
        box.addEventListener('change', () => onChange(box.checked));
        span.textContent = text;
        if (sub) {
            const small = document.createElement('span');

            small.className = 'sub';
            small.textContent = ` ${sub}`;
            span.append(small);
        }
        label.append(box, span);

        return label;
    }

    /**
     * Draws the editor from what is being edited: the holders, Viewing and Acting, and the preview.
     *
     * @returns {void}
     */
    function drawEditor(): void {
        const edit = editing;

        if (!edit) {
            return;
        }

        const tick = (set: Set<string>, id: string, on: boolean) => on ? set.add(id) : set.delete(id);

        $('role-holders').replaceChildren(...accounts.map(a => checkbox(a.staffId, a.name ?? '', edit.holders.has(a.staffId),
            { holder: a.staffId }, on => tick(edit.holders, a.staffId, on))));

        for (const kind of [ 'centers', 'stages' ] as const) {
            const items = offered[kind];

            $(`viewing-${kind}`).replaceChildren(...items.map(item => checkbox(item.name, item.id, edit.viewing[kind].has(item.id),
                { id: item.id, kind, scope: 'viewing' }, on => {
                    tick(edit.viewing[kind], item.id, on);
                    // Unticking Viewing unticks Acting: a role never acts on what it does not see.
                    if (!on) {
                        edit.acting[kind].delete(item.id);
                    }
                    drawEditor();
                })));
            $(`acting-${kind}`).replaceChildren(...items.map(item => checkbox(item.name, item.id, edit.acting[kind].has(item.id),
                { id: item.id, kind, scope: 'acting' }, on => {
                    tick(edit.acting[kind], item.id, on);
                    // Ticking Acting ticks Viewing.
                    if (on) {
                        edit.viewing[kind].add(item.id);
                    }
                    drawEditor();
                })));
        }
        drawPreview(edit);
    }

    /**
     * Draws the preview grid: centers down, stages across, each cell not seen, seen, or seen and acted on.
     *
     * @param {IEditing} edit - What is being edited.
     * @returns {void}
     */
    function drawPreview(edit: IEditing): void {
        const head = document.createElement('tr');
        const corner = document.createElement('th');

        head.append(corner);
        for (const stage of offered.stages) {
            const th = document.createElement('th');

            th.textContent = stage.name;
            th.title = stage.id;
            head.append(th);
        }

        const rows = offered.centers.map(center => {
            const tr = document.createElement('tr');
            const th = document.createElement('th');

            th.className = 'row';
            th.textContent = center.name;
            tr.append(th);
            for (const stage of offered.stages) {
                const acted = edit.acting.centers.has(center.id) && edit.acting.stages.has(stage.id);
                const seen = edit.viewing.centers.has(center.id) && edit.viewing.stages.has(stage.id);
                const td = document.createElement('td');

                td.className = acted ? 'acted' : seen ? 'seen' : '';
                td.textContent = acted ? 'ทำ' : seen ? 'เห็น' : '';
                td.dataset.center = center.id;
                td.dataset.stage = stage.id;
                td.dataset.state = acted ? 'acted' : seen ? 'seen' : 'none';
                tr.append(td);
            }

            return tr;
        });

        $('role-preview').replaceChildren(head, ...rows);
    }

    /**
     * Saves the role being edited.
     *
     * @returns {Promise<void>}
     */
    async function saveRole(): Promise<void> {
        const edit = editing;

        if (!edit) {
            return;
        }
        say('role-error');

        const scope = (s: IEditing['viewing']) => ({ centers: [ ...s.centers ], stages: [ ...s.stages ] });
        const result = await call(edit.id ? `/roles/${encodeURIComponent(edit.id)}` : '/roles', edit.id ? 'PUT' : 'POST', {
            acting: scope(edit.acting),
            holders: [ ...edit.holders ],
            name: $<HTMLInputElement>('role-name').value,
            viewing: scope(edit.viewing)
        }).catch(() => undefined);

        if (!result) {
            return;
        }
        if (result.status >= 400) {
            say('role-error', ROLE_REFUSALS[result.body.error ?? ''] ?? 'บันทึกบทบาทไม่สำเร็จ ลองใหม่');

            return;
        }
        await loadAccounts();
        await closeEditor();
    }

    /**
     * Asks to delete the role being edited, naming everyone who holds it.
     *
     * @returns {void}
     */
    function askDeleteRole(): void {
        const role = rolesList.find(r => r.id === editing?.id);

        if (!role) {
            return;
        }

        const holders = role.holders.map(h => h.name ? `${h.name} (${h.staffId})` : h.staffId);

        $('role-delete-text').textContent = holders.length
            ? `ลบบทบาท "${role.name}": ${holders.length} บัญชีถือบทบาทนี้อยู่ ได้แก่ ${holders.join(', ')} `
                + 'บัญชีเหล่านี้จะเสียบทบาทนี้ และคนที่กำลังทำงานในบทบาทนี้จะถูกส่งกลับไปเลือกบทบาทใหม่ตั้งแต่คำขอถัดไป'
            : `ลบบทบาท "${role.name}": ไม่มีบัญชีใดถือบทบาทนี้`;
        $('role-delete-confirm').hidden = false;
    }

    /**
     * Wires the Roles tab.
     *
     * @returns {void}
     */
    function wireRoles(): void {
        $('role-new').addEventListener('click', async () => {
            // The holders' checkboxes need the accounts.
            if (!accounts.length) {
                await loadAccounts();
            }
            openEditor();
        });
        $('role-back').addEventListener('click', () => closeEditor());
        $('role-editor').addEventListener('submit', event => {
            event.preventDefault();
            saveRole();
        });
        $('role-delete-open').addEventListener('click', askDeleteRole);
        $('role-delete-no').addEventListener('click', () => {
            $('role-delete-confirm').hidden = true;
        });
        $('role-delete-yes').addEventListener('click', async () => {
            const id = editing?.id;

            if (!id) {
                return;
            }

            const result = await call(`/roles/${encodeURIComponent(id)}`, 'DELETE').catch(() => undefined);

            if (!result) {
                return;
            }
            if (result.status >= 400 && result.status !== 404) {
                say('role-error', 'ลบบทบาทไม่สำเร็จ ลองใหม่');

                return;
            }
            await loadAccounts();
            await closeEditor();
        });
    }

    /**
     * Opens a tab. Layout says it is coming.
     *
     * @param {string} name - The tab.
     * @returns {void}
     */
    function showTab(name: string): void {
        document.querySelectorAll<HTMLElement>('#tabs button').forEach(b => {
            b.setAttribute('aria-selected', String(b.dataset.tab === name));
        });
        document.querySelectorAll<HTMLElement>('.tab-panel').forEach(p => {
            p.hidden = p.id !== `panel-${name}`;
        });
        if (name !== 'accounts') {
            closeDrawer();
        }
        if (name === 'accounts') {
            // The drawer's roles and their words come from the roles tab's data.
            loadRoles().then(loadAccounts);
        }
        if (name === 'roles') {
            loadAccounts().then(() => closeEditor());
        }
        if (name === 'history') {
            loadHistory();
        }
    }

    /**
     * Reads who is signed in and opens the page, or shows why not.
     *
     * @returns {Promise<void>}
     */
    async function start(): Promise<void> {
        const self = await api<{ id: string; name?: string; }>('/me').catch(() => undefined);

        if (!self) {
            if (!$('refused').hidden) {
                return;
            }
            showRefused('ติดต่อระบบไม่ได้ ลองเปิดหน้านี้ใหม่');

            return;
        }

        const who = self.name || self.id;

        me = self.id;

        $('refused').hidden = true;
        $('admin').hidden = false;
        $('head').hidden = false;
        $('who-name').textContent = who;
        $('who-avatar').textContent = Array.from(who.trim())[0] ?? '';
        showTab('accounts');
    }

    document.querySelectorAll<HTMLElement>('#tabs button').forEach(b => {
        b.addEventListener('click', () => showTab(b.dataset.tab ?? 'history'));
    });
    wireAccounts();
    wireRoles();
    $('history-reload').addEventListener('click', () => loadHistory());
    $('sign-out').addEventListener('click', () => {
        sessionStorage.removeItem(TOKEN_KEY);
        showRefused('ออกจากระบบแล้ว');
    });

    // The screen opens this page with its session in the address's fragment, which a server never sees; it is taken out
    // of the address at once.
    const fromFragment = /[#&]jwt=([^&]+)/.exec(location.hash);

    if (fromFragment) {
        sessionStorage.setItem(TOKEN_KEY, decodeURIComponent(fromFragment[1] ?? ''));
        history.replaceState(null, '', location.pathname);
    }
    start();
})();
