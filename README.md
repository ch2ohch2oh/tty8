# tty8

A minimal terminal workbench with a UI modelled on [tty7](https://github.com/l0ng-ai/tty7).
Tauri 2 (Rust PTYs) + xterm.js (WebGL).

> [!NOTE]
> For learning purposes only, not a production terminal.

![tty8 running nvim in dark mode](assets/screenshot.png)

- Tab sidebar grouped by git repository, with branch and `+added −deleted`
- Tab titles from the running program (agents like Claude Code / Codex get an avatar and their task title)
- Status dot: pulsing while a command runs, ring when it finished in a background tab
- Light / dark / system appearance (View → Appearance)

```sh
npm install
npx tauri dev     # run
npx tauri build   # .app / .dmg
```

| Keys | |
| --- | --- |
| ⌘T / ⌘W | new tab (in current dir) / close tab |
| ⌘1…9, ⌘⇧[ ⌘⇧] | switch tabs |
| ⌘\ or ⌘B | toggle sidebar |
| ⌘P | search tabs |
| ⌘K | clear |
| ⌘+ / ⌘− / ⌘0 | font size |

## How it works

```
                              ┌────── PTY (kernel) ──────┐
xterm.js  ⇄  Rust backend  ⇄  │  manager  ⇄  subsidiary  │  ⇄  shell
                              └──────────────────────────┘
```

The shell sees a real terminal. tty8 is everything on the manager end.
Quitting tty8 closes the manager, so shells die.

**vs Ghostty and tmux**

Ghostty is the same shape as tty8: each tab owns a PTY in-process, so quitting
kills the shells. It emulates natively (Zig, Metal) where tty8 uses xterm.js.

tmux adds two things. A server process owns the PTYs and clients attach over a
socket, so shells outlive the window. It also emulates each pane itself and
redraws one combined screen to the outer terminal.

```
tty8:     xterm.js (emulator, webview) ⇄ Rust (pipe) ⇄ PTY ⇄ shell

ghostty:  libghostty (emulator + Metal renderer)     ⇄ PTY ⇄ shell

tmux:     terminal ⇄ client ⇄ socket ⇄ server (emulator per pane) ⇄ PTY ⇄ shell
                                       └─────── survives detach / quit ───────┘
```

**Flows**

| Flow | Path |
| --- | --- |
| New tab | `pty_spawn` → openpty + `$SHELL -l` → pane id |
| Input / resize | `pty_write` / `pty_resize` → PTY |
| Output | PTY → reader thread → Channel (raw bytes) → `term.write` |
| Poll (1.2 s) | `pty_info` → cwd, foreground process, git → sidebar |
| Exit | EOF → remove pane → `pty-exit` → close tab |

**Code**

- `src-tauri/src/main.rs`: the PTY host. `Panes` maps pane id → PTY, writer,
  child. Foreground process via `tcgetpgrp`, cwd via libproc, git via the `git`
  CLI (cached 2.5 s).
- `src/main.js`: tab array, one xterm per tab, sidebar render, shortcuts.
  Tabs group by repo. Title = program's OSC title › program name › cwd.
- `src/style.css`: tty7's design tokens (colours, 48px bands, 30px rows).

## Not yet

- Sessions survive quit → move `Panes` into a daemon.
- Exit codes / agent "waiting" → shell integration (OSC 133), agent hooks.
- Split panes.
