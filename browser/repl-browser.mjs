import {
  createState,
  evaluateInput,
  createCompleter,
  promptForState,
  analyzeRawSnippet,
  lineTerminatesSnippet,
  lineHasExplicitContinuation,
  savedLibrary,
  registerCodec,
  unregisterCodec,
  formatDuration,
  patternFromFilter
} from "../repl.mjs";
import { Value, isProduct, isVariant, withPattern } from "../Value.mjs";
import { encodeLibrary } from "../object.mjs";
import { setVfsFile, getVfsFile, getAllVfsFiles } from "./shims/fs.mjs";
import { element, escapeHtml, span } from "./dom.mjs";
import { createOutputEntryElement } from "./tree-view.mjs";
import { REPL_ENGINES, REPL_ENGINE_NAMES } from "../repl-engines.mjs";

// Make Value and helpers globally available in browser console
if (typeof window !== "undefined") {
  Object.assign(window, {
    Value,
    isProduct,
    isVariant,
    withPattern,
    patternFromFilter
  });
}

// Global REPL state
const state = createState();
let completer = createCompleter(state);

// Command history
const HISTORY_KEY = "k_repl_history";
let history = [];
try {
  const saved = localStorage.getItem(HISTORY_KEY);
  if (saved) history = JSON.parse(saved);
} catch {
  history = [];
}
let historyIndex = history.length;
let currentDraft = "";

// DOM Elements
let outputEl;
let inputEl;
let promptEl;
let statusDot;
let statusText;
let autocompleteEl;
let vfsModal;
let vfsListEl;
let vfsPreviewEl;
let vfsPreviewNameEl;
let helpModal;
let dropOverlay;
let codecsModal;
let codecsBadgeEl;
let enabledCodecsGrid;


const ANSI_COLORS = { 1: "red", 2: "green", 3: "yellow", 4: "blue", 5: "purple", 6: "cyan" };

