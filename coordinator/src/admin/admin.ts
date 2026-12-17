// The admin page's script (ADR 0030). TypeScript, like the screen's: the service strips its types once and serves it as
// JavaScript, so there is no build step. Its text is Thai, by design (CLAUDE.md).
(() => {
    const TOKEN_KEY = 'coordinator-token';

    /** What the History tab keeps of a part of the layout in an audit entry. */
    interface ILayoutPartState {
        data: unknown;
        name?: string;
    }

    /** What the History tab keeps of an audit entry of an account, of a role or of the layout. */
    interface IHistoryEntry {
        action: 'add' | 'admin' | 'change' | 'create' | 'delete' | 'grant' | 'remove' | 'revoke' | 'seed' | 'unadmin' | 'update';
        after: IAccountState | ILayoutPartState | IRoleState | null;
        at: string;
        before: IAccountState | ILayoutPartState | IRoleState | null;
        kind: 'account' | 'layout' | 'role_change';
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
    const ACTIONS: Partial<Record<IHistoryEntry['action'], string>> = {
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

    /** What each change of the layout says it did; its `add` and `remove` are not an account's. */
    const LAYOUT_ACTIONS: Partial<Record<IHistoryEntry['action'], string>> = {
        add: 'เพิ่มส่วนของผังห้อง',
        change: 'แก้ส่วนของผังห้อง',
        remove: 'ลบส่วนของผังห้อง',
        seed: 'ตั้งผังห้องจากไฟล์'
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
    function describeState(state: IAccountState | ILayoutPartState | IRoleState | null): string {
        if (!state) {
            return '—';
        }
        if ('data' in state) {
            return state.name ?? '—';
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
                    cell(`${(entry.kind === 'layout' ? LAYOUT_ACTIONS : ACTIONS)[entry.action] ?? entry.action} ${entry.kind === 'role_change' ? roleNameOf(entry) : entry.target ?? ''}`, 'what'),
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

    // ---------- The Layout tab (ADR 0029): a center at a time, every edit into a draft saved at once after a review ----------

    interface ILStage { id: string; name: string; }
    interface ILClinic { hisCodes?: string[]; id: string; name?: string; pathway?: string; }
    interface ILStation { id: string; lounge: string; name?: string; stages: string[]; }
    interface ILPathway { id: string; name?: string; stages: { defaultVideo?: string; id: string; }[]; }
    interface ILCenter {
        clinics?: ILClinic[]; id: string; name?: string; pathway?: string; pathways?: ILPathway[]; stations: ILStation[];
    }
    interface ILQuestion { choices: [string, string]; text: string; }
    interface ILQuestionnaire { id: string; questions: ILQuestion[]; title: string; }
    interface ILVideo { file: string; id: string; title: string; }
    interface ILayoutDoc {
        centers: ILCenter[]; questionnaires?: ILQuestionnaire[]; stages: ILStage[]; videos?: ILVideo[];
    }
    interface IRemovedPart { at: string; by: string; id: string; kind: string; name?: string; scope?: string; }
    /** What is in use now: the open encounters in each stage of each pathway, and the stages roles name. */
    interface ILUse {
        encounters: { center: string; count: number; pathway: string; stage: string; }[];
        roles: { id: string; name: string; stages: string[]; }[];
    }
    interface ILayoutRead { layout: ILayoutDoc; removed: IRemovedPart[]; use?: ILUse; version: number; }

    /** A part of the layout as a diff sees it. */
    interface IPartView { kind: string; label: string; value: Record<string, unknown>; }

    /** One difference between two layouts. */
    interface IDiff {
        after?: Record<string, unknown>; before?: Record<string, unknown>; fields: string[]; key: string; kind: string; label: string;
        op: 'add' | 'change' | 'remove';
    }

    interface IRefusal {
        code: 'in_use' | 'rule';
        part?: { id: string; kind: string; name?: string; scope?: string; };
        reason: string;
        rule?: string;
        users?: { count?: number; kind: string; names?: string[]; stage?: string; }[];
    }

    const KINDS: Record<string, string> = {
        center: 'ศูนย์', clinic: 'คลินิก', pathway: 'เส้นทาง', questionnaire: 'แบบสอบถาม', stage: 'ขั้น', station: 'สถานี', video: 'วิดีโอ'
    };
    const FIELDS: Record<string, string> = {
        file: 'ไฟล์', hisCodes: 'รหัส HIS', lounge: 'ห้องรอ', name: 'ชื่อ', pathway: 'เส้นทาง', questions: 'คำถาม', stages: 'ขั้นที่ให้บริการ', title: 'ชื่อเรื่อง'
    };
    const RULES: Record<string, string> = {
        bad_id: 'id ใช้ได้เฉพาะตัวอักษร ตัวเลข จุด ขีดกลาง และขีดล่าง ยาวไม่เกิน 64 ตัว',
        default_pathway_kept: 'ศูนย์ต้องมีเส้นทาง default เสมอ',
        duplicate_hiscode: 'รหัส HIS หนึ่งรหัสอยู่ในคลินิกเดียวเท่านั้น',
        duplicate_lounge: 'ห้องรอของสถานีซ้ำกัน',
        duplicate_station: 'id ของสถานีซ้ำกัน',
        hiscode_format: 'รหัส HIS ต้องเป็นตัวอักษรหรือตัวเลข 1 ถึง 3 ตัว และมีได้ไม่เกิน 50 รหัสต่อคลินิก',
        id_reused: 'id นี้เคยเป็นของส่วนที่ถูกลบไปแล้ว ใช้ซ้ำไม่ได้',
        lounge_fixed: 'ห้องรอของสถานีที่สร้างแล้วเปลี่ยนไม่ได้',
        pathway_must_end_with_done: 'เส้นทางต้องจบที่ขั้น done',
        pathway_must_start_with_waiting: 'เส้นทางต้องเริ่มที่ขั้น waiting',
        station_stages: 'สถานีให้บริการขั้นที่ไม่มีในเส้นทางใดของศูนย์ (ขั้น examination ต้องให้บริการเดี่ยว)',
        unknown_pathway: 'ศูนย์หรือคลินิกใช้เส้นทางที่ไม่มีในศูนย์'
    };

    let layoutRead: ILayoutRead | undefined;
    let layoutBase: ILayoutDoc = { centers: [], stages: [] };
    let layoutDraft: ILayoutDoc = { centers: [], stages: [] };
    let marked = new Set<string>();
    let selectedCenter: string | undefined;
    let fresh = new WeakSet<object>();
    let saving = false;
    let pendingTheirs: ILayoutRead | undefined;

    const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
    const keyOf = (kind: string, scope: string | undefined, id: string) => `${kind}:${scope ? `${scope}/` : ''}${id}`;
    const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

    /**
     * Lists the parts of a layout.
     *
     * @param {ILayoutDoc} doc - The layout.
     * @returns {Map<string, IPartView>} By key.
     */
    function partsOf(doc: ILayoutDoc): Map<string, IPartView> {
        const parts = new Map<string, IPartView>();
        const put = (kind: string, scope: string | undefined, part: object & { id: string; }, label: string) => {
            const { id, ...value } = part as Record<string, unknown> & { id: string; };

            parts.set(keyOf(kind, scope, id), { kind, label, value });
        };
        const labelOf = (p: { id: string; name?: string; title?: string; }) => p.name ?? p.title ?? p.id;

        for (const s of doc.stages) {
            put('stage', undefined, s, labelOf(s));
        }
        for (const c of doc.centers) {
            const { clinics, pathways, stations, ...own } = c;

            put('center', undefined, own, labelOf(c));
            for (const k of clinics ?? []) {
                put('clinic', c.id, k, `${labelOf(k)} (${labelOf(c)})`);
            }
            for (const p of pathways ?? []) {
                put('pathway', c.id, p, `${labelOf(p)} (${labelOf(c)})`);
            }
            for (const s of stations) {
                put('station', c.id, s, `${labelOf(s)} (${labelOf(c)})`);
            }
        }
        for (const q of doc.questionnaires ?? []) {
            put('questionnaire', undefined, q, labelOf(q));
        }
        for (const v of doc.videos ?? []) {
            put('video', undefined, v, labelOf(v));
        }

        return parts;
    }

    /**
     * Lists what differs between two layouts, part by part.
     *
     * @param {ILayoutDoc} a - The layout before.
     * @param {ILayoutDoc} b - The layout after.
     * @returns {IDiff[]}
     */
    function diffList(a: ILayoutDoc, b: ILayoutDoc): IDiff[] {
        const was = partsOf(a);
        const will = partsOf(b);
        const out: IDiff[] = [];

        for (const [ key, part ] of will) {
            const old = was.get(key);

            if (!old) {
                out.push({ after: part.value, fields: [], key, kind: part.kind, label: part.label, op: 'add' });
                continue;
            }

            const fields = [ ...new Set([ ...Object.keys(old.value), ...Object.keys(part.value) ]) ]
                .filter(f => !sameValue(old.value[f], part.value[f]));

            if (fields.length) {
                out.push({ after: part.value, before: old.value, fields, key, kind: part.kind, label: old.label, op: 'change' });
            }
        }
        for (const [ key, part ] of was) {
            if (!will.has(key)) {
                out.push({ before: part.value, fields: [], key, kind: part.kind, label: part.label, op: 'remove' });
            }
        }

        return out;
    }

    /**
     * The draft as it would be saved: without the parts marked to remove, and without a removed center's parts.
     *
     * @returns {ILayoutDoc}
     */
    function effective(): ILayoutDoc {
        const doc = clone(layoutDraft);

        doc.stages = doc.stages.filter(s => !marked.has(keyOf('stage', undefined, s.id)));
        doc.centers = doc.centers.filter(c => !marked.has(keyOf('center', undefined, c.id))).map(c => ({
            ...c,
            ...c.clinics ? { clinics: c.clinics.filter(k => !marked.has(keyOf('clinic', c.id, k.id))) } : {},
            ...c.pathways ? { pathways: c.pathways.filter(p => !marked.has(keyOf('pathway', c.id, p.id))) } : {},
            stations: c.stations.filter(s => !marked.has(keyOf('station', c.id, s.id)))
        }));
        doc.questionnaires = doc.questionnaires?.filter(q => !marked.has(keyOf('questionnaire', undefined, q.id)));
        doc.videos = doc.videos?.filter(v => !marked.has(keyOf('video', undefined, v.id)));

        return doc;
    }

    const stageName = (id: string, doc: ILayoutDoc = layoutDraft) => doc.stages.find(s => s.id === id)?.name ?? id;

    /**
     * Says a value of a part in a few words.
     *
     * @param {string} field - Its field.
     * @param {unknown} value - The value.
     * @returns {string}
     */
    function sayValue(field: string, value: unknown): string {
        if (value === undefined || value === null || value === '') {
            return '—';
        }
        if (field === 'stages' && Array.isArray(value)) {
            return value.map(s => stageName(typeof s === 'string' ? s : (s as { id: string; }).id)).join(', ');
        }

        if (field === 'questions' && Array.isArray(value)) {
            return value.map((q: ILQuestion) => `${q.text} (${q.choices.join(' / ')})`).join(' | ');
        }

        return Array.isArray(value) ? value.join(', ') : String(value);
    }

    /**
     * Says a difference in words.
     *
     * @param {IDiff} diff - The difference.
     * @returns {string}
     */
    function describeDiff(diff: IDiff): string {
        const kind = KINDS[diff.kind] ?? diff.kind;

        if (diff.op === 'add') {
            return `เพิ่ม${kind} ${diff.label}`;
        }
        if (diff.op === 'remove') {
            return `ลบ${kind} ${diff.label}`;
        }

        const fieldName = (f: string) => diff.kind === 'pathway' && f === 'stages' ? 'ลำดับขั้น' : FIELDS[f] ?? f;

        return `${kind} ${diff.label}: ${diff.fields.map(f => `${fieldName(f)} ${sayValue(f, diff.before?.[f])} → ${sayValue(f, diff.after?.[f])}`).join(' · ')}`;
    }

    /**
     * Says in words what uses a part.
     *
     * @param {Object} user - What uses it.
     * @returns {string}
     */
    function describeUser(user: NonNullable<IRefusal['users']>[number]): string {
        const names = (user.names ?? []).join(', ');

        switch (user.kind) {
        case 'encounters':
            return `มี ${user.count ?? 0} การพบที่ยังเปิดอยู่${user.stage ? ` ในขั้น ${stageName(user.stage)}` : ''}`;
        case 'roles':
            return `บทบาทที่ระบุไว้: ${names}`;
        case 'staff':
            return `มีเจ้าหน้าที่ ${user.count ?? 0} คนอยู่ที่สถานีนี้ (ในห้องรอ หรือในห้องผู้ป่วยแทนสถานี)`;
        case 'pathways':
            return `เส้นทางที่ยังมีขั้นนี้: ${names}`;
        case 'video_playing':
            return `กำลังเล่นอยู่ ${user.count ?? 0} ห้อง`;
        case 'default_video':
            return `เป็นวิดีโอเริ่มต้นของเส้นทาง: ${names}`;
        case 'questionnaires_sent':
            return `ส่งแล้วยังไม่มีคำตอบ ${user.count ?? 0} ราย`;
        default:
            return user.kind;
        }
    }

    /**
     * Says in words why a save was refused, naming the part.
     *
     * @param {IRefusal} refusal - The refusal.
     * @returns {string}
     */
    function describeRefusal(refusal: IRefusal): string {
        const part = refusal.part ? `${KINDS[refusal.part.kind] ?? refusal.part.kind} ${refusal.part.name ?? refusal.part.id}` : '';

        if (refusal.code === 'in_use' && refusal.part?.kind === 'pathway' && refusal.users?.some(u => u.stage)) {
            return `เอาขั้น ${stageName(refusal.users.find(u => u.stage)?.stage ?? '')} ออกจาก${part} ไม่ได้ เพราะ${refusal.users.map(describeUser).join(' และ ')}`;
        }
        if (refusal.code === 'in_use') {
            return `ลบ${part} ไม่ได้ เพราะ${(refusal.users ?? []).map(describeUser).join(' และ ')}`;
        }

        return `${part ? `${part}: ` : ''}${RULES[refusal.rule ?? ''] ?? refusal.reason}`;
    }

    /**
     * Makes an element.
     *
     * @param {string} tag - Its tag.
     * @param {Object} [attrs] - Its attributes and properties.
     * @param {...(Node|string)} children - Its content.
     * @returns {HTMLElement}
     */
    function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string | boolean> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
        const node = document.createElement(tag);

        for (const [ k, v ] of Object.entries(attrs)) {
            if (typeof v === 'boolean') {
                (node as unknown as Record<string, unknown>)[k] = v;
            } else if (k === 'class') {
                node.className = v;
            } else {
                node.setAttribute(k, v);
            }
        }
        node.append(...children);

        return node;
    }

    const centerOf = (id: string | undefined) => layoutDraft.centers.find(c => c.id === id);
    const baseParts = () => partsOf(layoutBase);

    /**
     * Tells whether a field of a part differs from what the draft started from.
     *
     * @param {string} key - The part's key.
     * @param {string} field - The field.
     * @param {unknown} value - Its value now.
     * @returns {boolean}
     */
    function changedField(key: string, field: string, value: unknown): boolean {
        const was = baseParts().get(key);

        return Boolean(was) && !sameValue(was?.value[field], value);
    }

    /**
     * Counts what the draft changes, and shows it in the foot bar.
     *
     * @returns {void}
     */
    function drawFoot(): void {
        const n = diffList(layoutBase, effective()).length;

        $('layout-count').textContent = n ? `ร่างมี ${n} การเปลี่ยนแปลง` : 'ยังไม่มีการเปลี่ยนแปลง';
        $('layout-version').textContent = `ผังฉบับที่ ${layoutRead?.version ?? 0}`;
        $('layout-foot').classList.toggle('dirty', n > 0);
        $<HTMLButtonElement>('layout-discard').disabled = n === 0;
        $<HTMLButtonElement>('layout-review-open').disabled = n === 0;
    }

    /**
     * Makes a text input bound to a field of a draft part; changed cells turn yellow as they are typed.
     *
     * @param {Object} part - The draft part.
     * @param {string} field - The field.
     * @param {string} key - The part's key, to compare with what the draft started from.
     * @param {string} [label] - What the input is for.
     * @returns {HTMLInputElement}
     */
    function textInput(part: Record<string, unknown>, field: string, key: string, label = ''): HTMLInputElement {
        const input = el('input', { 'aria-label': label, class: `f-${field}`, type: 'text', value: String(part[field] ?? '') });

        input.classList.toggle('changed', changedField(key, field, part[field]));
        input.addEventListener('input', () => {
            if (input.value) {
                part[field] = input.value;
            } else {
                delete part[field];
            }
            input.classList.toggle('changed', changedField(key, field, part[field]));
            drawFoot();
        });

        return input;
    }

    /**
     * Makes a select of the pathways of a center, bound to a field of a draft part.
     *
     * @param {ILCenter} center - The center.
     * @param {Object} part - The draft part.
     * @param {string} key - The part's key.
     * @returns {HTMLSelectElement}
     */
    function pathwaySelect(center: ILCenter, part: { pathway?: string; }, key: string): HTMLSelectElement {
        const select = el('select', { 'aria-label': 'เส้นทาง', class: 'f-pathway' });

        select.append(el('option', { value: '' }, 'เส้นทางปกติของศูนย์'));
        for (const p of center.pathways ?? []) {
            select.append(el('option', { value: p.id, ...p.id === part.pathway ? { selected: true } : {} }, p.name ?? p.id));
        }
        select.classList.toggle('changed', changedField(key, 'pathway', part.pathway));
        select.addEventListener('change', () => {
            if (select.value) {
                part.pathway = select.value;
            } else {
                delete part.pathway;
            }
            select.classList.toggle('changed', changedField(key, 'pathway', part.pathway));
            drawFoot();
        });

        return select;
    }

    /**
     * Marks a part to remove, or drops it from the draft when it is new; or puts it back.
     *
     * @param {string} key - The part's key.
     * @param {Function} drop - Takes a new part out of the draft.
     * @returns {void}
     */
    function toggleRemoval(key: string, drop: () => void): void {
        if (marked.has(key)) {
            marked.delete(key);
        } else if (baseParts().has(key)) {
            marked.add(key);
        } else {
            drop();
        }
        drawLayout();
    }

    /**
     * Makes the remove or put back button of a row.
     *
     * @param {string} key - The part's key.
     * @param {Function} drop - Takes a new part out of the draft.
     * @returns {HTMLButtonElement}
     */
    function removeButton(key: string, drop: () => void): HTMLButtonElement {
        const button = el('button', { class: 'secondary remove', type: 'button' }, marked.has(key) ? 'ยกเลิกการลบ' : 'ลบ');

        button.addEventListener('click', () => toggleRemoval(key, drop));

        return button;
    }

    /**
     * Draws the clinics of a center as a table.
     *
     * @param {ILCenter} center - The center.
     * @returns {HTMLElement}
     */
    function clinicsTable(center: ILCenter): HTMLElement {
        const body = el('tbody', { id: 'layout-clinics' });
        const list = center.clinics ??= [];

        for (const clinic of list) {
            const key = keyOf('clinic', center.id, clinic.id);
            const isNew = fresh.has(clinic);
            const idCell = el('td', {}, isNew ? '' : el('span', { class: 'locked', title: 'id ตายตัวเมื่อสร้างแล้ว' }, clinic.id));
            const codes = el('input', { 'aria-label': 'รหัส HIS', class: 'f-hisCodes', type: 'text', value: (clinic.hisCodes ?? []).join(', ') });

            if (isNew) {
                const input = el('input', { 'aria-label': 'id', class: 'f-id', placeholder: 'a-z 0-9 -', type: 'text', value: clinic.id });

                input.addEventListener('input', () => {
                    clinic.id = input.value.trim();
                    drawFoot();
                });
                idCell.append(input);
            }
            codes.classList.toggle('changed', changedField(key, 'hisCodes', clinic.hisCodes));
            codes.addEventListener('input', () => {
                const parts = codes.value.split(/[,\s]+/u).filter(Boolean);

                if (parts.length) {
                    clinic.hisCodes = parts;
                } else {
                    delete clinic.hisCodes;
                }
                codes.classList.toggle('changed', changedField(key, 'hisCodes', clinic.hisCodes));
                drawFoot();
            });

            body.append(el('tr', { class: `${isNew ? 'new' : ''}${marked.has(key) ? ' removing' : ''}`, 'data-id': clinic.id },
                idCell,
                el('td', {}, textInput(clinic as unknown as Record<string, unknown>, 'name', key, 'ชื่อ')),
                el('td', {}, codes),
                el('td', {}, pathwaySelect(center, clinic, key)),
                el('td', {}, removeButton(key, () => {
                    list.splice(list.indexOf(clinic), 1);
                }))));
        }

        return el('table', { class: 'lay-table' },
            el('thead', {}, el('tr', {}, ...[ 'id', 'ชื่อ', 'รหัส HIS (คั่นด้วยจุลภาค)', 'เส้นทาง', '' ].map(t => el('th', { scope: 'col' }, t)))), body);
    }

    /**
     * Lists the stages a station of a center may serve: those of its pathways other than `waiting` and `done`.
     *
     * @param {ILCenter} center - The center.
     * @returns {string[]}
     */
    function servableStages(center: ILCenter): string[] {
        return [ ...new Set((center.pathways ?? []).flatMap(p => p.stages.map(s => s.id))) ].filter(s => s !== 'waiting' && s !== 'done');
    }

    /**
     * Draws the stations of a center as a table.
     *
     * @param {ILCenter} center - The center.
     * @returns {HTMLElement}
     */
    function stationsTable(center: ILCenter): HTMLElement {
        const body = el('tbody', { id: 'layout-stations' });

        for (const station of center.stations) {
            const key = keyOf('station', center.id, station.id);
            const isNew = fresh.has(station);
            const idCell = el('td', {}, isNew ? '' : el('span', { class: 'locked', title: 'id ตายตัวเมื่อสร้างแล้ว' }, station.id));
            const picks = el('div', { class: 'stage-pick' });
            const loungeCell = el('td', {}, el('span', { class: 'locked', title: 'ห้องรอตายตัวเมื่อสร้างแล้ว' }, station.lounge));

            if (isNew) {
                const input = el('input', { 'aria-label': 'id', class: 'f-id', placeholder: 'a-z 0-9 -', type: 'text', value: station.id });

                input.addEventListener('input', () => {
                    station.id = input.value.trim();
                    station.lounge = station.id ? `lounge-${station.id}` : '';
                    loungeCell.textContent = station.lounge;
                    drawFoot();
                });
                idCell.append(input);
            }
            for (const stage of servableStages(center)) {
                const box = el('input', { type: 'checkbox', value: stage, ...station.stages.includes(stage) ? { checked: true } : {} });

                box.addEventListener('change', () => {
                    station.stages = servableStages(center).filter(s => s === stage ? box.checked : station.stages.includes(s));
                    picks.classList.toggle('changed', changedField(key, 'stages', station.stages));
                    drawFoot();
                });
                picks.append(el('label', {}, box, stageName(stage)));
            }
            picks.classList.toggle('changed', changedField(key, 'stages', station.stages));

            body.append(el('tr', { class: `${isNew ? 'new' : ''}${marked.has(key) ? ' removing' : ''}`, 'data-id': station.id },
                idCell,
                el('td', {}, textInput(station as unknown as Record<string, unknown>, 'name', key, 'ชื่อ')),
                loungeCell,
                el('td', {}, picks),
                el('td', {}, removeButton(key, () => {
                    center.stations.splice(center.stations.indexOf(station), 1);
                }))));
        }

        return el('table', { class: 'lay-table' },
            el('thead', {}, el('tr', {}, ...[ 'id', 'ชื่อ', 'ห้องรอ', 'ขั้นที่ให้บริการ', '' ].map(t => el('th', { scope: 'col' }, t)))), body);
    }

    /**
     * Lists the parts removed earlier of a center, folded, struck through, with when and by whom.
     *
     * @param {string|undefined} centerId - The center; none for the removed centers.
     * @returns {HTMLElement|string}
     */
    function removedList(centerId: string | undefined): HTMLElement | string {
        const items = (layoutRead?.removed ?? []).filter(r => centerId === undefined ? r.kind === 'center' : r.scope === centerId);

        if (!items.length) {
            return '';
        }

        const rows = items.map(r => el('tr', { class: 'gone' },
            el('td', {}, KINDS[r.kind] ?? r.kind), el('td', {}, r.id), el('td', {}, r.name ?? ''),
            el('td', {}, `${when(r.at)} · ${whoName(r.by)}`)));

        return el('details', { class: 'removed-parts' }, el('summary', {}, `ที่ลบไปแล้ว (${items.length})`),
            el('table', { class: 'lay-table' }, el('tbody', {}, ...rows)));
    }

    // ---------- The Layout tab's sub-tabs: pathways as lanes in a center, and the stage catalog (#82) ----------

    /** The stages every pathway starts and ends with: they stay where they are and cannot be taken out. */
    const LOCKED_STAGES = new Set([ 'waiting', 'done' ]);

    /** What a lane had before a stage was taken out of it, by lane, so that the stage can be put back in its old place. */
    let takenOut = new Map<string, { index: number; stage: ILPathway['stages'][number]; }[]>();

    /**
     * Counts the open encounters in a stage of a pathway of a center, as the service read them with the layout.
     *
     * @param {string} centerId - The center.
     * @param {string} pathwayId - The pathway.
     * @param {string} stageId - The stage.
     * @returns {number}
     */
    function patientsIn(centerId: string, pathwayId: string, stageId: string): number {
        return (layoutRead?.use?.encounters ?? [])
            .filter(e => e.center === centerId && e.pathway === pathwayId && e.stage === stageId)
            .reduce((n, e) => n + e.count, 0);
    }

    /**
     * Draws a pathway of a center as a lane of stage boxes.
     *
     * @param {ILCenter} center - The center.
     * @param {ILPathway} pathway - The pathway.
     * @returns {HTMLElement}
     */
    function laneOf(center: ILCenter, pathway: ILPathway): HTMLElement {
        const key = keyOf('pathway', center.id, pathway.id);
        const laneKey = `${center.id}/${pathway.id}`;
        const list = pathway.stages;
        const out = takenOut.get(laneKey) ?? [];
        const isNew = fresh.has(pathway);
        const followers = (center.clinics ?? []).filter(k => (k.pathway ?? center.pathway ?? 'default') === pathway.id).map(k => k.name ?? k.id);
        const centersDefault = (center.pathway ?? 'default') === pathway.id;
        const move = (i: number, by: number) => {
            const j = i + by;

            if (j >= 1 && j <= list.length - 2) {
                [ list[i], list[j] ] = [ list[j] as typeof list[number], list[i] as typeof list[number] ];
                drawLayout();
            }
        };
        const idCell = isNew ? el('input', { 'aria-label': 'id', class: 'f-id', type: 'text', value: pathway.id }) : el('span', { class: 'locked', title: 'id ตายตัวเมื่อสร้างแล้ว' }, pathway.id);
        const remove = removeButton(key, () => {
            (center.pathways ?? []).splice((center.pathways ?? []).indexOf(pathway), 1);
        });
        const boxes = list.map((stage, i) => {
            const locked = LOCKED_STAGES.has(stage.id);
            const serving = locked ? [] : center.stations.filter(s => s.stages.includes(stage.id) && !marked.has(keyOf('station', center.id, s.id)));
            const box = el('div', { class: `stage-box${locked ? ' locked' : ''}`, 'data-stage': stage.id },
                el('strong', {}, stageName(stage.id)),
                el('span', { class: 'stage-id' }, stage.id),
                el('span', { class: 'patients' }, `ผู้ป่วยตอนนี้ ${patientsIn(center.id, pathway.id, stage.id)} ราย`));

            if (!locked) {
                box.append(serving.length
                    ? el('span', { class: 'serving' }, `สถานี: ${serving.map(s => s.name ?? s.id).join(', ')}`)
                    : el('span', { class: 'warn' }, 'ไม่มีสถานีให้บริการขั้นนี้ในศูนย์'));
            }

            const video = el('select', { 'aria-label': 'วิดีโอเริ่มต้น', class: 'f-video' });

            video.append(el('option', { value: '' }, 'ไม่มีวิดีโอเริ่มต้น'));
            for (const v of layoutDraft.videos ?? []) {
                video.append(el('option', { value: v.id, ...v.id === stage.defaultVideo ? { selected: true } : {} }, v.title));
            }
            if (stage.defaultVideo && !(layoutDraft.videos ?? []).some(v => v.id === stage.defaultVideo)) {
                video.append(el('option', { value: stage.defaultVideo, selected: true }, stage.defaultVideo));
            }
            video.addEventListener('change', () => {
                if (video.value) {
                    stage.defaultVideo = video.value;
                } else {
                    delete stage.defaultVideo;
                }
                drawLayout();
            });
            box.append(video);
            if (!locked) {
                const left = el('button', { 'aria-label': 'เลื่อนไปก่อน', class: 'secondary move-left', type: 'button', ...i <= 1 ? { disabled: true } : {} }, '◀');
                const right = el('button', { 'aria-label': 'เลื่อนไปหลัง', class: 'secondary move-right', type: 'button', ...i >= list.length - 2 ? { disabled: true } : {} }, '▶');
                const drop = el('button', { 'aria-label': 'เอาขั้นออกจากเส้นทาง', class: 'secondary take-out', type: 'button' }, '✕');

                left.addEventListener('click', () => move(i, -1));
                right.addEventListener('click', () => move(i, 1));
                drop.addEventListener('click', () => {
                    list.splice(i, 1);
                    takenOut.set(laneKey, [ ...out.filter(o => o.stage.id !== stage.id), { index: i, stage } ]);
                    drawLayout();
                });
                box.append(el('div', { class: 'stage-tools' }, left, right, drop));
            }

            return box;
        });
        const changed = changedField(key, 'stages', list) || changedField(key, 'name', pathway.name);
        const lane = el('div', { class: `lane${changed ? ' changed' : ''}${isNew ? ' new' : ''}${marked.has(key) ? ' removing' : ''}`, 'data-pathway': pathway.id },
            el('div', { class: 'lane-head' },
                el('label', {}, 'id', idCell),
                el('label', {}, 'ชื่อเส้นทาง', textInput(pathway as unknown as Record<string, unknown>, 'name', key, 'ชื่อเส้นทาง')),
                el('span', { class: 'lane-clinics' }, `คลินิกที่ใช้เส้นทางนี้: ${followers.length ? followers.join(', ') : 'ไม่มี'}${centersDefault ? ' · เส้นทางปกติของศูนย์' : ''}`),
                pathway.id === 'default' ? el('button', { class: 'secondary remove', disabled: true, title: 'เส้นทาง default ลบไม่ได้', type: 'button' }, 'ลบ') : remove),
            el('div', { class: 'lane-stages' }, ...boxes));

        if (isNew) {
            const input = lane.querySelector<HTMLInputElement>('.f-id');

            input?.addEventListener('input', () => {
                pathway.id = input.value.trim();
                drawFoot();
            });
        }
        if (out.length) {
            lane.append(el('div', { class: 'lane-out' }, 'เอาออกแล้ว:', ...out.map(o => {
                const back = el('button', { class: 'secondary put-back', type: 'button', 'data-stage': o.stage.id }, `↩ ${stageName(o.stage.id)}`);

                back.addEventListener('click', () => {
                    list.splice(Math.max(1, Math.min(o.index, list.length - 1)), 0, o.stage);
                    takenOut.set(laneKey, out.filter(x => x !== o));
                    drawLayout();
                });

                return back;
            })));
        }

        const here = new Set(list.map(s => s.id));
        const pick = el('select', { 'aria-label': 'เพิ่มขั้นจากแค็ตตาล็อก', class: 'f-add-stage' });

        pick.append(el('option', { value: '' }, '+ ขั้น'));
        for (const s of layoutDraft.stages.filter(x => !here.has(x.id) && !marked.has(keyOf('stage', undefined, x.id)))) {
            pick.append(el('option', { value: s.id }, s.name));
        }
        pick.addEventListener('change', () => {
            if (pick.value) {
                list.splice(list.length - 1, 0, { id: pick.value });
                takenOut.set(laneKey, out.filter(o => o.stage.id !== pick.value));
                drawLayout();
            }
        });
        lane.append(el('div', { class: 'lane-add' }, pick));

        return lane;
    }

    /**
     * Draws the pathways of a center as lanes, and the button to add one.
     *
     * @param {ILCenter} center - The center.
     * @returns {HTMLElement}
     */
    function pathwayLanes(center: ILCenter): HTMLElement {
        const add = el('button', { id: 'layout-add-pathway', type: 'button' }, '+ เส้นทาง');

        add.addEventListener('click', () => {
            const id = (prompt('id ของเส้นทางใหม่ (ตั้งได้ครั้งเดียว เปลี่ยนไม่ได้ภายหลัง)') ?? '').trim();

            if (!id) {
                return;
            }
            if ((center.pathways ?? []).some(p => p.id === id)) {
                say('layout-error', 'มีเส้นทางที่ใช้ id นี้อยู่แล้วในศูนย์');

                return;
            }

            const name = (prompt('ชื่อเส้นทาง') ?? '').trim();
            const pathway: ILPathway = { id, ...name ? { name } : {}, stages: [ { id: 'waiting' }, { id: 'done' } ] };

            say('layout-error');
            fresh.add(pathway);
            (center.pathways ??= []).push(pathway);
            drawLayout();
        });

        return el('div', { class: 'pathway-lanes', id: 'layout-pathways' },
            el('div', { class: 'lay-section' }, el('h3', {}, 'เส้นทาง'), add),
            ...(center.pathways ?? []).map(p => laneOf(center, p)));
    }

    /**
     * Draws the stage catalog: each stage's id and name, and where it is used.
     *
     * @returns {void}
     */
    function drawStages(): void {
        const panel = $('layout-stages');
        const body = el('tbody', { id: 'layout-stage-rows' });

        for (const stage of layoutDraft.stages) {
            const key = keyOf('stage', undefined, stage.id);
            const inPathways = layoutDraft.centers.flatMap(c => (c.pathways ?? []).filter(p => p.stages.some(s => s.id === stage.id))
                .map(p => `${c.name ?? c.id} / ${p.name ?? p.id}`));
            const inRoles = (layoutRead?.use?.roles ?? []).filter(r => r.stages.includes(stage.id)).map(r => r.name);
            const locked = LOCKED_STAGES.has(stage.id);

            body.append(el('tr', { class: `${fresh.has(stage) ? 'new' : ''}${marked.has(key) ? ' removing' : ''}`, 'data-id': stage.id },
                el('td', {}, el('span', { class: 'locked', title: 'id ตายตัวเมื่อสร้างแล้ว' }, stage.id)),
                el('td', {}, textInput(stage as unknown as Record<string, unknown>, 'name', key, 'ชื่อขั้น')),
                el('td', { class: 'used-pathways' }, inPathways.join(', ') || '—'),
                el('td', { class: 'used-roles' }, inRoles.join(', ') || '—'),
                el('td', {}, locked
                    ? el('button', { class: 'secondary remove', disabled: true, title: 'ขั้นนี้ลบไม่ได้', type: 'button' }, 'ลบ')
                    : removeButton(key, () => {
                        layoutDraft.stages.splice(layoutDraft.stages.indexOf(stage), 1);
                    }))));
        }

        const add = el('button', { id: 'layout-add-stage', type: 'button' }, '+ ขั้น');

        add.addEventListener('click', () => {
            const id = (prompt('id ของขั้นใหม่ (ตั้งได้ครั้งเดียว เปลี่ยนไม่ได้ภายหลัง)') ?? '').trim();

            if (!id) {
                return;
            }
            if (layoutDraft.stages.some(s => s.id === id)) {
                say('layout-error', 'มีขั้นที่ใช้ id นี้อยู่แล้ว');

                return;
            }

            const name = (prompt('ชื่อขั้น') ?? '').trim() || id;
            const stage: ILStage = { id, name };

            say('layout-error');
            fresh.add(stage);
            layoutDraft.stages.push(stage);
            drawLayout();
        });
        panel.replaceChildren(
            el('div', { class: 'lay-section' }, el('h3', {}, 'ขั้นทั้งหมดของระบบ'), add),
            el('p', { class: 'hint muted' }, 'เปลี่ยนชื่อขั้นที่นี่ แล้วทุกศูนย์จะเห็นชื่อใหม่ ลบได้เมื่อไม่มีเส้นทางใดมีขั้นนี้และไม่มีบทบาทใดระบุไว้ ขั้น waiting และ done ลบไม่ได้'),
            el('table', { class: 'lay-table' },
                el('thead', {}, el('tr', {}, ...[ 'id', 'ชื่อ', 'ใช้ในเส้นทาง', 'ใช้ในบทบาท', '' ].map(t => el('th', { scope: 'col' }, t)))), body));
        panel.hidden = false;
    }


    /**
     * Draws the centers on the left and the selected center.
     *
     * @returns {void}
     */
    function drawLayout(): void {
        drawParts();

        const nav = $('layout-centers');

        drawStages();
        const base = baseParts();

        nav.replaceChildren(...layoutDraft.centers.map(c => {
            const key = keyOf('center', undefined, c.id);
            const button = el('button', {
                'aria-current': String(c.id === selectedCenter),
                class: `secondary${base.has(key) ? '' : ' new'}${marked.has(key) ? ' removing' : ''}`,
                'data-center': c.id,
                type: 'button'
            }, c.name ?? c.id);

            button.addEventListener('click', () => {
                selectedCenter = c.id;
                drawLayout();
            });

            return button;
        }));

        const add = el('button', { id: 'layout-add-center', type: 'button' }, '+ ศูนย์');

        add.addEventListener('click', addCenter);
        nav.append(add);

        const gone = removedList(undefined);

        if (gone) {
            nav.append(gone);
        }

        const center = centerOf(selectedCenter);
        const panel = $('layout-center');

        if (!center) {
            panel.replaceChildren(el('p', { class: 'empty' }, layoutDraft.centers.length ? 'เลือกศูนย์ทางซ้าย' : 'ยังไม่มีศูนย์ กด "+ ศูนย์" เพื่อสร้าง'));
            drawFoot();

            return;
        }

        const key = keyOf('center', undefined, center.id);
        const head = el('div', { class: `lay-head${marked.has(key) ? ' removing' : ''}` },
            el('label', {}, 'id', el('span', { class: 'locked', title: 'id ตายตัวเมื่อสร้างแล้ว' }, center.id)),
            el('label', {}, 'ชื่อศูนย์', textInput(center as unknown as Record<string, unknown>, 'name', key, 'ชื่อศูนย์')),
            el('label', {}, 'เส้นทางของศูนย์', pathwaySelect(center, center, key)),
            removeButton(key, () => {
                layoutDraft.centers.splice(layoutDraft.centers.indexOf(center), 1);
                selectedCenter = layoutDraft.centers[0]?.id;
            }));
        const addClinic = el('button', { id: 'layout-add-clinic', type: 'button' }, '+ คลินิก');
        const addStation = el('button', { id: 'layout-add-station', type: 'button' }, '+ สถานี');

        addClinic.addEventListener('click', () => {
            const clinic: ILClinic = { id: '' };

            fresh.add(clinic);
            (center.clinics ??= []).push(clinic);
            drawLayout();
        });
        addStation.addEventListener('click', () => {
            const station: ILStation = { id: '', lounge: '', stages: [] };

            fresh.add(station);
            center.stations.push(station);
            drawLayout();
        });
        panel.replaceChildren(head,
            el('div', { class: 'lay-section' }, el('h3', {}, 'คลินิก'), addClinic), clinicsTable(center),
            el('div', { class: 'lay-section' }, el('h3', {}, 'สถานี'), addStation), stationsTable(center),
            pathwayLanes(center),
            removedList(center.id));
        drawFoot();
    }

    /**
     * Adds a center to the draft: an id and a name asked for, and the default pathway every center keeps.
     *
     * @returns {void}
     */
    function addCenter(): void {
        const id = (prompt('id ของศูนย์ใหม่ (ตั้งได้ครั้งเดียว เปลี่ยนไม่ได้ภายหลัง)') ?? '').trim();

        if (!id) {
            return;
        }
        if (layoutDraft.centers.some(c => c.id === id)) {
            say('layout-error', 'มีศูนย์ที่ใช้ id นี้อยู่แล้ว');

            return;
        }

        const name = (prompt('ชื่อศูนย์') ?? '').trim();
        const center: ILCenter = {
            id,
            ...name ? { name } : {},
            pathways: [ { id: 'default', stages: [ { id: 'waiting' }, { id: 'done' } ] } ],
            stations: []
        };

        say('layout-error');
        fresh.add(center);
        layoutDraft.centers.push(center);
        selectedCenter = id;
        drawLayout();
    }

    /**
     * Starts a draft from a layout the service sent.
     *
     * @param {ILayoutRead} read - The layout, its removed parts and its version.
     * @returns {void}
     */
    function startDraft(read: ILayoutRead): void {
        layoutRead = read;
        layoutBase = clone(read.layout);
        layoutDraft = clone(read.layout);
        marked = new Set();
        fresh = new WeakSet();
        takenOut = new Map();
        if (!centerOf(selectedCenter)) {
            selectedCenter = layoutDraft.centers[0]?.id;
        }
        $('layout-grid').hidden = false;
        $('layout-foot').hidden = false;
        drawLayout();
    }

    /**
     * Reads the layout from the service and starts a draft from it.
     *
     * @returns {Promise<void>}
     */
    async function loadLayout(): Promise<void> {
        say('layout-error');
        try {
            const read = await api<ILayoutRead>('/layout');

            if (read) {
                startDraft(read);
            }
        } catch {
            say('layout-error', 'อ่านผังไม่ได้ ลองโหลดใหม่');
        }
    }

    /**
     * Says what is wrong with the draft before the service is asked: a new part with no id.
     *
     * @returns {string|undefined}
     */
    function draftProblem(): string | undefined {
        const own = partsProblem();

        if (own) {
            return own;
        }
        for (const c of layoutDraft.centers) {
            if (marked.has(keyOf('center', undefined, c.id))) {
                continue;
            }
            for (const part of [ ...c.clinics ?? [], ...c.stations ]) {
                if (!part.id) {
                    return `มี${'lounge' in part ? 'สถานี' : 'คลินิก'}ใหม่ในศูนย์ ${c.name ?? c.id} ที่ยังไม่ได้ใส่ id`;
                }
            }
        }

        return undefined;
    }

    /**
     * Opens the review: every change of the draft.
     *
     * @returns {void}
     */
    function openReview(): void {
        const problem = draftProblem();

        if (problem) {
            say('layout-error', problem);

            return;
        }
        say('layout-error');
        $('layout-changes').replaceChildren(...diffList(layoutBase, effective()).map(d => el('li', { 'data-op': d.op }, describeDiff(d))));
        $('layout-refusals').hidden = true;
        $('layout-review').hidden = false;
    }

    /**
     * Shows the refusals of a save in the review and in a toast.
     *
     * @param {IRefusal[]} refusals - What the service refused, and why.
     * @returns {void}
     */
    function showRefusals(refusals: IRefusal[]): void {
        const box = $('layout-refusals');
        const texts = refusals.map(describeRefusal);

        box.replaceChildren(el('strong', {}, 'บันทึกไม่ได้'), el('ul', {}, ...texts.map(t => el('li', {}, t))));
        box.hidden = false;
        say('layout-error', `บันทึกไม่ได้: ${texts.join(' / ')}`);
    }

    /**
     * Lists the differences of the layout the other administrator saved, and of the draft, marking the parts both changed.
     *
     * @param {ILayoutRead} theirs - The layout as it is now.
     * @returns {void}
     */
    function openConflict(theirs: ILayoutRead): void {
        const other = diffList(layoutBase, theirs.layout);
        const mine = diffList(layoutBase, effective());
        const both = new Set(other.map(d => d.key).filter(k => mine.some(m => m.key === k)));
        const list = (diffs: IDiff[]) => diffs.map(d => el('li', { class: both.has(d.key) ? 'both' : '' },
            describeDiff(d), both.has(d.key) ? ' (ทั้งสองฝ่ายแก้ส่วนนี้)' : ''));

        $('layout-conflict-text').textContent = `ผังฉบับที่ ${theirs.version} ถูกบันทึกไปแล้วหลังจากที่คุณเริ่มร่าง `
            + 'ส่วนที่ทั้งสองฝ่ายแก้จะใช้ค่าของอีกฝ่าย';
        $('layout-theirs').replaceChildren(...list(other));
        $('layout-mine').replaceChildren(...list(mine));
        pendingTheirs = theirs;
        $('layout-review').hidden = true;
        $('layout-conflict').hidden = false;
    }

    /**
     * Puts the draft on the newer layout: what the draft changed is kept, except the parts the other administrator changed
     * too, which take their value.
     *
     * @returns {void}
     */
    function rebaseDraft(): void {
        const theirs = pendingTheirs;

        if (!theirs) {
            return;
        }

        const other = new Set(diffList(layoutBase, theirs.layout).map(d => d.key));
        const mine = diffList(layoutBase, effective()).filter(d => !other.has(d.key));
        const next = clone(theirs.layout);
        const place = (list: { id: string; }[], id: string, value: Record<string, unknown>) => {
            const at = list.findIndex(p => p.id === id);
            const part = { ...value, id };

            if (at < 0) {
                list.push(part);
            } else {
                list[at] = part;
            }
        };
        const lists: Record<string, 'clinics' | 'pathways' | 'stations'> = { clinic: 'clinics', pathway: 'pathways', station: 'stations' };
        const added: { id: string; kind: string; scope?: string; }[] = [];

        for (const d of mine) {
            const [ a, b ] = d.key.slice(d.kind.length + 1).split('/');
            const center = next.centers.find(c => c.id === a);
            const value = (d.after ?? {}) as Record<string, unknown>;

            if (d.kind === 'center') {
                if (d.op === 'remove') {
                    next.centers = next.centers.filter(c => c.id !== a);
                } else if (center) {
                    for (const f of [ 'name', 'pathway' ]) {
                        if (f in value) {
                            (center as unknown as Record<string, unknown>)[f] = value[f];
                        } else {
                            delete (center as unknown as Record<string, unknown>)[f];
                        }
                    }
                } else {
                    next.centers.push({ ...value, id: a ?? '', stations: [] } as ILCenter);
                }
            } else if (d.kind === 'stage') {
                if (d.op === 'remove') {
                    next.stages = next.stages.filter(s => s.id !== a);
                } else {
                    place(next.stages, a ?? '', value);
                }
            } else if (center && lists[d.kind]) {
                const name = lists[d.kind] as 'clinics' | 'pathways' | 'stations';
                const list = (center[name] ??= []) as { id: string; }[];

                if (d.op === 'remove') {
                    (center as unknown as Record<string, unknown>)[name] = list.filter(p => p.id !== b);
                } else {
                    place(list, b ?? '', value);
                }
            }
            if (d.op === 'add') {
                added.push({ id: d.kind === 'center' ? a ?? '' : b ?? a ?? '', kind: d.kind, ...d.kind === 'center' || d.kind === 'stage' ? {} : { scope: a ?? '' } });
            }
        }

        layoutRead = theirs;
        layoutBase = clone(theirs.layout);
        layoutDraft = next;
        marked = new Set();
        fresh = new WeakSet();
        takenOut = new Map();
        // What the draft added is new against the layout it now sits on.
        for (const part of added) {
            const center = part.kind === 'center' ? centerOf(part.id) : centerOf(part.scope);
            const found = part.kind === 'center' ? center : [ ...center?.clinics ?? [], ...center?.stations ?? [] ].find(p => p.id === part.id);

            if (found) {
                fresh.add(found);
            }
        }
        pendingTheirs = undefined;
        $('layout-conflict').hidden = true;
        if (!centerOf(selectedCenter)) {
            selectedCenter = layoutDraft.centers[0]?.id;
        }
        drawLayout();
        say('layout-error');
        say('layout-ok', 'ย้ายร่างของคุณไปบนผังฉบับใหม่แล้ว ตรวจอีกครั้งแล้วบันทึกได้เลย');
    }

    /**
     * Sends the draft with the version it was read at.
     *
     * @returns {Promise<void>}
     */
    async function saveDraft(): Promise<void> {
        if (saving || !layoutRead) {
            return;
        }
        saving = true;
        say('layout-ok');
        try {
            const result = await call('/layout', 'PUT', { layout: effective(), version: layoutRead.version });

            if (!result) {
                return;
            }

            const body = result.body as unknown as ILayoutRead & { refusals?: IRefusal[]; reason?: string; };

            if (result.status === 409) {
                openConflict(body);
            } else if (result.status === 422) {
                showRefusals(body.refusals ?? []);
            } else if (result.status >= 400) {
                say('layout-error', `บันทึกไม่ได้${body.reason ? `: ${body.reason}` : ' ลองใหม่'}`);
            } else {
                const n = diffList(layoutBase, effective()).length;

                startDraft(body);
                $('layout-review').hidden = true;
                say('layout-error');
                say('layout-ok', `บันทึกแล้ว ${n} การเปลี่ยนแปลง เป็นผังฉบับที่ ${body.version}`);
            }
        } catch {
            say('layout-error', 'บันทึกไม่สำเร็จ ลองใหม่');
        } finally {
            saving = false;
        }
    }

    /**
     * Wires the Layout tab.
     *
     * @returns {void}
     */
    function wireLayout(): void {
        $('layout-reload').addEventListener('click', loadLayout);
        $('layout-discard').addEventListener('click', () => {
            if (confirm('ทิ้งร่าง? การเปลี่ยนแปลงทั้งหมดในร่างจะหายไป')) {
                startDraft(layoutRead as ILayoutRead);
                say('layout-ok');
            }
        });
        $('layout-review-open').addEventListener('click', openReview);
        $('layout-review-close').addEventListener('click', () => {
            $('layout-review').hidden = true;
        });
        $('layout-review-back').addEventListener('click', () => {
            $('layout-review').hidden = true;
        });
        $('layout-save').addEventListener('click', saveDraft);
        $('layout-rebase').addEventListener('click', rebaseDraft);
        $('layout-conflict-discard').addEventListener('click', () => {
            const theirs = pendingTheirs;

            $('layout-conflict').hidden = true;
            pendingTheirs = undefined;
            if (theirs) {
                startDraft(theirs);
            }
        });
    }

    // ---------- The Layout tab's sub-tabs: questionnaires as cards, waiting videos as a table (same draft, same review) ----------

    /**
     * Shows one sub-tab of the Layout tab.
     *
     * @param {string} sub - `centers`, `questionnaires` or `videos`.
     * @returns {void}
     */
    function showSub(sub: string): void {
        $('panel-layout').dataset.sub = sub;
        for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('#layout-subtabs button'))) {
            button.setAttribute('aria-current', String(button.dataset.sub === sub));
        }
    }

    /**
     * Makes a text input bound to a value the draft holds, turning yellow when it differs from what the draft started from.
     *
     * @param {Object} options - Options.
     * @param {string} options.label - What the input is for.
     * @param {string} options.cls - Its class.
     * @param {string} options.value - Its value now.
     * @param {Function} options.was - What the value was when the draft started; unset for a new part.
     * @param {Function} options.set - Takes the value as it is typed.
     * @returns {HTMLInputElement}
     */
    function boundInput({ cls, label, set, value, was }: {
        cls: string; label: string; set: (v: string) => void; value: string; was: () => string | undefined;
    }): HTMLInputElement {
        const input = el('input', { 'aria-label': label, class: cls, type: 'text', value });
        const mark = () => input.classList.toggle('changed', was() !== undefined && was() !== input.value);

        mark();
        input.addEventListener('input', () => {
            set(input.value);
            mark();
            drawFoot();
        });

        return input;
    }

    /**
     * Makes the id cell of a part: the id as text once made, an input while the part is new.
     *
     * @param {Object} part - The draft part.
     * @param {boolean} isNew - Whether the draft made it.
     * @returns {HTMLElement}
     */
    function idField(part: { id: string; }, isNew: boolean): HTMLElement {
        if (!isNew) {
            return el('span', { class: 'locked', title: 'id ตายตัวเมื่อสร้างแล้ว' }, part.id);
        }

        const input = el('input', { 'aria-label': 'id', class: 'f-id', placeholder: 'a-z 0-9 -', type: 'text', value: part.id });

        input.addEventListener('input', () => {
            part.id = input.value.trim();
            drawFoot();
        });

        return input;
    }

    /**
     * Draws one questionnaire as a card: its id, its title and its questions with their two choices each.
     *
     * @param {ILQuestionnaire} q - The draft questionnaire.
     * @returns {HTMLElement}
     */
    function questionnaireCard(q: ILQuestionnaire): HTMLElement {
        const key = keyOf('questionnaire', undefined, q.id);
        const isNew = fresh.has(q);
        const baseQ = () => (baseParts().get(key)?.value.questions as ILQuestion[] | undefined);
        const head = el('div', { class: 'q-head' },
            el('label', {}, 'id', idField(q, isNew)),
            el('label', {}, 'ชื่อแบบสอบถาม', boundInput({
                cls: 'f-title', label: 'ชื่อแบบสอบถาม', set: v => {
                    q.title = v;
                }, value: q.title, was: () => baseParts().get(key)?.value.title as string | undefined
            })),
            removeButton(key, () => {
                (layoutDraft.questionnaires ??= []).splice(layoutDraft.questionnaires.indexOf(q), 1);
            }));
        const questions = q.questions.map((question, i) => {
            const wasQuestion = () => baseQ()?.[i];
            const row = el('div', { class: 'q-question', 'data-index': String(i) },
                boundInput({
                    cls: 'q-text', label: `คำถามที่ ${i + 1}`, set: v => {
                        question.text = v;
                    }, value: question.text, was: () => wasQuestion()?.text
                }),
                ...[ 0, 1 ].map(c => boundInput({
                    cls: `q-choice q-choice-${c}`, label: `ตัวเลือก ${c + 1} ของคำถามที่ ${i + 1}`, set: v => {
                        question.choices[c] = v;
                    }, value: question.choices[c] ?? '', was: () => wasQuestion()?.choices[c]
                })));
            const drop = el('button', { class: 'secondary remove-question', type: 'button', ...q.questions.length > 1 ? {} : { disabled: true } }, 'ลบคำถาม');

            drop.addEventListener('click', () => {
                q.questions.splice(i, 1);
                drawLayout();
            });
            row.append(drop);

            return row;
        });
        const add = el('button', { class: 'secondary add-question', type: 'button' }, '+ คำถาม');

        add.addEventListener('click', () => {
            q.questions.push({ choices: [ '', '' ], text: '' });
            drawLayout();
        });

        return el('section', {
            class: `q-card${isNew ? ' new' : ''}${marked.has(key) ? ' removing' : ''}`, 'data-id': q.id
        }, head, ...questions, add);
    }

    /**
     * Lists where a waiting video is the default, as the pathways of the draft say: a stage of a pathway of a center.
     *
     * @param {string} id - The video's id.
     * @returns {string}
     */
    function defaultsOf(id: string): string {
        return layoutDraft.centers.flatMap(c => (c.pathways ?? []).flatMap(p => p.stages.filter(s => s.defaultVideo === id)
            .map(s => `${stageName(s.id)} · ${p.name ?? p.id} (${c.name ?? c.id})`))).join(', ') || '—';
    }

    /**
     * Draws the waiting videos as a table: id, title, file path, and which stages play each by default.
     *
     * @returns {HTMLElement}
     */
    function videosTable(): HTMLElement {
        const body = el('tbody', { id: 'layout-video-rows' });

        for (const video of layoutDraft.videos ?? []) {
            const key = keyOf('video', undefined, video.id);
            const wasValue = (field: string) => baseParts().get(key)?.value[field] as string | undefined;

            body.append(el('tr', { class: `${fresh.has(video) ? 'new' : ''}${marked.has(key) ? ' removing' : ''}`, 'data-id': video.id },
                el('td', {}, idField(video, fresh.has(video))),
                el('td', {}, boundInput({
                    cls: 'f-title', label: 'ชื่อเรื่อง', set: v => {
                        video.title = v;
                    }, value: video.title, was: () => wasValue('title')
                })),
                el('td', {}, boundInput({
                    cls: 'f-file', label: 'ไฟล์', set: v => {
                        video.file = v;
                    }, value: video.file, was: () => wasValue('file')
                })),
                el('td', { class: 'f-defaults' }, defaultsOf(video.id)),
                el('td', {}, removeButton(key, () => {
                    (layoutDraft.videos ??= []).splice(layoutDraft.videos.indexOf(video), 1);
                }))));
        }

        return el('table', { class: 'lay-table' },
            el('thead', {}, el('tr', {}, ...[ 'id', 'ชื่อเรื่อง', 'ไฟล์ (พาธใต้ที่เก็บวิดีโอ)', 'เล่นอัตโนมัติที่ขั้น', '' ].map(t => el('th', { scope: 'col' }, t)))), body);
    }

    /**
     * Draws the questionnaires and the waiting videos from the draft.
     *
     * @returns {void}
     */
    function drawParts(): void {
        const addQuestionnaire = el('button', { id: 'layout-add-questionnaire', type: 'button' }, '+ แบบสอบถาม');
        const addVideo = el('button', { id: 'layout-add-video', type: 'button' }, '+ วิดีโอ');

        addQuestionnaire.addEventListener('click', () => {
            const q: ILQuestionnaire = { id: '', questions: [ { choices: [ '', '' ], text: '' } ], title: '' };

            fresh.add(q);
            (layoutDraft.questionnaires ??= []).push(q);
            drawLayout();
        });
        addVideo.addEventListener('click', () => {
            const video: ILVideo = { file: '', id: '', title: '' };

            fresh.add(video);
            (layoutDraft.videos ??= []).push(video);
            drawLayout();
        });
        $('layout-questionnaires').replaceChildren(
            el('div', { class: 'lay-section' }, el('h3', {}, 'แบบสอบถาม'), addQuestionnaire),
            el('p', { class: 'note' }, 'แต่ละคำถามมีตัวเลือกสองข้อ แบบสอบถามใหม่ส่งให้ผู้ป่วยได้ทันทีหลังบันทึก ไม่ต้องรีสตาร์ต'),
            ...(layoutDraft.questionnaires ?? []).map(questionnaireCard),
            ...(layoutDraft.questionnaires?.length ? [] : [ el('p', { class: 'empty' }, 'ยังไม่มีแบบสอบถาม') ]));
        $('layout-videos').replaceChildren(
            el('div', { class: 'lay-section' }, el('h3', {}, 'วิดีโอรอ'), addVideo),
            el('p', { class: 'note' }, 'หน้านี้แก้เฉพาะรายการ ไฟล์วิดีโอผู้ดูแลการติดตั้งเป็นผู้นำไปวางไว้เอง'),
            videosTable());
    }

    /**
     * Says what is wrong with a questionnaire or a video of the draft before the service is asked.
     *
     * @returns {string|undefined}
     */
    function partsProblem(): string | undefined {
        const live = effective();

        for (const q of live.questionnaires ?? []) {
            if (!q.id) {
                return 'มีแบบสอบถามใหม่ที่ยังไม่ได้ใส่ id';
            }
            if (!q.title.trim() || q.questions.some(x => !x.text.trim() || x.choices.some(c => !c.trim()))) {
                return `แบบสอบถาม ${q.id} ต้องมีชื่อ และทุกคำถามต้องมีข้อความกับตัวเลือกสองข้อ`;
            }
        }
        for (const v of live.videos ?? []) {
            if (!v.id) {
                return 'มีวิดีโอใหม่ที่ยังไม่ได้ใส่ id';
            }
            if (!v.title.trim() || !v.file.trim()) {
                return `วิดีโอ ${v.id} ต้องมีชื่อเรื่องและพาธไฟล์`;
            }
        }

        return undefined;
    }

    /**
     * Wires the sub-tabs of the Layout tab.
     *
     * @returns {void}
     */
    function wireParts(): void {
        showSub('centers');
        for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('#layout-subtabs button'))) {
            button.addEventListener('click', () => showSub(button.dataset.sub ?? 'centers'));
        }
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
        if (name === 'layout') {
            loadLayout();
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
    wireLayout();
    wireParts();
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
