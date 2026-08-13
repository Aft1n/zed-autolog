# zed-autolog

AutoLog for Zed: press a shortcut and a log statement is inserted after the current statement — with the enclosing function name, `file:line`, and the variable the cursor is on. Select an expression first and it gets wrapped. Cursor on a function (name/params/arrow) and it logs the function, placed after it.

```
function getUser() {
    const user = await getUser();   ← cursor on `user`, ctrl-alt-l
    console.log("🔍 app.js:3 › getUser → ", user);
}
```

## Why a task, not extension code

Zed's extension API (zed_extension_api 0.7.0) ships languages, themes, snippets, debuggers, MCP servers — but not editor commands: no keybinding registration, no buffer access. See [Extension Capabilities](https://zed.dev/docs/extensions/capabilities). So the engine is an external process driven by a Zed task; the task's `save: "current"` saves the buffer first, the script edits the file on disk, and Zed reloads it.

JS/TS/JSX/TSX use **oxc-parser** (Rust, the parser behind rolldown/prettier v3) for an AST with exact source ranges. Other languages use token heuristics.

## Install

1. `npm install` (installs `oxc-parser`).
2. **Task** — merge `tasks/tasks.json` into `~/.config/zed/tasks.json` (`zed: open tasks`). Update the script path if the repo lives elsewhere.
3. **Keybinding** — merge `keymap.json` into `~/.config/zed/keymap.json` (`zed: open keymap`). Both hot-reload.
4. **Extension (optional)** — `zed: install dev extension` → this directory, for the `clog`/`cerr`/`cwarn`/`ctable` snippets.

## Shortcuts

| Key | Action |
|---|---|
| `ctrl-alt-l` | `console.log` (js) / `print` (py) / `var_dump` (php) / language default |
| `ctrl-alt-i` | `console.info` |
| `ctrl-alt-d` | `console.debug` |
| `ctrl-alt-w` | `console.warn` |
| `ctrl-alt-e` | `console.error` |
| `ctrl-alt-t` | `console.table` |
| `alt-shift-c` | comment all log lines |
| `alt-shift-u` | uncomment all log lines |
| `alt-shift-d` | delete all log lines |
| `ctrl-alt-.` | open `autolog.json` (the settings file) |

These are Zed tasks, so they also appear in the `task: spawn` modal, and each keybinding is editable in the keymap editor (`zed: open keymap`). Zed extensions can't add command-palette entries.

## Configuration

Edit `~/.config/zed/autolog.json` — auto-created on first run, hot-reloaded (no restart):

```json
{
  "quote": "\"",
  "prefix": "🔍 ",
  "suffix": "",
  "delimiter": " → ",
  "separator": " › ",
  "includeFilename": true,
  "includeLineNum": true,
  "includeFunction": true,
  "semicolon": true
}
```

Result: `console.log("🔍 app.js:42 › getUser → ", user);`

**How to open/edit it:**

- Press **`ctrl-alt-.`** — opens `autolog.json` directly in Zed.
- Or **`cmd+shift+p` → `task: spawn` → type `autolog`** → pick "autolog: open config".

> Zed extensions can't register custom command-palette entries, so `autolog` won't appear in the `cmd+shift+p` list itself — the keybinding is the direct path.

| Field | Effect | Example |
|---|---|---|
| `quote` | quote character for the message string | `"` `'` `` ` `` |
| `prefix` | text/emoji before the message | `"🔍 "` |
| `separator` | between `file:line` and the function name | `" › "` |
| `delimiter` | separator between label and value | `" → "` `": "` |
| `suffix` | text after the message label | `" ·"` |
| `includeFilename` / `includeLineNum` / `includeFunction` | message components | — |
| `semicolon` | trailing `;` on JS log statements | — |

## Value detection (JS/TS, AST)

- Cursor on `name` in `obj.user.name` → logs `obj.user.name`.
- Cursor on `getX` in `const a = getX()` → logs `getX()`.
- Cursor on a function name/params/`=>` → logs the function, placed after its statement (anonymous IIFEs get no value).
- Cursor on a keyword (`const`, `return`, …) → falls back to the enclosing statement's target.

## Languages (15)

AST: **js, ts, jsx, tsx**. Heuristic: **python, php, go, rust, ruby, java, zig, c, c++, c#, swift, kotlin, lua, shell**. Unknown extensions fall back to JS.

## Verify

```sh
node scripts/autolog.mjs --selftest   # 26 assertion cases
```
