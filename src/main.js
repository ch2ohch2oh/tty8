import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";

// ── Themes ──────────────────────────────────────────────────────────────

const THEMES = {
  light: {
    background: "#fcfcfb",
    foreground: "#1c1c1e",
    cursor: "#1f6bf0",
    cursorAccent: "#fcfcfb",
    selectionBackground: "rgba(31, 107, 240, 0.18)",
    black: "#1c1c1e",
    red: "#b8322b",
    green: "#2f7d4a",
    yellow: "#9a6a12",
    blue: "#1f5fd6",
    magenta: "#8a3fb8",
    cyan: "#1b7a8c",
    white: "#8e8e93",
    brightBlack: "#6b6b70",
    brightRed: "#d4453d",
    brightGreen: "#3a9a5c",
    brightYellow: "#b7791f",
    brightBlue: "#1f6bf0",
    brightMagenta: "#a050d0",
    brightCyan: "#2394a8",
    brightWhite: "#c7c7cc",
  },
  dark: {
    background: "#18181a",
    foreground: "#ececed",
    cursor: "#78a8f5",
    cursorAccent: "#18181a",
    selectionBackground: "rgba(120, 168, 245, 0.28)",
    black: "#2b2b2e",
    red: "#ef6b62",
    green: "#4cc27a",
    yellow: "#e0a345",
    blue: "#78a8f5",
    magenta: "#c493f0",
    cyan: "#5cc6d6",
    white: "#c7c7cc",
    brightBlack: "#6b6b70",
    brightRed: "#ff8a80",
    brightGreen: "#6fd894",
    brightYellow: "#f0c070",
    brightBlue: "#9cc0ff",
    brightMagenta: "#d8b0ff",
    brightCyan: "#86dde8",
    brightWhite: "#ffffff",
  },
};

// Appearance: "system" | "light" | "dark", chosen in View → Appearance.
// One resolved theme drives both the CSS (data-theme) and xterm's palette.
const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
let appearance = localStorage.getItem("tty8.appearance") || "system";
const resolvedTheme = () => (appearance === "system" ? (darkQuery.matches ? "dark" : "light") : appearance);
const currentTheme = () => THEMES[resolvedTheme()];

function applyTheme() {
  document.documentElement.dataset.theme = resolvedTheme();
  for (const t of tabs) t.term.options.theme = currentTheme();
}

function setAppearance(mode) {
  appearance = ["light", "dark"].includes(mode) ? mode : "system";
  localStorage.setItem("tty8.appearance", appearance);
  applyTheme();
}

// ── State ───────────────────────────────────────────────────────────────

const HOME_RE = /^\/(Users|home)\/[^/]+/;
const AGENTS = {
  claude: { label: "Claude Code", cls: "claude" },
  codex: { label: "Codex", cls: "codex" },
};

const prefs = {
  fontSize: Number(localStorage.getItem("tty8.fontSize")) || 13,
  railWidth: Number(localStorage.getItem("tty8.railWidth")) || 248,
  railCollapsed: localStorage.getItem("tty8.railCollapsed") === "1",
};

/** @type {Array<Tab>} */
const tabs = [];
let activeId = null;
let nextTabId = 1;
let query = "";

const $tabs = document.getElementById("tabs");
const $terms = document.getElementById("terms");
const $title = document.getElementById("title");
const $search = document.getElementById("search");

// ── Tabs ────────────────────────────────────────────────────────────────

