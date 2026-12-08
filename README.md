# Profile Manager for Claude Code

Use several Claude Code accounts on one computer: each VS Code window can run a different account, while the chat history is
shared. Unofficial community extension by ZARSX - not made by or affiliated with Anthropic.

## Features
- **One account per window** - the sidebar "Claude Profiles" lists your accounts; click one to use it in this window
  (sets `CLAUDE_CONFIG_DIR` for this window's Claude panel and terminals). Other windows keep their own account.
- **Add / re-login / rename / remove** accounts from the sidebar or the status bar.
- **Terminal for any account** without switching the window.
- **Shared chat history** - history, settings, skills and plans live in `~/.claude-shared` and are linked into every profile.
- **Login guard** - every 5 seconds it keeps a safe copy (`.credentials.good.json`) of each account's login, and if a login of
  account A lands in B's folder it moves it back to A. Nothing is deleted; replaced files are kept as `.bak-` / `.moved-`.

## Where data is kept
`~/.claude-profile-<name>` per account (its own login), `~/.claude-shared` for the shared parts, and the account list in VS
Code's storage for this extension. Nothing leaves your computer.

## Good to know
- Claude logins end by themselves about 30 days after you log in (Anthropic's rule, recorded as `refreshTokenExpiresAt`).
  Then Claude asks you to log in again - that is not a bug of this extension.
- "Re-login" sets the current login aside (renamed to `.credentials.json.bak-relogin-...`) and asks you to log in again.
- The extension starts with VS Code (`*` activation) on purpose: it must set the account before the Claude Code extension starts.

## Moving from the old `zarsco.claude-manager`
Install this extension: it copies your saved account list from the old one. Then uninstall the old one and reload. While
both are installed this one stays inactive and shows a warning.

## Install
Marketplace: search "Profile Manager for Claude Code". From a file: `code --install-extension claude-profile-manager-1.3.0.vsix`
or Extensions view > ... > Install from VSIX.

## Build
`npx @vscode/vsce package --allow-star-activation`