function ansiToHtml(str) {
  let inSpan = false;
  const escaped = escapeHtml(str);
  const formatted = escaped.replace(/\x1b\[([0-9;]+)m/g, (_, code) => {
    const codes = code.split(";");
    let style = "";
    for (const c of codes) {
      if (c === "0") {
        if (inSpan) {
          inSpan = false;
          return "</span>";
        }
        return "";
      }
      if (c === "1") style += "font-weight:600;";
      const color = /^[39]([1-6])$/.exec(c);
      if (color) style += `color:var(--color-${ANSI_COLORS[color[1]]});`;
    }
    if (style) {
      inSpan = true;
      return `<span style="${style}">`;
    }
    return "";
  });
  return inSpan ? formatted + "</span>" : formatted;
}

function openModal(modal) {
  modal?.classList.add("open");
}

function closeModal(modal) {
  modal?.classList.remove("open");
}

function isOpen(modal) {
  return Boolean(modal?.classList.contains("open"));
}

function updateCodecsBadge() {
  if (!codecsBadgeEl) return;
  const count = Object.keys(state.codecs || {}).length;
  codecsBadgeEl.textContent = String(count);
  codecsBadgeEl.className = count > 0 ? "badge-count active" : "badge-count";
}

function updatePrompt() {
  const prompt = promptForState(state);
  if (promptEl) promptEl.textContent = prompt;
  if (inputEl) {
    inputEl.placeholder = state.pendingInput
      ? `Enter value for ${state.pendingInput.promptName || "input"}...`
      : "Enter K expression or command (:help, :codecs)...";
  }
  updateCodecsBadge();
}

function setStatus(busy) {
  if (statusDot) {
    statusDot.className = busy ? "status-dot busy" : "status-dot ready";
  }
  if (statusText) {
    statusText.textContent = busy ? "Running..." : "Ready";
  }
}

function showEntry(entry) {
  outputEl.appendChild(entry);
  outputEl.scrollTop = outputEl.scrollHeight;
}

function entryHeader(prompt, command, duration, timing) {
  const total = `Total: ${duration.toFixed(1)}ms`;
  const meta = timing?.compileMs > 0 || timing?.executeMs > 0
    ? {
      textContent: `comp: ${formatDuration(timing.compileMs)} | exec: ${formatDuration(timing.executeMs)}`,
      title: `Compilation: ${timing.compileMs.toFixed(1)}ms\nExecution: ${timing.executeMs.toFixed(1)}ms\n${total}`
    }
    : { textContent: formatDuration(duration), title: total };

  const copyBtn = element("button", { className: "btn-copy-entry", title: "Copy command", textContent: "📋" });
  copyBtn.onclick = () => {
    navigator.clipboard.writeText(command);
    copyBtn.textContent = "✓";
    setTimeout(() => { copyBtn.textContent = "📋"; }, 1500);
  };
  return element("div", { className: "entry-header" }, [
    span("entry-prompt", prompt || "> "),
    span("entry-command", command),
    element("span", { className: "entry-meta", ...meta }),
    copyBtn
  ]);
}

function appendEntry({ prompt, command, outputs, errors, warnings, duration, timing, value }) {
  if (!outputEl) return;

  const entry = element("div", { className: "terminal-entry" }, [entryHeader(prompt, command, duration, timing)]);
  const appendLines = (className, lines) => {
    for (const line of lines) {
      entry.appendChild(element("div", { className: `entry-line ${className}`, innerHTML: ansiToHtml(line) }));
    }
  };
  appendLines("line-warning", warnings);
  appendLines("line-error", errors);
  if (value && outputs.length > 0) {
    entry.appendChild(createOutputEntryElement({
      value,
      rawText: outputs.join("\n"),
      codecOutputs: outputs[0].split("\n").slice(1),
      timingText: outputs[1]
    }));
  } else {
    appendLines("line-output", outputs);
  }
  showEntry(entry);
}

function appendSystemMessage(msg, isError = false, isHtml = false) {
  if (!outputEl) return;
  showEntry(element("div", {
    className: `terminal-entry system-msg ${isError ? "line-error" : ""}`,
    innerHTML: isHtml || msg.trim().startsWith("<") ? msg : ansiToHtml(msg)
  }));
}

export async function executeCommand(input) {
  const trimmed = input.trim();
  if (!trimmed && !state.pendingInput) return;

  // Add to history
  if (history.length === 0 || history[history.length - 1] !== input) {
    history.push(input);
    if (history.length > 200) history.shift();
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
    } catch {}
  }
  historyIndex = history.length;
  currentDraft = "";

  const activePrompt = promptForState(state);
  setStatus(true);

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args.map(a => typeof a === "object" ? JSON.stringify(a) : String(a)).join(" "));
    origWarn(...args);
  };

  const t0 = performance.now();
  let outputs = [];
  let errors = [];

  try {
    outputs = await evaluateInput(input, state);
  } catch (err) {
    errors.push(err.message || String(err));
  } finally {
    console.warn = origWarn;
  }

  const duration = performance.now() - t0;
  setStatus(false);
  updatePrompt();

  appendEntry({
    prompt: activePrompt,
    command: input,
    outputs,
    errors,
    warnings,
    duration,
    timing: state.lastTiming,
    value: state.lastResult
  });

  // Re-create completer with updated state
  completer = createCompleter(state);
  updateCodecsBadge();
  updateEngineUI();
  if (isOpen(codecsModal)) renderCodecsModal();
}

function updateEngineUI() {
  const badge = document.getElementById("engine-badge");
  if (!badge) return;
  badge.textContent = state.engine;
  badge.classList.toggle("js-mode", state.engine === "js-interpreter");
  badge.classList.toggle("ktvm-mode", state.engine === "ktvm-wasm");
  badge.title = `${REPL_ENGINES[state.engine]} (click to switch engine)`;
  badge.setAttribute("aria-label", `${badge.textContent} — switch evaluation engine`);
}

function adjustInputHeight() {
  if (!inputEl) return;
  inputEl.style.height = "auto";
  const newHeight = Math.min(Math.max(inputEl.scrollHeight, 28), 240);
  inputEl.style.height = `${newHeight}px`;
}

/** Runs the text of the input box and empties it. */
function submitInput() {
  const code = inputEl.value;
  inputEl.value = "";
  adjustInputHeight();
  executeCommand(code);
}

/** Runs `code` and leaves it in the input box. */
function showAndExecute(code) {
  inputEl.value = code;
  adjustInputHeight();
  executeCommand(code);
}

