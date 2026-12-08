const fs = require('fs');
const path = require('path');

// These items are shared by all accounts (chat history, settings, skills).
// The login (.credentials.json) and the account usage-limit files stay separate in each profile.
const SHARED_DIRS = ['projects', 'file-history', 'todos', 'plans', 'session-env', 'shell-snapshots',
    'skills', 'plugins', 'agents', 'commands', 'output-styles'];
const SHARED_FILES = ['history.jsonl', 'settings.json', 'CLAUDE.md'];
const MARKER = '.shared-linked';

function pathExists(p) {
    try { fs.lstatSync(p); return true; } catch (e) { return false; }
}

// Merge src data into dst. For chat (.jsonl) files only new lines are appended;
// for other files that exist in both places the dst copy is kept (or the src copy when preferSrc is set).
function mergeInto(src, dst, preferSrc) {
    const st = fs.lstatSync(src);
    if (st.isDirectory()) {
        if (!pathExists(dst)) { fs.cpSync(src, dst, { recursive: true }); return; }
        if (!fs.statSync(dst).isDirectory()) return;
        for (const name of fs.readdirSync(src)) {
            mergeInto(path.join(src, name), path.join(dst, name), preferSrc);
        }
    } else if (st.isFile()) {
        if (!pathExists(dst)) { fs.copyFileSync(src, dst); return; }
        if (src.endsWith('.jsonl')) {
            const existing = new Set(fs.readFileSync(dst, 'utf8').split('\n'));
            const extra = fs.readFileSync(src, 'utf8').split('\n').filter(l => l && !existing.has(l));
            if (extra.length) {
                const cur = fs.readFileSync(dst, 'utf8');
                fs.appendFileSync(dst, (cur && !cur.endsWith('\n') ? '\n' : '') + extra.join('\n') + '\n');
            }
        } else if (preferSrc) {
            fs.copyFileSync(src, dst);
        }
    }
}

// Link the profile's chat history etc. to the shared folder with symlinks.
// The first time, the profile's old data is merged into the shared folder and the original goes to a backup.
function linkProfile(profileDir, sharedDir) {
    if (!fs.existsSync(profileDir)) return;
    fs.mkdirSync(sharedDir, { recursive: true });
    // If the marker exists the profile was already linked; a real file found now is a new edit
    // made in this profile (e.g. an atomic save of settings.json), so that copy wins
    const alreadyLinked = fs.existsSync(path.join(profileDir, MARKER));
    const backupRoot = path.join(sharedDir, '.backup', path.basename(profileDir) + '-' + Date.now());

    for (const item of [...SHARED_DIRS, ...SHARED_FILES]) {
        const isDir = SHARED_DIRS.includes(item);
        const local = path.join(profileDir, item);
        const target = path.join(sharedDir, item);

        if (pathExists(local)) {
            if (fs.lstatSync(local).isSymbolicLink()) {
                if (fs.readlinkSync(local) === target) continue;
                fs.unlinkSync(local);
            } else if (!pathExists(target)) {
                fs.renameSync(local, target);
            } else {
                mergeInto(local, target, alreadyLinked);
                fs.mkdirSync(backupRoot, { recursive: true });
                fs.renameSync(local, path.join(backupRoot, item));
            }
        }

        if (!pathExists(target)) {
            if (isDir) fs.mkdirSync(target, { recursive: true });
            else if (item === 'history.jsonl') fs.writeFileSync(target, '');
            else continue; // settings.json / CLAUDE.md does not exist anywhere yet, so no link is needed
        }
        fs.symlinkSync(target, local, isDir ? 'dir' : 'file');
    }
    fs.writeFileSync(path.join(profileDir, MARKER), '');
}

// Claude Code keeps the account identity (email, org) in "oauthAccount" of ~/.claude.json,
// not in the ~/.claude/ folder. So on a switch it must also be saved/restored with the profile.
const ACCOUNT_FILE = '.account-info.json';

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJsonAtomic(file, data) {
    const tmp = file + '.claude-manager.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
}

