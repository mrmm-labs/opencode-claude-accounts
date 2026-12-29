# Install opencode-claude-accounts

These instructions are designed for AI coding agents.

## Prerequisites

Before installing, verify you have OpenCode and Claude Code installed and authenticated.

### Check OpenCode version

```bash
opencode --version
```

You should see a version number (e.g., `1.2.28`).

### Check Claude Code credentials (macOS)

```bash
security find-generic-password -s "Claude Code-credentials" -w
```

If this returns credentials, you're authenticated. If it fails or returns nothing, try the fallback:

### Check Claude Code credentials (fallback for all platforms)

```bash
cat ~/.claude/.credentials.json
```

If this file exists and contains valid JSON, you're authenticated. If `CLAUDE_CONFIG_DIR` is set, check `$CLAUDE_CONFIG_DIR/.credentials.json` instead.

### If credentials don't exist

Run Claude Code to authenticate:

```bash
claude
```

This will prompt you to log in and store credentials in Keychain (macOS) or `~/.claude/.credentials.json` (other platforms; `$CLAUDE_CONFIG_DIR/.credentials.json` if `CLAUDE_CONFIG_DIR` is set).

## Installation

### Step 1: Download the release archive

Releases are published on [GitHub](https://github.com/mrmm-labs/opencode-claude-accounts/releases/latest), not on npm. Set `VERSION` to the newest one, without the `v`:

```bash
VERSION=5.6.0
DIR="$HOME/.local/share/opencode-plugins"
NAME="opencode-claude-accounts-$VERSION.tgz"
URL="https://github.com/mrmm-labs/opencode-claude-accounts/releases/download/v$VERSION"

mkdir -p "$DIR" && cd "$DIR" &&
  curl -fLO "$URL/$NAME" &&
  curl -fLO "$URL/$NAME.sha256" &&
  shasum -a 256 -c "$NAME.sha256" &&
  npm install --prefix "$DIR" --ignore-scripts "./$NAME"
```

`shasum` must print `OK`. If it doesn't, the install stops there: delete the archive and download it again. On Linux without `shasum`, use `sha256sum -c`.

### Step 2: Add it to the OpenCode configuration

The plugin is now in `~/.local/share/opencode-plugins/node_modules/opencode-claude-accounts`. Add that folder to `~/.config/opencode/opencode.json` as an absolute path.

OpenCode 2 reads `plugins`:

```json
{
  "plugins": [
    "/home/you/.local/share/opencode-plugins/node_modules/opencode-claude-accounts"
  ]
}
```

OpenCode 1 reads `plugin`, with the same path.

Or run this command to do it automatically. It also replaces an older entry that names the npm package. On OpenCode 1, change `'plugins'` to `'plugin'` in the first line. If your config is `opencode.jsonc`, edit it by hand instead.

```bash
node -e "
const key = 'plugins';
const fs = require('fs'), path = require('path'), home = require('os').homedir();
const p = path.join(home, '.config/opencode/opencode.json');
const dir = path.join(home, '.local/share/opencode-plugins/node_modules/opencode-claude-accounts');
const c = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p,'utf8')) : {};
const swap = e => Array.isArray(e) ? [swap(e[0]), ...e.slice(1)]
  : e && typeof e === 'object' ? {...e, package: swap(e.package)}
  : /^opencode-claude-accounts(@|$)/.test(e) ? dir : e;
for (const k of ['plugin', 'plugins']) if (Array.isArray(c[k])) c[k] = c[k].map(swap);
const list = c[key] || [];
const has = list.some(e => (Array.isArray(e) ? e[0] : e.package || e) === dir);
c[key] = has ? list : [...list, dir];
fs.mkdirSync(path.dirname(p), {recursive:true});
fs.writeFileSync(p, JSON.stringify(c, null, 2));
console.log('Added', dir, 'to', p);
"
```

### Step 3: Verification

Verify the plugin was added:

```bash
cat ~/.config/opencode/opencode.json
```

You should see the path in the list. Restart OpenCode to load it.

## Upgrading

Run step 1 again with the new `VERSION`, then restart OpenCode. The path stays the same, so the configuration doesn't change. To go back, do the same with the older version.

If your configuration still has `opencode-claude-accounts` or `opencode-claude-accounts@latest`, follow step 2 to replace it with the path.

## Done

The plugin is now installed and configured. When you run OpenCode, it will automatically use your Claude Code credentials — no separate login needed.

## Troubleshooting

If you encounter issues, see the [main README troubleshooting section](README.md#troubleshooting).