// Autocomplete logic
function handleAutocomplete() {
  if (!inputEl || !autocompleteEl) return;
  const lineBeforeCursor = inputEl.value.slice(0, inputEl.selectionStart).split("\n").pop();

  const [matches] = completer(lineBeforeCursor);
  if (!matches || matches.length === 0) {
    hideAutocomplete();
  } else if (matches.length === 1) {
    applyAutocomplete(matches[0]);
  } else {
    showAutocompletePopup(matches);
  }
}

let activeMatchIndex = -1;
let currentMatches = [];

function showAutocompletePopup(matches) {
  currentMatches = matches;
  activeMatchIndex = 0;
  autocompleteEl.innerHTML = "";
  matches.forEach((m, idx) => {
    autocompleteEl.appendChild(element("div", {
      className: `autocomplete-item ${idx === 0 ? "active" : ""}`,
      textContent: m,
      onmousedown: (e) => {
        e.preventDefault();
        applyAutocomplete(m);
      }
    }));
  });
  autocompleteEl.classList.add("visible");
}

function hideAutocomplete() {
  if (autocompleteEl) {
    autocompleteEl.classList.remove("visible");
    autocompleteEl.innerHTML = "";
  }
  currentMatches = [];
  activeMatchIndex = -1;
}

function applyAutocomplete(match) {
  const text = inputEl.value;
  const cursorPos = inputEl.selectionStart;
  const beforeLine = text.slice(0, text.slice(0, cursorPos).lastIndexOf("\n") + 1);
  const afterCursor = text.slice(cursorPos);
  const insertSpace = (match.endsWith("/") || afterCursor.startsWith(" ")) ? "" : " ";
  inputEl.value = beforeLine + match + insertSpace + afterCursor;
  inputEl.selectionStart = inputEl.selectionEnd = beforeLine.length + match.length + insertSpace.length;
  hideAutocomplete();
  adjustInputHeight();
  inputEl.focus();
}

// History navigation
function navigateHistory(direction) {
  if (history.length === 0) return;
  if (historyIndex === history.length) {
    currentDraft = inputEl.value;
  }
  if (direction === "up") {
    if (historyIndex > 0) inputEl.value = history[--historyIndex];
  } else {
    historyIndex = Math.min(historyIndex + 1, history.length);
    inputEl.value = historyIndex < history.length ? history[historyIndex] : currentDraft;
  }
  adjustInputHeight();
  inputEl.selectionStart = inputEl.selectionEnd = inputEl.value.length;
}

// VFS File Explorer Modal
function openVfsModal() {
  if (!vfsModal) return;
  renderVfsFileList();
  openModal(vfsModal);
}

function renderVfsFileList() {
  if (!vfsListEl) return;
  vfsListEl.innerHTML = "";
  const files = getAllVfsFiles().sort();

  for (const filename of files) {
    const data = getVfsFile(filename);
    const size = typeof data === "string" ? new TextEncoder().encode(data).length : (data?.length || 0);
    vfsListEl.appendChild(element("div", {
      className: "vfs-list-item",
      onclick: () => showVfsFilePreview(filename)
    }, [
      span("vfs-file-name", filename),
      span("vfs-file-size", `${(size / 1024).toFixed(1)} KB`)
    ]));
  }

  if (files.length > 0) {
    showVfsFilePreview(files[0]);
  }
}

let currentPreviewFile = null;
function showVfsFilePreview(filename) {
  currentPreviewFile = filename;
  if (!vfsPreviewEl || !vfsPreviewNameEl) return;
  vfsPreviewNameEl.textContent = filename;
  const content = getVfsFile(filename);
  if (typeof content === "string") {
    vfsPreviewEl.textContent = content;
  } else if (content instanceof Uint8Array) {
    vfsPreviewEl.textContent = `<binary data, ${content.length} bytes>`;
  } else {
    vfsPreviewEl.textContent = String(content || "");
  }
}

function loadPreviewedFile() {
  if (!currentPreviewFile) return;
  closeModal(vfsModal);
  const isCodec = /\.m?js$/.test(currentPreviewFile) || currentPreviewFile.startsWith("codecs/");
  executeCommand(`:${isCodec ? "codec load" : "load"} ${currentPreviewFile}`);
}

function download(filename, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  element("a", { href: url, download: filename }).click();
  URL.revokeObjectURL(url);
}

