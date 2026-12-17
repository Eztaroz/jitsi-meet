// The admin page's script (ADR 0030). TypeScript, like the screen's: the service strips its types once and serves it as
// JavaScript, so there is no build step. Its text is Thai, by design (CLAUDE.md).
(() => {
    const TOKEN_KEY = 'coordinator-token';

    /** What the History tab keeps of an audit entry of an account. */
    interface IHistoryEntry {
        action: 'add' | 'admin' | 'remove' | 'unadmin';
        after: IAccountState | null;
        at: string;
        before: IAccountState | null;
        target: string;
        who: string;
    }

    /** An account as the Accounts tab lists it. */
    interface IAccount {
        administrator: boolean;
        lastChange: { action: IHistoryEntry['action']; at: string; who: string; } | null;
        name: string | null;
        roles: string[];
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
        remove: 'ลบบัญชี',
        unadmin: 'ถอนสิทธิ์ผู้ดูแลระบบ'
    };

    /** Why adding, switching or removing an account is refused, in words. */
    const ACCOUNT_REFUSALS: Record<string, string> = {
        account_exists: 'รหัสพนักงานนี้มีบัญชีอยู่แล้ว',
        last_administrator: 'นี่คือผู้ดูแลระบบคนสุดท้าย ต้องมีผู้ดูแลระบบอย่างน้อยหนึ่งคน',
        malformed_staff_id: 'รหัสพนักงานใช้ไม่ได้ ใช้ได้เฉพาะตัวอักษร ตัวเลข จุด ขีดกลาง และขีดล่าง ยาวไม่เกิน 64 ตัว'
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
     * @param {IAccountState|null} state - What it was; nothing when it did not exist.
     * @returns {string}
     */
    function describeState(state: IAccountState | null): string {
        if (!state) {
            return '—';
        }

        return [ state.name, state.administrator ? 'ผู้ดูแลระบบ' : 'ไม่ใช่ผู้ดูแลระบบ' ].filter(Boolean).join(' · ');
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
                    cell(`${ACTIONS[entry.action] ?? entry.action} ${entry.target}`, 'what'),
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

    let me = '';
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
                cell(a.roles.length ? a.roles.join(', ') : '—', 'muted'),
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
     * Opens a tab. Only Accounts and History work yet; the others say they are coming.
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
            loadAccounts();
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