// Save the current account info of the profile being left into its folder
function saveAccountInfo(claudeJsonPath, profileDir) {
    if (!fs.existsSync(claudeJsonPath)) return;
    const account = readJson(claudeJsonPath).oauthAccount;
    if (account) writeJsonAtomic(path.join(profileDir, ACCOUNT_FILE), account);
}

// Put the account info of the profile being switched to into ~/.claude.json.
// If no info is saved, remove the old one so Claude Code reads the right account from the login itself.
function restoreAccountInfo(claudeJsonPath, profileDir) {
    if (!fs.existsSync(claudeJsonPath)) return;
    const config = readJson(claudeJsonPath);
    const saved = path.join(profileDir, ACCOUNT_FILE);
    if (fs.existsSync(saved)) config.oauthAccount = readJson(saved);
    else delete config.oauthAccount;
    writeJsonAtomic(claudeJsonPath, config);
}

// Each profile has its own .claude.json (the CLAUDE_CONFIG_DIR one). If missing, create it from ~/.claude.json
// and put this profile's account into it.
function ensureProfileConfig(claudeJsonPath, profileDir) {
    const own = path.join(profileDir, '.claude.json');
    if (fs.existsSync(own)) return;
    let config = {};
    try { if (fs.existsSync(claudeJsonPath)) config = readJson(claudeJsonPath); } catch (e) { config = {}; }
    const saved = path.join(profileDir, ACCOUNT_FILE);
    if (fs.existsSync(saved)) config.oauthAccount = readJson(saved);
    else delete config.oauthAccount;
    writeJsonAtomic(own, config);
}

// ---------------- LOGIN GUARD ----------------
// Keep each profile's last good login in .credentials.good.json. If a profile's .credentials.json
// gets another account's token (token accountUuid != the profile's .account-info.json),
// move that token to its own account's folder and restore this profile's saved login.
// Nothing is deleted - any file moved aside stays in place as .bak-/.moved-.
const CREDS = '.credentials.json';
const GOOD = '.credentials.good.json';

function readCreds(file) {
    try {
        const c = readJson(file);
        const o = c && c.claudeAiOauth;
        if (!o || !o.refreshToken || !o.accessToken) return null;
        return c;
    } catch (e) { return null; }
}

// A profile's account comes from two places: .account-info.json (the account assigned to this profile - "info")
// and the profile's own .claude.json (written by Claude itself on login - "cfg")
function accountOf(dir, file) {
    try {
        const j = readJson(path.join(dir, file));
        const a = file === '.claude.json' ? j.oauthAccount : j;
        return a && a.accountUuid ? a : null;
    } catch (e) { return null; }
}

function writeCredsAtomic(file, data) {
    const tmp = file + '.claude-manager.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, file);
}

function stamp() {
    return new Date().toISOString().replace(/[:.]/g, '-');
}

function saveGood(dir, creds) {
    const goodFile = path.join(dir, GOOD);
    let same = false;
    try { same = fs.readFileSync(goodFile, 'utf8') === JSON.stringify(creds); } catch (e) { /* does not exist */ }
    if (!same) writeCredsAtomic(goodFile, creds);
}

function ownerMap(profiles) {
    const m = {};
    for (const [n, d] of Object.entries(profiles)) {
        const a = d && (accountOf(d, ACCOUNT_FILE) || accountOf(d, '.claude.json'));
        if (a) m[a.accountUuid] = n;
    }
    return m;
}