async function newTab(cwd) {
  const id = nextTabId++;
  const el = document.createElement("div");
  el.className = "term";
  $terms.appendChild(el);

  const term = new Terminal({
    fontFamily: '"SF Mono", ui-monospace, Menlo, "JetBrains Mono", monospace',
    fontSize: prefs.fontSize,
    lineHeight: 1.25,
    cursorBlink: true,
    cursorStyle: "bar",
    allowProposedApi: true,
    scrollback: 10000,
    macOptionClickForcesSelection: true,
    theme: currentTheme(),
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(el);
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    term.loadAddon(webgl);
  } catch {
    // DOM renderer fallback.
  }

  const tab = {
    id,
    el,
    term,
    fit,
    pty: null,
    info: {},
    oscTitle: "",
    lastProcess: null,
    status: null, // "busy" | "done" | null
  };
  tabs.push(tab);

  // Leave ⌘-chords to the app (and the Edit menu for copy/paste).
  term.attachCustomKeyEventHandler((e) => !e.metaKey);
  term.onTitleChange((t) => {
    tab.oscTitle = t;
    render();
  });
  term.onData((data) => tab.pty && invoke("pty_write", { id: tab.pty, data }));
  term.onResize(({ cols, rows }) => tab.pty && invoke("pty_resize", { id: tab.pty, cols, rows }));

  activate(id);

  const onData = new Channel();
  onData.onmessage = (msg) => {
    term.write(msg instanceof ArrayBuffer ? new Uint8Array(msg) : Uint8Array.from(msg));
  };
  try {
    fit.fit(); // size the PTY right from the start; activate() only fits on the next frame
    tab.pty = await invoke("pty_spawn", { cols: term.cols, rows: term.rows, cwd: cwd ?? null, onData });
    // Resizes during the spawn were dropped (no pty yet), so sync once.
    invoke("pty_resize", { id: tab.pty, cols: term.cols, rows: term.rows });
  } catch (err) {
    term.write(`\x1b[31mtty8: could not start shell: ${err}\x1b[0m\r\n`);
  }
  pollInfo();
  return tab;
}

function activate(id) {
  const tab = tabs.find((t) => t.id === id);
  if (!tab) return;
  activeId = id;
  if (tab.status === "done") tab.status = null;
  for (const t of tabs) t.el.classList.toggle("active", t === tab);
  requestAnimationFrame(() => {
    tab.fit.fit();
    tab.term.focus();
  });
  render();
}

function closeTab(id, { kill = true } = {}) {
  const i = tabs.findIndex((t) => t.id === id);
  if (i < 0) return;
  const [tab] = tabs.splice(i, 1);
  if (kill && tab.pty) invoke("pty_kill", { id: tab.pty });
  tab.term.dispose();
  tab.el.remove();
  if (!tabs.length) {
    getCurrentWindow().close();
    return;
  }
  if (activeId === id) activate(visualOrder()[Math.min(i, tabs.length - 1)].id);
  else render();
}

function cycle(delta) {
  const order = visualOrder();
  const i = order.findIndex((t) => t.id === activeId);
  activate(order[(i + delta + order.length) % order.length].id);
}

// ── Labels ──────────────────────────────────────────────────────────────

const tildify = (p) => (p ? p.replace(HOME_RE, "~") : "");

function agentOf(tab) {
  const p = (tab.info.process || "").toLowerCase();
  return AGENTS[p] ? p : null;
}

function tabTitle(tab) {
  const proc = tab.info.process;
  if (proc) {
    const osc = tab.oscTitle.trim();
    // Agents and TUIs put the task in the window title; prefer it while they run.
    if (osc && !/^[\w.-]+@[\w.-]+:/.test(osc)) return osc.replace(/^[^\w/~]+\s*/, "") || osc;
    return AGENTS[proc.toLowerCase()]?.label ?? proc;
  }
  return tildify(tab.info.cwd) || "Terminal";
}

// Group tabs by repository, in order of first appearance; others go to "Terminals".
function groups() {
  const map = new Map();
  for (const tab of tabs) {
    const key = tab.info.git?.root ?? "";
    if (!map.has(key)) map.set(key, { key, git: tab.info.git, tabs: [] });
    map.get(key).tabs.push(tab);
  }
  return [...map.values()];
}

function visualOrder() {
  return groups().flatMap((g) => g.tabs);
}

// ── Rendering ───────────────────────────────────────────────────────────

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const ICON_BRANCH =
  '<svg viewBox="0 0 24 24"><circle cx="7" cy="6" r="2.2"/><circle cx="7" cy="18" r="2.2"/><circle cx="17" cy="8" r="2.2"/><path d="M7 8.2v7.6M17 10.2c0 4-6 3.2-9.2 6"/></svg>';
const ICON_PROMPT = '<svg viewBox="0 0 24 24"><path d="m6 8 4 4-4 4M13 16h5"/></svg>';
const ICON_CLAUDE =
  '<svg viewBox="0 0 24 24"><path d="M12 3.5v17M3.5 12h17M6 6l12 12M18 6 6 18"/></svg>';
const ICON_CODEX = '<svg viewBox="0 0 24 24"><path d="M12 3.8 19.2 8v8L12 20.2 4.8 16V8z"/></svg>';
const ICON_CLOSE = '<svg viewBox="0 0 24 24"><path d="m7 7 10 10M17 7 7 17"/></svg>';

function avatar(tab) {
  const agent = agentOf(tab);
  const proc = tab.info.process;
  let cls = "avatar";
  let inner = ICON_PROMPT;
  if (agent) {
    cls += ` ${AGENTS[agent].cls}`;
    inner = agent === "claude" ? ICON_CLAUDE : ICON_CODEX;
  } else if (proc) {
    inner = esc(proc[0].toUpperCase());
  }
  const dot = tab.status ? `<span class="dot ${tab.status}"></span>` : "";
  return `<span class="${cls}">${inner}${dot}</span>`;
}

function matches(tab, g) {
  if (!query) return true;
  const hay = [tabTitle(tab), tab.info.cwd, tab.info.process, g.git?.repo, g.git?.branch].join(" ").toLowerCase();
  return hay.includes(query);
}

let lastHtml = "";
function render() {
  let html = "";
  for (const g of groups()) {
    const visible = g.tabs.filter((t) => matches(t, g));
    if (!visible.length) continue;
    const git = g.git;
    const meta = git
      ? `${ICON_BRANCH}<span class="branch">${esc(git.branch)}</span>` +
        (git.added ? `<span class="added">+${git.added}</span>` : "") +
        (git.deleted ? `<span class="deleted">−${git.deleted}</span>` : "")
      : "";
    html += `<section class="group"><div class="group-head"><span class="group-name">${esc(
      git ? git.repo : "Terminals",
    )}</span><span class="group-meta">${meta}</span></div>`;
    for (const t of visible) {
      html +=
        `<div class="tab${t.id === activeId ? " active" : ""}" data-id="${t.id}" title="${esc(tildify(t.info.cwd))}">` +
        `${avatar(t)}<span class="tab-title">${esc(tabTitle(t))}</span>` +
        `<button class="tab-close" data-close="${t.id}" title="Close Tab  ⌘W">${ICON_CLOSE}</button></div>`;
    }
    html += "</section>";
  }
  if (!html) html = `<div class="empty">No tabs match “${esc(query)}”</div>`;
  if (html !== lastHtml) {
    $tabs.innerHTML = html;
    lastHtml = html;
  }

  const active = tabs.find((t) => t.id === activeId);
  const title = active ? tabTitle(active) : "";
  if ($title.textContent !== title) $title.textContent = title;
}

// ── Polling: cwd, foreground process, git ──────────────────────────────

let polling = false;
async function pollInfo() {
  if (polling) return;
  polling = true;
  try {
    const live = tabs.filter((t) => t.pty);
    if (!live.length) return;
    const infos = await invoke("pty_info", { ids: live.map((t) => t.pty) });
    for (const info of infos) {
      const tab = tabs.find((t) => t.pty === info.id);
      if (!tab) continue;
      const proc = info.process ?? null;
      if (proc !== tab.lastProcess) {
        if (proc) tab.status = "busy";
        else if (tab.lastProcess) tab.status = tab.id === activeId ? null : "done";
        // The finished command's title no longer describes the tab.
        if (!proc) tab.oscTitle = "";
        tab.lastProcess = proc;
      }
      tab.info = info;
    }
    render();
  } catch (err) {
    console.error(err);
  } finally {
    polling = false;
  }
}
setInterval(pollInfo, 1200);

// ── Events ──────────────────────────────────────────────────────────────

$tabs.addEventListener("mousedown", (e) => {
  const close = e.target.closest("[data-close]");
  if (close) {
    e.preventDefault();
    closeTab(Number(close.dataset.close));
    return;
  }
  const row = e.target.closest(".tab");
  if (row) {
    e.preventDefault();
    activate(Number(row.dataset.id));
  }
});

$tabs.addEventListener("auxclick", (e) => {
  const row = e.target.closest(".tab");
  if (row && e.button === 1) closeTab(Number(row.dataset.id));
});

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-action]");
  if (!btn) return;
  if (btn.dataset.action === "new-tab") newTabHere();
  if (btn.dataset.action === "toggle-rail") toggleRail();
});

