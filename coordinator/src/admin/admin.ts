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
     * @returns {Promise<Object|undefined>} The body, or nothing when the page was shown refused instead.
     */
    async function api<T>(path: string): Promise<T | undefined> {
        const token = sessionStorage.getItem(TOKEN_KEY);

        if (!token) {
            showRefused('ยังไม่ได้เข้าสู่ระบบ ให้เข้าสู่ระบบที่หน้าจอผู้ประสานงาน แล้วกดปุ่ม "จัดการระบบ"');

            return undefined;
        }

        const response = await fetch(`admin/api${path}`, { headers: { Authorization: `Bearer ${token}` } });

        if (response.status === 401 || response.status === 403) {
            const body = await response.json().catch(() => ({})) as { error?: string; };

            showRefused(REFUSALS[body.error ?? ''] ?? 'เข้าหน้านี้ไม่ได้');

            return undefined;
        }
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        return await response.json() as T;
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
                    cell(entry.who === 'command-line' ? 'บรรทัดคำสั่ง' : entry.who, 'who'),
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
     * Opens a tab. Only History works yet; the others say they are coming.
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
        const me = await api<{ id: string; name?: string; }>('/me').catch(() => undefined);

        if (!me) {
            if (!$('refused').hidden) {
                return;
            }
            showRefused('ติดต่อระบบไม่ได้ ลองเปิดหน้านี้ใหม่');

            return;
        }

        const who = me.name || me.id;

        $('refused').hidden = true;
        $('admin').hidden = false;
        $('head').hidden = false;
        $('who-name').textContent = who;
        $('who-avatar').textContent = Array.from(who.trim())[0] ?? '';
        showTab('history');
    }

    document.querySelectorAll<HTMLElement>('#tabs button').forEach(b => {
        b.addEventListener('click', () => showTab(b.dataset.tab ?? 'history'));
    });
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