// Move a wrong account's login from this profile to its own profile, and restore this profile's saved login.
function moveForeignLogin(profiles, name, msgs) {
    const dir = profiles[name];
    const credFile = path.join(dir, CREDS);
    const creds = readCreds(credFile);
    if (!creds) return;
    const tok = creds.claudeAiOauth.accountUuid;
    const info = accountOf(dir, ACCOUNT_FILE);
    const ownId = info ? info.accountUuid : null;
    const ts = stamp();
    const targetName = ownerMap(profiles)[tok];
    if (targetName && targetName !== name) {
        const tDir = profiles[targetName];
        const tFile = path.join(tDir, CREDS);
        const tCreds = readCreds(tFile);
        const tTok = tCreds && tCreds.claudeAiOauth.accountUuid;
        const tWrong = tCreds && tTok && tTok !== tok;
        const newer = !tCreds || tWrong || (creds.claudeAiOauth.expiresAt || 0) > (tCreds.claudeAiOauth.expiresAt || 0);
        if (newer) {
            if (fs.existsSync(tFile)) fs.copyFileSync(tFile, `${tFile}.bak-${ts}`);
            writeCredsAtomic(tFile, creds);
            writeCredsAtomic(path.join(tDir, GOOD), creds);
            msgs.push(`"${name}" had the login of "${targetName}" - moved it to "${targetName}".`);
        }
    }

    // The wrong one stays here as .moved-
    fs.renameSync(credFile, `${credFile}.moved-${ts}`);
    // If the profile's .claude.json also has the wrong account, put the right one back
    const cfgFile = path.join(dir, '.claude.json');
    if (info) {
        try {
            const cfg = readJson(cfgFile);
            if (cfg.oauthAccount && cfg.oauthAccount.accountUuid !== ownId) {
                fs.copyFileSync(cfgFile, `${cfgFile}.bak-${ts}`);
                cfg.oauthAccount = info;
                writeJsonAtomic(cfgFile, cfg);
            }
        } catch (e) { /* no .claude.json */ }
    }
    const good = readCreds(path.join(dir, GOOD));
    const goodTok = good && good.claudeAiOauth.accountUuid;
    if (good && (!goodTok || !ownId || goodTok === ownId)) {
        writeCredsAtomic(credFile, good);
        msgs.push(`Restored the own login of "${name}".`);
    } else {
        msgs.push(`No saved login found for "${name}" - please log in to it${info && info.emailAddress ? ' with ' + info.emailAddress : ''}.`);
    }
}

// profiles: { name: folder }.
// Returns { msgs: what was fixed, pending: [{name, loginEmail, profileEmail}] to ask the user about }
function guardCredentials(profiles) {
    const msgs = [];
    const pending = [];
    for (const [name, dir] of Object.entries(profiles)) {
        if (!dir || !fs.existsSync(dir)) continue;
        const credFile = path.join(dir, CREDS);
        const creds = readCreds(credFile);
        if (!creds) continue;
        const tok = creds.claudeAiOauth.accountUuid || null;
        const info = accountOf(dir, ACCOUNT_FILE);
        const cfg = accountOf(dir, '.claude.json');
        const own = info || cfg;

        // Login of the right account (or an old token without accountUuid) -> keep it safe
        if (!tok || !own || tok === own.accountUuid) { saveGood(dir, creds); continue; }

        // Written just now -> wait: on login Claude writes the token first and .claude.json a little later
        try { if (Date.now() - fs.statSync(credFile).mtimeMs < 20000) continue; } catch (e) { continue; }

        // Someone logged in to another account in this profile itself (Claude panel/terminal) -> ask the user,
        // change nothing on our own and do not make a safe copy of it
        if (cfg && tok === cfg.accountUuid) {
            pending.push({ name, loginEmail: cfg.emailAddress, profileEmail: info && info.emailAddress });
            continue;
        }

        // Another process wrote a wrong token into this folder (the old symlink bug) -> fix it right away
        moveForeignLogin(profiles, name, msgs);
    }
    return { msgs, pending };
}

// The user said "yes, this profile now belongs to this new account"
function acceptLoginAccount(dir) {
    const cfg = accountOf(dir, '.claude.json');
    if (!cfg) return;
    const infoFile = path.join(dir, ACCOUNT_FILE);
    if (fs.existsSync(infoFile)) fs.copyFileSync(infoFile, `${infoFile}.bak-${stamp()}`);
    writeJsonAtomic(infoFile, cfg);
}

module.exports = { linkProfile, saveAccountInfo, restoreAccountInfo, ensureProfileConfig, guardCredentials, moveForeignLogin, acceptLoginAccount, SHARED_DIRS, SHARED_FILES };