$search.addEventListener("input", () => {
  query = $search.value.trim().toLowerCase();
  render();
});

$search.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    $search.value = "";
    query = "";
    render();
    focusActive();
  } else if (e.key === "Enter") {
    const first = $tabs.querySelector(".tab");
    $search.value = "";
    query = "";
    if (first) activate(Number(first.dataset.id));
    else render();
  }
});

function focusActive() {
  tabs.find((t) => t.id === activeId)?.term.focus();
}

function newTabHere() {
  newTab(tabs.find((t) => t.id === activeId)?.info.cwd);
}

function toggleRail() {
  prefs.railCollapsed = !prefs.railCollapsed;
  localStorage.setItem("tty8.railCollapsed", prefs.railCollapsed ? "1" : "0");
  document.body.classList.toggle("rail-collapsed", prefs.railCollapsed);
  focusActive();
}

function setFontSize(size) {
  prefs.fontSize = Math.max(9, Math.min(28, size));
  localStorage.setItem("tty8.fontSize", String(prefs.fontSize));
  for (const t of tabs) t.term.options.fontSize = prefs.fontSize;
  fitActive();
}

window.addEventListener(
  "keydown",
  (e) => {
    if (!e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    let handled = true;
    if (k === "t") newTabHere();
    else if (k === "w") activeId && closeTab(activeId);
    else if (k === "\\" || (k === "b" && !e.shiftKey)) toggleRail();
    else if (e.shiftKey && (e.key === "}" || k === "]")) cycle(1);
    else if (e.shiftKey && (e.key === "{" || k === "[")) cycle(-1);
    else if (k === "p" || (k === "f" && e.shiftKey)) {
      if (prefs.railCollapsed) toggleRail();
      $search.focus();
      $search.select();
    } else if (k === "k") tabs.find((t) => t.id === activeId)?.term.clear();
    else if (k === "=" || k === "+") setFontSize(prefs.fontSize + 1);
    else if (k === "-") setFontSize(prefs.fontSize - 1);
    else if (k === "0") setFontSize(13);
    else if (/^[1-9]$/.test(k)) {
      const order = visualOrder();
      const t = k === "9" ? order[order.length - 1] : order[Number(k) - 1];
      if (t) activate(t.id);
    } else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  },
  true,
);

// Rail resizing.
const $resizer = document.getElementById("rail-resizer");
function setRailWidth(w) {
  prefs.railWidth = Math.max(180, Math.min(420, w));
  document.documentElement.style.setProperty("--rail-w", `${prefs.railWidth}px`);
}
$resizer.addEventListener("mousedown", (e) => {
  e.preventDefault();
  $resizer.classList.add("dragging");
  const move = (ev) => setRailWidth(ev.clientX);
  const up = () => {
    $resizer.classList.remove("dragging");
    localStorage.setItem("tty8.railWidth", String(prefs.railWidth));
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", up);
    focusActive();
  };
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", up);
});

function fitActive() {
  tabs.find((t) => t.id === activeId)?.fit.fit();
}
new ResizeObserver(() => fitActive()).observe($terms);

darkQuery.addEventListener("change", applyTheme);

// The menu applies the choice to the native window, then tells the page.
listen("appearance", (e) => setAppearance(e.payload));

listen("pty-exit", (e) => {
  const tab = tabs.find((t) => t.pty === e.payload);
  if (tab) closeTab(tab.id, { kill: false });
});

// ── Boot ────────────────────────────────────────────────────────────────

applyTheme();
invoke("set_appearance", { mode: appearance });
setRailWidth(prefs.railWidth);
document.body.classList.toggle("rail-collapsed", prefs.railCollapsed);
newTab();