function downloadPreviewedFile() {
  if (!currentPreviewFile) return;
  const content = getVfsFile(currentPreviewFile);
  const type = typeof content === "string" ? "text/plain;charset=utf-8" : "application/octet-stream";
  download(currentPreviewFile.split("/").pop(), content, type);
}

// File Upload Handler (adds file to VFS without auto-loading)
function handleFileUpload(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const isBinary = /\.(klib|ko|wasm)$/.test(file.name);

    reader.onload = (e) => {
      const { result } = e.target;
      const data = isBinary ? new Uint8Array(result) : result;
      setVfsFile(file.name, data);
      appendSystemMessage(
        `📁 Uploaded <b>${escapeHtml(file.name)}</b> into VFS (` +
        `${(data.length / 1024).toFixed(1)} KB).`,
        false,
        true
      );
      if (isOpen(vfsModal)) {
        renderVfsFileList();
        showVfsFilePreview(file.name);
      }
      resolve();
    };

    reader.onerror = () => {
      appendSystemMessage(
        `❌ Error reading file: ${file.name}`,
        true
      );
      reject(reader.error || new Error("Failed to read file"));
    };

    if (isBinary) {
      reader.readAsArrayBuffer(file);
    } else {
      reader.readAsText(file);
    }
  });
}

// Export State as .klib
function exportKlib() {
  try {
    download("session.klib", encodeLibrary(savedLibrary(state)), "application/octet-stream");
    appendSystemMessage("💾 Exported current session state to <b>session.klib</b>.");
  } catch (err) {
    appendSystemMessage(`Failed to export .klib: ${err.message}`, true);
  }
}

// ==========================================
// CODECS SUBSYSTEM UI & CONTROLS
// ==========================================

const CODEC_TARGETS = new Map([
  ["int.mjs", "Pattern Family: $ int & lists"],
  ["utf8.mjs", "$ string"],
  ["ieee.mjs", "$ float64"],
  ["unit.mjs", "{}"],
  ["json.mjs", "Self-describing JSON"],
  ["djson.mjs", "$ json (binary bit-trie)"]
]);

function codecTarget({ name, patterns, pattern }) {
  if (CODEC_TARGETS.has(name)) return CODEC_TARGETS.get(name);
  if (Array.isArray(patterns) && patterns.length > 0) return `Pattern Family (${patterns.length})`;
  return pattern ? "Pattern Recipe" : "Self-describing";
}

function openCodecsModal() {
  if (!codecsModal) return;
  renderCodecsModal();
  openModal(codecsModal);
}

function renderCodecsModal() {
  updateCodecsBadge();
  if (!enabledCodecsGrid) return;
  enabledCodecsGrid.innerHTML = "";

  const entries = Object.values(state.codecs || {}).sort((a, b) => a.name.localeCompare(b.name));
  if (entries.length === 0) {
    const empty = element("div", {
      className: "codecs-empty-state",
      innerHTML: `
      <div style="font-size: 24px; margin-bottom: 8px;">📦</div>
      <div style="font-size: 13px; font-weight: 600; color: var(--text-main); margin-bottom: 6px;">No codecs currently loaded</div>
      <div style="font-size: 12px; line-height: 1.5;">Codecs are ordinary <code>.mjs</code> files.<br>Load a codec using <code>:codec load &lt;file.mjs&gt;</code> in the terminal, or select a codec file in <b>Files</b> and click <b>Load into REPL</b>.</div>
    `
    });
    Object.assign(empty.style, {
      gridColumn: "1 / -1",
      padding: "32px 16px",
      textAlign: "center",
      color: "var(--text-muted)",
      background: "var(--bg-base)",
      border: "1px dashed var(--border-color)",
      borderRadius: "6px"
    });
    enabledCodecsGrid.appendChild(empty);
    return;
  }

  for (const entry of entries) {
    const caps = [];
    if (typeof entry.print === "function") caps.push('<span class="cap-badge print">Serializer</span>');
    if (typeof entry.parse === "function") caps.push('<span class="cap-badge parse">Deserializer</span>');

    const unloadBtn = element("button", {
      className: "btn btn-sm btn-danger",
      textContent: "Unload",
      onclick: async () => {
        await executeCommand(`:codec unload ${entry.name}`);
        renderCodecsModal();
      }
    });
    enabledCodecsGrid.appendChild(element("div", {
      className: "codec-card active",
      id: `card-codec-${entry.name.replace(/[^a-zA-Z0-9_-]/g, "_")}`
    }, [
      element("div", {
        className: "codec-card-title",
        innerHTML: `
      <span class="codec-icon">📦</span>
      <span class="codec-name">${escapeHtml(entry.name)}</span>
      <span class="codec-status-badge active">Active</span>
    `
      }),
      element("div", {
        className: "codec-types",
        innerHTML: `Target: <span class="badge-type">${escapeHtml(codecTarget(entry))}</span>`
      }),
      element("div", {
        className: "codec-desc",
        innerHTML: `Source: <code>${escapeHtml(entry.source || entry.name)}</code>`
      }),
      element("div", { className: "codec-card-footer" }, [
        element("div", { className: "codec-caps", innerHTML: caps.join(" ") }),
        unloadBtn
      ])
    ]));
  }
}

