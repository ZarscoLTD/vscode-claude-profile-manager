const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { linkProfile, saveAccountInfo, ensureProfileConfig, guardCredentials, moveForeignLogin, acceptLoginAccount } = require('./shared');

const OLD_ID = 'zarsco.claude-manager';

function activate(context) {
    const homeDir = os.homedir();
    const profilesConfigPath = path.join(context.globalStorageUri.fsPath, 'profiles.json');

    if (!fs.existsSync(context.globalStorageUri.fsPath)) {
        fs.mkdirSync(context.globalStorageUri.fsPath, { recursive: true });
    }

    // Two copies (the old zarsco.claude-manager and this one) would both set CLAUDE_CONFIG_DIR and both guard the logins.
    // Then this copy stays quiet and only tells the user.
    if (vscode.extensions.getExtension(OLD_ID)) {
        const msg = 'An older copy of this extension (zarsco.claude-manager) is installed. Disable or uninstall it, then reload - two copies would fight over the login.';
        vscode.window.showWarningMessage(msg);
        for (const id of ['claude-manager.action', 'claude-manager.quickSwitch', 'claude-manager.openTerminal', 'claude-manager.relogin', 'claude-manager.rename', 'claude-manager.remove']) {
            context.subscriptions.push(vscode.commands.registerCommand(id, () => vscode.window.showWarningMessage(msg)));
        }
        return;
    }

    // The extension ID changed (zarsco.claude-manager -> zarsx.claude-profile-manager), so VS Code gave it a new, empty storage
    // folder. Copy (never move) the saved account list from the old folder, so no account disappears from the list.
    if (!fs.existsSync(profilesConfigPath)) {
        const old = path.join(path.dirname(context.globalStorageUri.fsPath), OLD_ID, 'profiles.json');
        try { if (fs.existsSync(old)) fs.copyFileSync(old, profilesConfigPath); } catch (e) { /* start with the default list */ }
    }

    function pathExists(p) {
        try { fs.lstatSync(p); return true; } catch (e) { return false; }
    }

    // If the CLI is not installed, use the binary bundled with the Claude Code VS Code extension
    function getClaudeBinary() {
        const claudeExt = vscode.extensions.getExtension('anthropic.claude-code');
        if (claudeExt) {
            const bundled = path.join(claudeExt.extensionPath, 'resources', 'native-binary', 'claude');
            if (fs.existsSync(bundled)) return bundled;
        }
        return 'claude';
    }

    function getProfiles() {
        if (fs.existsSync(profilesConfigPath)) {
            try { return JSON.parse(fs.readFileSync(profilesConfigPath, 'utf8')); } catch (e) { return {}; }
        }
        return { "Default Profile": path.join(homeDir, '.claude') };
    }

    function saveProfiles(profiles) {
        fs.writeFileSync(profilesConfigPath, JSON.stringify(profiles, null, 2), 'utf8');
    }

    // Chat history is shared by all accounts, so every profile stays linked to the shared folder
    const sharedDir = path.join(homeDir, '.claude-shared');
    function linkAllProfiles() {
        const profiles = getProfiles();
        const active = getActiveProfileName(profiles);
        // Active profile first, so its data becomes the base of the shared folder
        const names = [active, ...Object.keys(profiles).filter(n => n !== active)];
        for (const name of names) {
            const dir = profiles[name];
            if (!dir) continue;
            try { linkProfile(dir, sharedDir); } catch (err) {
                vscode.window.showErrorMessage(`Could not share the chat history of "${name}": ${err.message}`);
            }
        }
    }

    // Change the ~/.claude.json account info along with the folder, otherwise /usage shows the old account
    const claudeJsonPath = path.join(homeDir, '.claude.json');
    // A switch only changes the account of THIS window (CLAUDE_CONFIG_DIR). The ~/.claude symlink never changes now:
    // changing the symlink made a chat that was already running (another window / an outside terminal) write its new
    // token into the new account's folder, which wiped that account's login (the old logout issue).
    function swapProfile(toDir, name) {
        return applyConfigDir(toDir, name);
    }

    // LOGOUT FIX: Give every account its own CLAUDE_CONFIG_DIR. Earlier everything wrote to one ~/.claude symlink,
    // so after a switch an old chat still running wrote its new (rotated) token into the new account's folder
    // and the old account was left with a dead token -> logged out a few days later. Now every process writes
    // only to its own account's folder, even if the window was not reloaded.
    // PER-WINDOW ACCOUNT: The Claude Code extension reads process.env of this same extension-host process,
    // so every VS Code window has its own CLAUDE_CONFIG_DIR = its own account. One window Santosh, another Dharmesh -
    // both chat panels at the same time, chats are the same in both through the shared folder.
    const WINDOW_KEY = 'claudeManager.windowProfile';
    const PENDING_LOGIN_KEY = 'claudeManager.pendingLogin';
    function applyConfigDir(dir, name) {
        if (!dir || !fs.existsSync(profilesConfigPath)) return false;
        try { ensureProfileConfig(claudeJsonPath, dir); } catch (err) {
            vscode.window.showWarningMessage('Could not create the profile config: ' + err.message);
            return false;
        }
        const changed = process.env.CLAUDE_CONFIG_DIR !== dir;
        process.env.CLAUDE_CONFIG_DIR = dir;                                   // this window's chat panel
        context.environmentVariableCollection.replace('CLAUDE_CONFIG_DIR', dir); // this window's terminals
        if (name) context.workspaceState.update(WINDOW_KEY, name);
        return changed;
    }

    // An old version put CLAUDE_CONFIG_DIR into the global settings, which forces all windows onto one
    // account - remove it
    async function removeGlobalConfigDirSetting() {
        const cfg = vscode.workspace.getConfiguration('claudeCode');
        const all = cfg.get('environmentVariables') || [];
        if (!all.some(e => e && e.name === 'CLAUDE_CONFIG_DIR')) return false;
        const inspected = cfg.inspect('environmentVariables');
        const globalList = (inspected && inspected.globalValue) || [];
        await cfg.update('environmentVariables', globalList.filter(e => e && e.name !== 'CLAUDE_CONFIG_DIR'), vscode.ConfigurationTarget.Global);
        return true;
    }

    // A running chat stays on the old login, so ask for a window reload
    async function offerReload(message) {
        const reload = 'Reload Window';
        const choice = await vscode.window.showInformationMessage(message, reload);
        if (choice === reload) vscode.commands.executeCommand('workbench.action.reloadWindow');
    }

    // This window's account (chosen earlier), otherwise the global default
    function getActiveProfileName(profiles) {
        const mine = context.workspaceState.get(WINDOW_KEY);
        if (mine && profiles[mine]) return mine;
        return getGlobalProfileName(profiles);
    }

    // The ~/.claude symlink account = default for new windows and outside terminals
    function getGlobalProfileName(profiles) {
        const baseClaudeDir = path.join(homeDir, '.claude');
        if (fs.existsSync(baseClaudeDir) && fs.lstatSync(baseClaudeDir).isSymbolicLink()) {
            const currentTarget = fs.readlinkSync(baseClaudeDir);
            for (const [name, pathStr] of Object.entries(profiles)) {
                if (currentTarget === pathStr) return name;
            }
        }
        return "Default Profile";
    }

    class ClaudeSidebarProvider {
        constructor() {
            this._onDidChangeTreeData = new vscode.EventEmitter();
            this.onDidChangeTreeData = this._onDidChangeTreeData.event;
        }

        refresh() {
            this._onDidChangeTreeData.fire();
            updateStatusBar();
        }

        getTreeItem(element) {
            return element;
        }

        getChildren(element) {
            if (element) return [];

            const profiles = getProfiles();
            const active = getActiveProfileName(profiles);
            const items = [];

            // 1. Add button at the top so accounts are easy to add
            const addButton = new vscode.TreeItem("➕ Add New Claude Account", vscode.TreeItemCollapsibleState.None);
            addButton.command = {
                command: 'claude-manager.action',
                title: 'Add Account',
                arguments: ['__ADD_NEW__']
            };
            items.push(addButton);

            // Spacer item that acts like a divider line
            const spacer = new vscode.TreeItem("---------------------------", vscode.TreeItemCollapsibleState.None);
            spacer.command = null;
            items.push(spacer);

            // 2. List of all accounts
            for (const name of Object.keys(profiles)) {
                const isActive = (name === active);
                const item = new vscode.TreeItem(
                    `${isActive ? '🟢' : '⚫'} ${name}`,
                    vscode.TreeItemCollapsibleState.None
                );
                const loggedIn = hasLogin(profiles[name]);
                const wrong = loggedIn && wrongAccountLogin(profiles[name]);
                const left = loggedIn ? daysLeft(profiles[name]) : null;
                if (left !== null && left <= WARN_DAYS) {
                    item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('errorForeground'));
                    item.tooltip = `Login ends in ${Math.max(left, 0)} day(s) - use Re-login to renew it for about 30 more days`;
                }
                item.description = (left !== null && left <= WARN_DAYS ? `⚠ login ends in ${Math.max(left, 0)} day(s) - Re-login  ` : '') +
                    (isActive ? "(Active in this window)" : "(Click: use in this window)") +
                    (!loggedIn ? " ⚠️ not logged in" : (wrong ? ` ⚠️ has the login of ${wrong}` : ""));
                if (!item.tooltip) item.tooltip = profiles[name];
                item.contextValue = isActive ? 'profile-active' : 'profile';
                item.profileName = name;
                item.command = {
                    command: 'claude-manager.action',
                    title: 'Switch Profile',
                    arguments: [name]
                };
                items.push(item);
            }

            return items;
        }
    }

    const sidebarProvider = new ClaudeSidebarProvider();
    vscode.window.registerTreeDataProvider('claudeProfilesView', sidebarProvider);
    linkAllProfiles();

    // On startup (before the Claude panel opens) set this window's account
    {
        const profiles = getProfiles();
        const name = getActiveProfileName(profiles);
        const dir = profiles[name];
        if (dir) {
            try { saveAccountInfo(claudeJsonPath, profiles[getGlobalProfileName(profiles)]); } catch (e) { /* ignore */ }
            applyConfigDir(dir, name);
        }
        removeGlobalConfigDirSetting().catch(() => {});
    }

    // Login guard: checks every 5 sec - if a profile gets a wrong account's login, move it to the right place at once
    const asked = new Set(); // ask only once per login
    function restoreAbandonedRenew() {
        for (const [name, dir] of Object.entries(getProfiles())) {
            const r = context.globalState.get('claudeManager.renew.' + name);
            if (!r) continue;
            const f = path.join(dir, '.credentials.json');
            if (hasLogin(dir)) { context.globalState.update('claudeManager.renew.' + name, undefined); continue; } // new login arrived
            if (Date.now() - r.at < 15 * 60000) continue;
            try {
                if (fs.existsSync(r.keep) && !fs.existsSync(f)) {
                    fs.copyFileSync(r.keep, f);
                    vscode.window.showInformationMessage(`No new login arrived for "${name}" - its previous login was put back.`);
                }
            } catch (e) { /* try again next round */ }
            context.globalState.update('claudeManager.renew.' + name, undefined);
        }
    }

    function runGuard() {
        restoreAbandonedRenew();
        let res;
        try { res = guardCredentials(getProfiles()); } catch (e) { return; } // another window may have fixed it at the same time
        if (res.msgs.length) {
            vscode.window.showWarningMessage('Claude login guard: ' + res.msgs.join(' '));
            sidebarProvider.refresh();
        }
        for (const p of res.pending) {
            const key = p.name + '|' + p.loginEmail;
            if (asked.has(key)) continue;
            asked.add(key);
            askWrongLogin(p);
        }
    }

    // The panel logged in with the wrong browser account (e.g. Abhishek in Default) -> ask the user
    async function askWrongLogin(p) {
        const wrong = 'Wrong - move it to the right profile';
        const right = `Correct - "${p.name}" now belongs to ${p.loginEmail}`;
        const choice = await vscode.window.showWarningMessage(
            `"${p.name}" is logged in as ${p.loginEmail}, but this profile belongs to ${p.profileEmail || 'another account'}.`,
            { modal: true, detail: 'If wrong, this login moves to its own profile and this profile gets its old login back (if one was saved). Nothing is deleted.' },
            wrong, right
        );
        const profiles = getProfiles();
        const dir = profiles[p.name];
        if (!dir) return;
        // If another window fixed it in the meantime, do nothing
        if (!guardCredentials(profiles).pending.some(x => x.name === p.name && x.loginEmail === p.loginEmail)) {
            sidebarProvider.refresh();
            return;
        }
        try {
            if (choice === wrong) {
                const msgs = [];
                moveForeignLogin(profiles, p.name, msgs);
                if (msgs.length) vscode.window.showInformationMessage(msgs.join(' '));
                const email = expectedEmail(dir);
                if (!hasLogin(dir)) {
                    vscode.window.showWarningMessage(`Now log in to "${p.name}" with ${email || 'the right account'} - first open that account on claude.ai in the browser.`);
                }
                offerReload('Login fixed. Reload the window so the Claude panel shows the new login.');
            } else if (choice === right) {
                acceptLoginAccount(dir);
            } // if dismissed, this window will not ask again (the sidebar keeps showing ⚠️)
        } catch (e) {
            vscode.window.showErrorMessage('Could not fix the login: ' + e.message);
        }
        sidebarProvider.refresh();
    }


    // Active account in the bottom status bar + click to switch/add
    const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    statusBarItem.command = 'claude-manager.quickSwitch';
    context.subscriptions.push(statusBarItem);

    const warnedExpiry = new Set();
    function updateStatusBar() {
        const active = getActiveProfileName(getProfiles());
        const left = daysLeft(getProfiles()[active] || '');
        const soon = left !== null && left <= WARN_DAYS;
        statusBarItem.text = soon ? `$(warning) Claude: ${active} - login ends in ${Math.max(left, 0)}d` : `$(account) Claude: ${active}`;
        statusBarItem.backgroundColor = soon ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
        if (soon && !warnedExpiry.has(active)) {
            warnedExpiry.add(active);
            vscode.window.showWarningMessage(`The Claude login of "${active}" ends in ${Math.max(left, 0)} day(s). Re-login now to get about 30 more days.`, 'Re-login now')
                .then(c => { if (c) vscode.commands.executeCommand('claude-manager.relogin', { profileName: active }); });
        }
        statusBarItem.tooltip = 'Switch / add a Claude account';
        statusBarItem.show();
    }
    updateStatusBar();

    // Guard + pending login - run after the status bar exists (refresh touches the status bar)
    runGuard();
    continuePendingLogin();
    const guardTimer = setInterval(runGuard, 5000);
    context.subscriptions.push({ dispose: () => clearInterval(guardTimer) });

    context.subscriptions.push(vscode.commands.registerCommand('claude-manager.quickSwitch', async function () {
        const profiles = getProfiles();
        const active = getActiveProfileName(profiles);
        const picks = Object.keys(profiles).map(name => ({
            label: `${name === active ? '$(check)' : '$(account)'} ${name}`,
            description: name === active ? '(Active in this window)' : '',
            target: name
        }));
        picks.push(
            { label: '', kind: vscode.QuickPickItemKind.Separator },
            { label: '$(add) Add New Claude Account', target: '__ADD_NEW__' },
            { label: '$(terminal) Terminal for any account (no switch)', manage: 'claude-manager.openTerminal' },
            { label: '$(key) Re-login (log in again)', manage: 'claude-manager.relogin' },
            { label: '$(edit) Rename Account', manage: 'claude-manager.rename' },
            { label: '$(trash) Remove Account', manage: 'claude-manager.remove' }
        );

        const choice = await vscode.window.showQuickPick(picks, { placeHolder: 'Choose or manage a Claude account' });
        if (choice && choice.manage) {
            vscode.commands.executeCommand(choice.manage);
        } else if (choice && choice.target !== active) {
            vscode.commands.executeCommand('claude-manager.action', choice.target);
        }
    }));

    let disposable = vscode.commands.registerCommand('claude-manager.action', async function (target) {
        // The ➕ button at the top of the sidebar comes without an argument
        if (!target) target = '__ADD_NEW__';
        if (target === "---------------------------") return;

        const baseClaudeDir = path.join(homeDir, '.claude');
        let profiles = getProfiles();

        // Safe automatic backup on very first click
        if (fs.existsSync(baseClaudeDir) && !fs.lstatSync(baseClaudeDir).isSymbolicLink()) {
            const backupDir = path.join(homeDir, '.claude-profile-default');
            if (!fs.existsSync(backupDir)) {
                try {
                    fs.renameSync(baseClaudeDir, backupDir);
                    profiles["Default Profile"] = backupDir;
                    saveProfiles(profiles);
                    fs.symlinkSync(backupDir, baseClaudeDir, 'dir');
                } catch (err) {
                    vscode.window.showErrorMessage('Backup failed: ' + err.message);
                    return;
                }
            }
        }

        if (target === '__ADD_NEW__') {
            const newName = await vscode.window.showInputBox({ prompt: "Enter a name for the new account:" });
            if (!newName || profiles[newName]) {
                vscode.window.showErrorMessage("Name already exists or is invalid!");
                return;
            }

            const cleanName = newName.replace(/[^a-zA-Z0-9]/g, "_");
            const newDirPath = path.join(homeDir, `.claude-profile-${cleanName}`);
            fs.mkdirSync(newDirPath, { recursive: true });

            profiles[newName] = newDirPath;
            saveProfiles(profiles);
            linkAllProfiles();

            // Move this window to the new profile, then log in from the Claude panel after a reload
            swapProfile(newDirPath, newName);
            sidebarProvider.refresh();
            askPanelLogin(newName);

        } else {
            // Profile Switch Logic
            try {
                linkAllProfiles();
                swapProfile(profiles[target], target);
                sidebarProvider.refresh();

                // If this profile has no login, log in from the Claude panel after a reload
                if (!hasLogin(profiles[target])) {
                    askPanelLogin(target);
                } else {
                    offerReload(`Switched to: ${target}. Reload the window for the new account, then open your old chat from the chat history.`);
                }
            } catch (err) {
                vscode.window.showErrorMessage("Switch error: " + err.message);
            }
        }
    });

    context.subscriptions.push(disposable);

    // An empty token (Claude Code clears tokens when a refresh fails) also counts as not logged in
    // Claude logins end about 30 days after logging in (refreshTokenExpiresAt in .credentials.json). Days left, or null.
    function daysLeft(dir) {
        try {
            const c = JSON.parse(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8')).claudeAiOauth;
            if (!c || !c.refreshToken || !c.refreshTokenExpiresAt) return null;
            return Math.floor((c.refreshTokenExpiresAt - Date.now()) / 86400000);
        } catch (e) { return null; }
    }
    const WARN_DAYS = 7;

    function hasLogin(dir) {
        try {
            const c = JSON.parse(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8'));
            return !!(c.claudeAiOauth && c.claudeAiOauth.refreshToken);
        } catch (e) { return false; }
    }

    // If the login (token) belongs to another account, return that account's email, otherwise null.
    // Only caught when the token has an accountUuid that does not match the profile's .account-info.json.
    function wrongAccountLogin(dir) {
        try {
            const tokenAcct = JSON.parse(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8')).claudeAiOauth.accountUuid;
            const info = JSON.parse(fs.readFileSync(path.join(dir, '.account-info.json'), 'utf8'));
            if (!tokenAcct || !info.accountUuid || tokenAcct === info.accountUuid) return null;
            for (const other of Object.values(getProfiles())) {
                try {
                    const o = JSON.parse(fs.readFileSync(path.join(other, '.account-info.json'), 'utf8'));
                    if (o.accountUuid === tokenAcct) return o.emailAddress;
                } catch (e) { /* skip */ }
            }
            return 'another account';
        } catch (e) { return null; }
    }

    // The profile's email (the account it should be logged in with)
    function expectedEmail(dir) {
        for (const f of ['.account-info.json', '.claude.json']) {
            try {
                const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
                const a = f === '.claude.json' ? j.oauthAccount : j;
                if (a && a.emailAddress) return a.emailAddress;
            } catch (e) { /* next */ }
        }
        return null;
    }

    // LOGIN FROM THE CLAUDE PANEL: the Claude Code extension writes the login token into the
    // process.env.CLAUDE_CONFIG_DIR folder. Reloading the window starts it on this profile's folder
    // (our extension runs before Claude), then the panel shows "not logged in" -> log in there.
    async function askPanelLogin(name) {
        const dir = getProfiles()[name];
        const email = dir && expectedEmail(dir);
        const reload = 'Reload and Log In';
        context.workspaceState.update(PENDING_LOGIN_KEY, name);
        const choice = await vscode.window.showWarningMessage(
            `"${name}" is not logged in. The window will reload, then log in from the Claude panel.`,
            { modal: true, detail: `Before logging in, be signed in to claude.ai in the browser with ${email || 'the right account'} - ` +
                `whichever account is open in the browser is the one that gets logged in.` },
            reload
        );
        if (choice === reload) vscode.commands.executeCommand('workbench.action.reloadWindow');
    }

    // After a reload: if the login is still pending, open the Claude panel and remind the user
    async function continuePendingLogin() {
        const name = context.workspaceState.get(PENDING_LOGIN_KEY);
        if (!name) return;
        const dir = getProfiles()[name];
        if (!dir || hasLogin(dir) || name !== getActiveProfileName(getProfiles())) {
            context.workspaceState.update(PENDING_LOGIN_KEY, undefined);
            return;
        }
        const email = expectedEmail(dir);
        try { await vscode.commands.executeCommand('claude-vscode.editor.openLast'); } catch (e) { /* panel did not open */ }
        vscode.window.showInformationMessage(
            `Log in for "${name}" in the Claude panel${email ? ' (' + email + ')' : ''}. Open that same account in the browser first.`);
    }

    // Parallel use: open a Claude terminal for any account without switching.
    // Each terminal runs on its own CLAUDE_CONFIG_DIR; chats look the same everywhere through the shared folder.
    context.subscriptions.push(vscode.commands.registerCommand('claude-manager.openTerminal', async function (item) {
        const name = await resolveProfileName(item, 'Open a Claude terminal for which account?');
        if (!name) return;
        const dir = getProfiles()[name];
        if (!dir) return;
        try { linkProfile(dir, sharedDir); ensureProfileConfig(claudeJsonPath, dir); } catch (e) { /* ignore */ }
        const terminal = vscode.window.createTerminal({ name: `Claude: ${name}`, env: { CLAUDE_CONFIG_DIR: dir } });
        terminal.show();
        terminal.sendText(hasLogin(dir) ? `"${getClaudeBinary()}" --resume` : `"${getClaudeBinary()}" /login`);
    }));

    // The sidebar passes an item; the status bar / command palette pass nothing, so show a list
    async function resolveProfileName(item, placeHolder) {
        if (item && item.profileName) return item.profileName;
        const choice = await vscode.window.showQuickPick(Object.keys(getProfiles()), { placeHolder });
        return choice;
    }

    // Re-login: keep the old login under a backup name (not deleted), move the window to that profile, log in from the Claude panel
    context.subscriptions.push(vscode.commands.registerCommand('claude-manager.relogin', async function (item) {
        const name = await resolveProfileName(item, 'Log in again to which account?');
        if (!name) return;
        const profiles = getProfiles();
        const dir = profiles[name];
        if (!dir) return;
        if (hasLogin(dir)) {
            const ok = 'Yes, log in again';
            const c = await vscode.window.showWarningMessage(
                `"${name}" is already logged in. Back up the current login and log in again?`, { modal: true }, ok);
            if (c !== ok) return;
            const f = path.join(dir, '.credentials.json');
            const keep = `${f}.bak-relogin-${new Date().toISOString().replace(/[:.]/g, '-')}`;
            fs.renameSync(f, keep);
            // no new login within 15 minutes (cancelled, wrong browser account ...): the old login comes back by itself
            context.globalState.update('claudeManager.renew.' + name, { keep, at: Date.now() });
        }
        linkAllProfiles();
        swapProfile(dir, name);
        sidebarProvider.refresh();
        askPanelLogin(name);
    }));

    // Rename: only the name changes, the folder and login stay the same
    context.subscriptions.push(vscode.commands.registerCommand('claude-manager.rename', async function (item) {
        const oldName = await resolveProfileName(item, 'Rename which account?');
        if (!oldName) return;
        const profiles = getProfiles();
        const newName = await vscode.window.showInputBox({
            prompt: `Enter a new name for "${oldName}":`,
            value: oldName,
            validateInput: v => (!v.trim() ? 'Name cannot be empty' : (v.trim() !== oldName && profiles[v.trim()] ? 'This name already exists' : null))
        });
        if (!newName || newName.trim() === oldName) return;

        // Build a new object to keep the same order
        const updated = {};
        for (const [name, dir] of Object.entries(profiles)) {
            updated[name === oldName ? newName.trim() : name] = dir;
        }
        saveProfiles(updated);
        sidebarProvider.refresh();
        vscode.window.showInformationMessage(`"${oldName}" is now named "${newName.trim()}".`);
    }));

    // Remove: the active account cannot be removed, switch to another one first
    context.subscriptions.push(vscode.commands.registerCommand('claude-manager.remove', async function (item) {
        const name = await resolveProfileName(item, 'Remove which account?');
        if (!name) return;
        const profiles = getProfiles();
        if (name === getActiveProfileName(profiles)) {
            vscode.window.showErrorMessage(`"${name}" is active right now. Switch to another account first, then remove it.`);
            return;
        }

        const dir = profiles[name];
        const listOnly = 'Remove from list only';
        const withData = 'Remove from list + delete login data';
        // Data is deleted only for profile folders this extension created
        const canDeleteData = path.basename(dir).startsWith('.claude-profile-') && path.dirname(dir) === homeDir;
        const options = canDeleteData ? [listOnly, withData] : [listOnly];
        const choice = await vscode.window.showWarningMessage(
            `Remove the "${name}" account?`,
            { modal: true, detail: `Folder: ${dir}` },
            ...options
        );
        if (!choice) return;

        delete profiles[name];
        saveProfiles(profiles);
        if (choice === withData) {
            try {
                fs.rmSync(dir, { recursive: true, force: true });
            } catch (err) {
                vscode.window.showErrorMessage('Could not delete the folder: ' + err.message);
            }
        }
        sidebarProvider.refresh();
        vscode.window.showInformationMessage(`"${name}" removed.`);
    }));
}

function deactivate() {}

module.exports = { activate, deactivate };