function onClick(id, handler) {
  const button = document.getElementById(id);
  if (button) button.onclick = handler;
}

// Initialization on DOMContentLoaded
export function initRepl() {
  outputEl = document.getElementById("terminal-output");
  inputEl = document.getElementById("repl-input");
  promptEl = document.getElementById("prompt-label");
  statusDot = document.getElementById("status-dot");
  statusText = document.getElementById("status-text");
  autocompleteEl = document.getElementById("autocomplete-popup");
  vfsModal = document.getElementById("vfs-modal");
  vfsListEl = document.getElementById("vfs-files-list");
  vfsPreviewEl = document.getElementById("vfs-preview-content");
  vfsPreviewNameEl = document.getElementById("vfs-preview-name");
  helpModal = document.getElementById("help-modal");
  dropOverlay = document.getElementById("drop-overlay");
  codecsModal = document.getElementById("codecs-modal");
  codecsBadgeEl = document.getElementById("codecs-count-badge");
  enabledCodecsGrid = document.getElementById("enabled-codecs-grid");


  updatePrompt();

  // Welcome message
  appendSystemMessage(`
<div class="welcome-banner">
  <div class="welcome-title">k interactive repl</div>
</div>
`, false, true);

  // Delegate quick links
  document.addEventListener("click", (e) => {
    const link = e.target.closest(".quick-link");
    if (link && link.dataset.code) {
      e.preventDefault();
      showAndExecute(link.dataset.code);
    }
  });

  // Input events
  inputEl.addEventListener("input", () => {
    adjustInputHeight();
    hideAutocomplete();
  });

  inputEl.addEventListener("keydown", (e) => {
    // Autocomplete popup navigation
    if (autocompleteEl && autocompleteEl.classList.contains("visible")) {
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (step) {
        e.preventDefault();
        activeMatchIndex = (activeMatchIndex + step + currentMatches.length) % currentMatches.length;
        Array.from(autocompleteEl.children).forEach((child, i) => {
          child.classList.toggle("active", i === activeMatchIndex);
        });
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        applyAutocomplete(currentMatches[activeMatchIndex]);
        return;
      }
      if (e.key === "Escape") {
        hideAutocomplete();
        return;
      }
    }

    // Tab for completion
    if (e.key === "Tab") {
      e.preventDefault();
      handleAutocomplete();
      return;
    }

    // Enter to run
    if (e.key === "Enter") {
      if (e.shiftKey) {
        // Shift+Enter: let default newline happen
        setTimeout(adjustInputHeight, 0);
        return;
      }

      if (e.ctrlKey || e.metaKey) {
        // Force run
        e.preventDefault();
        submitInput();
        return;
      }

      // Normal Enter
      const val = inputEl.value;
      // Check if explicit continuation with \
      if (lineHasExplicitContinuation(val)) {
        setTimeout(adjustInputHeight, 0);
        return;
      }

      // Check if incomplete snippet
      if (!val.trim().startsWith(":") && !lineTerminatesSnippet(val)) {
        try {
          const analysis = analyzeRawSnippet(val);
          if (analysis.kind === "incomplete") {
            // Let it wrap to next line
            setTimeout(adjustInputHeight, 0);
            return;
          }
        } catch {
          // Syntax error or complete, let executeCommand display error
        }
      }

      e.preventDefault();
      submitInput();
      return;
    }

    // Up / Down history
    if (e.key === "ArrowUp" && !inputEl.value.slice(0, inputEl.selectionStart).includes("\n")) {
      e.preventDefault();
      navigateHistory("up");
      return;
    }
    if (e.key === "ArrowDown" && !inputEl.value.slice(inputEl.selectionEnd).includes("\n")) {
      e.preventDefault();
      navigateHistory("down");
      return;
    }

    // Ctrl+L: Clear
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l") {
      e.preventDefault();
      clearOutput();
      return;
    }

    // Escape: clear input
    if (e.key === "Escape") {
      inputEl.value = "";
      adjustInputHeight();
      return;
    }
  });

  onClick("btn-run", () => {
    if (inputEl.value.trim()) submitInput();
    inputEl.focus();
  });
  onClick("btn-clear", clearOutput);
  onClick("btn-help", () => openModal(helpModal));
  onClick("btn-close-help", () => closeModal(helpModal));
  onClick("btn-vfs", openVfsModal);
  onClick("btn-close-vfs", () => closeModal(vfsModal));
  onClick("btn-vfs-load", loadPreviewedFile);
  onClick("btn-vfs-download", downloadPreviewedFile);
  onClick("btn-codecs", openCodecsModal);
  onClick("btn-close-codecs", () => closeModal(codecsModal));
  onClick("btn-export", exportKlib);

  // Example selector
  const exampleSelect = document.getElementById("example-select");
  onClick("btn-load-example", () => {
    const val = exampleSelect.value;
    if (!val) return;
    if (val.startsWith("expr:")) {
      showAndExecute(val.slice("expr:".length));
    } else {
      executeCommand(`:load ${val}`);
    }
    inputEl.focus();
  });

  // File Upload
  const fileInput = document.getElementById("file-upload");
  if (fileInput) {
    fileInput.addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (file) handleFileUpload(file);
      fileInput.value = "";
    });
  }

  // Drag and drop onto window
  window.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropOverlay?.classList.add("visible");
  });

  window.addEventListener("dragleave", (e) => {
    if (e.target === dropOverlay || !e.relatedTarget) dropOverlay?.classList.remove("visible");
  });

  window.addEventListener("drop", (e) => {
    e.preventDefault();
    dropOverlay?.classList.remove("visible");
    const file = e.dataTransfer?.files?.[0];
    if (file) handleFileUpload(file);
  });

  // Modal close when clicking backdrop
  window.addEventListener("click", (e) => {
    if ([vfsModal, helpModal, codecsModal].includes(e.target)) closeModal(e.target);
  });

  // Focus input when clicking anywhere in the input bar
  const inputBar = document.querySelector(".terminal-input-bar");
  if (inputBar) {
    inputBar.addEventListener("click", (e) => {
      if (inputEl && !e.target.closest("button, select, input, textarea")) {
        inputEl.focus();
      }
    });
  }

  // Focus input when typing printable characters outside modals and inputs
  window.addEventListener("keydown", (e) => {
    if (e.target.matches("input, textarea, select") || document.querySelector(".modal.open")) {
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) {
      return;
    }
    if (e.key.length === 1 && inputEl) {
      inputEl.focus();
    }
  });

  onClick("engine-badge", () => {
    const nextEngine = REPL_ENGINE_NAMES[(REPL_ENGINE_NAMES.indexOf(state.engine) + 1) % REPL_ENGINE_NAMES.length];
    executeCommand(`:engine ${nextEngine}`);
  });
  updateEngineUI();

  inputEl.focus();
}

function clearOutput() {
  if (outputEl) {
    outputEl.innerHTML = "";
    appendSystemMessage("<span style='color:var(--color-muted)'>Terminal cleared.</span>");
  }
}

// Auto-run if in browser
if (typeof window !== "undefined") {
  window.kRepl = {
    executeCommand,
    initRepl,
    getState: () => state,
    getEngine: () => state.engine,
    setEngine: (engine) => executeCommand(`:engine ${engine}`),
    getVfsFile,
    setVfsFile,
    getAllVfsFiles,
    handleFileUpload,
    openCodecsModal,
    registerCodec,
    unregisterCodec
  };
  if (document.readyState !== "loading") {
    initRepl();
  } else {
    document.addEventListener("DOMContentLoaded", initRepl);
  }
}
