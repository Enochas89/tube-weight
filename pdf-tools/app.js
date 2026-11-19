// RetubeCo PDF Tools — combine, organize, stamp, shrink and protect PDFs.
// Everything runs in the browser: pdf-lib (Cantoo fork, adds AES encryption and
// decryption) builds the output, pdf.js renders thumbnails and rasterizes.

const PDFLib = window.PDFLib;
const { PDFDocument, StandardFonts, rgb, degrees, PDFName, PDFHexString } = PDFLib;

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const COLORS = ["#1f5fa8", "#c2703d", "#2f9e6e", "#8e44ad", "#c94f6d", "#0e7c86", "#b8860b", "#5b6472", "#d35400", "#2c3e50"];
const SIZES = {
  letter: [612, 792], legal: [612, 1008], tabloid: [792, 1224],
  a4: [595.28, 841.89], a3: [841.89, 1190.55],
};
const SHRINK = { small: { dpi: 96, q: 0.55 }, medium: { dpi: 150, q: 0.7 }, high: { dpi: 200, q: 0.82 } };
const INK = {
  black: [0, 0, 0], gray: [0.45, 0.45, 0.45], red: [0.78, 0.1, 0.1], blue: [0.12, 0.37, 0.66],
};
const IMAGE_DPI = 150;
const MAX_IMAGE_SIDE = 5000;

const DEFAULTS = {
  filename: "combined",
  pageSize: "keep",
  orient: "auto",
  margin: 0.25,
  imageSize: "letter",
  imageMargin: 0.25,
  bookmarks: true,
  flatten: true,
  keepAnnots: true,
  split: { mode: "none", every: 1, ranges: "", restart: true },
  hf: {
    on: false, tl: "", tc: "", tr: "", bl: "", bc: "Page {n} of {total}", br: "",
    size: 10, edge: 0.4, start: 1, skip: 0, color: "black", font: "Helvetica", box: false,
  },
  wm: { on: false, text: "CONFIDENTIAL", size: 72, angle: 45, opacity: 15, color: "gray", pages: "all" },
  shrink: { on: false, preset: "medium", gray: false },
  meta: { title: "", author: "", subject: "", keywords: "" },
  sec: { print: true, copy: true, modify: false, annotate: true },
};
const SETTINGS_KEY = "retubeco.pdftools.settings.v1";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
  sources: new Map(),  // id -> source
  order: [],           // source ids, in file-list order
  pages: [],           // { uid, src, idx, rot, blank?: {w,h}, anchor? }
  sel: new Set(),
  anchorUid: null,
  undo: [],
  redo: [],
  settings: loadSettings(),
};
let uidSeq = 1;
let srcSeq = 1;
let colorSeq = 0;
const newUid = () => "p" + uidSeq++;

// Returns a fresh copy of `base` (never shared with DEFAULTS) with any
// same-typed values from `over` laid on top.
function deepMerge(base, over) {
  const out = structuredClone(base);
  if (!over || typeof over !== "object") return out;
  for (const k of Object.keys(base)) {
    if (!(k in over)) continue;
    if (base[k] && typeof base[k] === "object" && !Array.isArray(base[k])) out[k] = deepMerge(base[k], over[k]);
    else if (typeof over[k] === typeof base[k]) out[k] = over[k];
  }
  return out;
}
function loadSettings() {
  try { return deepMerge(DEFAULTS, JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}")); }
  catch { return deepMerge(DEFAULTS, {}); }
}
function saveSettings() {
  // the file name is per job, so it is not remembered between visits
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...state.settings, filename: undefined })); } catch { /* private mode */ }
}
const getPath = (obj, path) => path.split(".").reduce((o, k) => (o == null ? o : o[k]), obj);
function setPath(obj, path, val) {
  const keys = path.split(".");
  const last = keys.pop();
  keys.reduce((o, k) => o[k], obj)[last] = val;
}

// ---------------------------------------------------------------------------
// Small UI helpers
// ---------------------------------------------------------------------------
function toast(msg, isErr = false, ms = 3800) {
  const el = document.createElement("div");
  el.className = "toast" + (isErr ? " err" : "");
  el.textContent = msg;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), ms);
}
function busy(text) {
  const b = $("#busy");
  if (text === false) { b.hidden = true; return; }
  $("#busyText").textContent = text;
  b.hidden = false;
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function fmtBytes(n) {
  if (n < 1024) return n + " B";
  if (n < 1048576) return (n / 1024).toFixed(0) + " KB";
  return (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + " MB";
}
const baseName = (name) => name.replace(/\.[^.]+$/, "");
const safeFileName = (s) => (s || "").replace(/[\\/:*?"<>|]+/g, "-").replace(/\s+/g, " ").trim() || "document";

let modalResolve = null;
function modal({ title, body, ok = "OK", cancel = "Cancel", onOpen }) {
  $("#modalTitle").textContent = title;
  $("#modalBody").innerHTML = body;
  $("#modalOk").textContent = ok;
  $("#modalCancel").textContent = cancel;
  $("#modalCancel").hidden = cancel === null;
  $("#modal").hidden = false;
  const first = $("#modalBody input, #modalBody select");
  setTimeout(() => (first || $("#modalOk")).focus(), 30);
  if (onOpen) onOpen($("#modalBody"));
  return new Promise((resolve) => { modalResolve = resolve; });
}
function closeModal(result) {
  $("#modal").hidden = true;
  const r = modalResolve;
  modalResolve = null;
  if (r) r(result);
}
$("#modalForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const vals = {};
  $$("#modalBody [name]").forEach((el) => { vals[el.name] = el.type === "checkbox" ? el.checked : el.value; });
  closeModal(vals);
});
$("#modalCancel").addEventListener("click", () => closeModal(null));
$("#modal").addEventListener("mousedown", (e) => { if (e.target.id === "modal") closeModal(null); });

function askPassword(name, wrong) {
  return modal({
    title: "Password required",
    body: `<p><b>${esc(name)}</b> is password protected.</p>
      ${wrong ? '<p class="err">That password was not correct.</p>' : ""}
      <label class="field"><span>Password</span><input type="password" name="pw" autocomplete="off"></label>`,
    ok: "Unlock",
    cancel: "Skip file",
  }).then((v) => (v ? v.pw : null));
}

// Parse "1-3, 7, 10-" style lists into 0-based indexes. Reverse ranges (5-1) count down.
function parseRanges(text, max) {
  const out = [];
  const parts = String(text).split(/[,;\s]+/).filter(Boolean);
  if (!parts.length) return null;
  for (const part of parts) {
    const m = part.match(/^(\d*)\s*-\s*(\d*)$/);
    let a, b;
    if (m) {
      a = m[1] ? +m[1] : 1;
      b = m[2] ? +m[2] : max;
    } else if (/^\d+$/.test(part)) {
      a = b = +part;
    } else if (/^(odd|even)$/i.test(part)) {
      for (let i = /odd/i.test(part) ? 1 : 2; i <= max; i += 2) out.push(i - 1);
      continue;
    } else {
      throw new Error(`"${part}" is not a page or range`);
    }
    a = Math.min(Math.max(a, 1), max);
    b = Math.min(Math.max(b, 1), max);
    const step = a <= b ? 1 : -1;
    for (let i = a; step > 0 ? i <= b : i >= b; i += step) out.push(i - 1);
  }
  return out;
}
function parseRangeGroups(text, max) {
  return String(text).split(/[,;]+/).map((s) => s.trim()).filter(Boolean)
    .map((g) => parseRanges(g, max))
    .filter((idx) => idx && idx.length)
    .map((idx) => ({ idx, label: idx.length === 1 ? String(idx[0] + 1) : `${idx[0] + 1}-${idx[idx.length - 1] + 1}` }));
}

// ---------------------------------------------------------------------------
// pdf.js (shared copy in project-status/vendor)
// ---------------------------------------------------------------------------
let pdfjsPromise = null;
function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(new URL("../project-status/vendor/pdfjs/pdf.min.mjs", import.meta.url).href).then((pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = new URL("../project-status/vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;
      return pdfjs;
    }).catch((e) => { pdfjsPromise = null; throw e; });
  }
  return pdfjsPromise;
}
const PDFJS_OPTS = {
  cMapUrl: new URL("vendor/pdfjs/cmaps/", import.meta.url).href,
  cMapPacked: true,
  standardFontDataUrl: new URL("vendor/pdfjs/standard_fonts/", import.meta.url).href,
  isEvalSupported: false,
};

async function openPdfJs(bytes, name, password) {
  const pdfjs = await loadPdfJs();
  const task = pdfjs.getDocument({ ...PDFJS_OPTS, data: bytes.slice(), password });
  let pw = password;
  let cancelled = false;
  task.onPassword = async (update, reason) => {
    busy(false);
    const v = await askPassword(name, reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD);
    if (v == null) { cancelled = true; task.destroy(); return; }
    pw = v;
    busy("Reading files…");
    update(v);
  };
  try {
    const doc = await task.promise;
    return { doc, password: pw };
  } catch (e) {
    if (cancelled) { const err = new Error("skipped (no password)"); err.quiet = true; throw err; }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Adding files
// ---------------------------------------------------------------------------
const IMAGE_EXT = /\.(jpe?g|png|gif|webp|bmp|avif|jfif)$/i;
const isPdfFile = (f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name);
const isImageFile = (f) => (f.type.startsWith("image/") && !/heic|heif|svg/i.test(f.type)) || IMAGE_EXT.test(f.name);

async function loadImageSource(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    // onload rather than img.decode(): decode() can stall while the tab is in the background
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error("this image could not be read"));
      img.src = url;
    });
    let w = img.naturalWidth, h = img.naturalHeight;
    const k = Math.min(1, MAX_IMAGE_SIDE / Math.max(w, h));
    w = Math.round(w * k); h = Math.round(h * k);
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d");
    // Formats that can carry transparency stay PNG; everything else becomes JPEG.
    const keepPng = /png|gif|webp/i.test(file.type) || /\.(png|gif|webp)$/i.test(file.name);
    if (!keepPng) { ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, h); }
    ctx.drawImage(img, 0, 0, w, h); // the browser has already applied EXIF rotation
    const mime = keepPng ? "image/png" : "image/jpeg";
    const blob = await new Promise((r) => canvas.toBlob(r, mime, 0.92));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    // thumbnail
    const t = 320 / Math.max(w, h);
    const tc = document.createElement("canvas");
    tc.width = Math.max(1, Math.round(w * t)); tc.height = Math.max(1, Math.round(h * t));
    const tctx = tc.getContext("2d");
    tctx.fillStyle = "#fff"; tctx.fillRect(0, 0, tc.width, tc.height);
    tctx.drawImage(img, 0, 0, tc.width, tc.height);
    const thumb = tc.toDataURL("image/jpeg", 0.8);
    return { kind: "image", bytes, mime, w, h, pageCount: 1, thumb, fullUrl: URL.createObjectURL(blob) };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function loadPdfSource(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
  if (!head.includes("%PDF")) throw new Error("not a valid PDF");
  const { doc, password } = await openPdfJs(bytes, file.name);
  return { kind: "pdf", bytes, pdfjs: doc, password, pageCount: doc.numPages };
}

function registerSource(file, info) {
  const id = "s" + srcSeq++;
  const src = {
    id, name: file.name, base: baseName(file.name), size: file.size,
    color: COLORS[colorSeq++ % COLORS.length], bookmark: baseName(file.name),
    ...info,
  };
  state.sources.set(id, src);
  return src;
}

async function addFiles(fileList, insertAt = null) {
  const files = [...fileList];
  if (!files.length) return;
  const added = [];
  busy("Reading files…");
  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      busy(`Reading ${f.name} (${i + 1} of ${files.length})…`);
      try {
        let info;
        if (isPdfFile(f)) info = await loadPdfSource(f);
        else if (isImageFile(f)) info = await loadImageSource(f);
        else if (/heic|heif/i.test(f.type) || /\.hei[cf]$/i.test(f.name)) throw new Error("HEIC photos are not supported by browsers — export as JPG first");
        else throw new Error("not a PDF or image");
        added.push(registerSource(f, info));
      } catch (e) {
        if (!e.quiet) console.error(e);
        toast(`${f.name}: ${e.message || e}`, true, 5500);
      }
    }
  } finally {
    busy(false);
  }
  if (!added.length) return;
  pushUndo();
  const items = [];
  for (const src of added) {
    state.order.push(src.id);
    for (let i = 0; i < src.pageCount; i++) items.push({ uid: newUid(), src: src.id, idx: i, rot: 0 });
  }
  const at = insertAt == null ? state.pages.length : insertAt;
  state.pages.splice(at, 0, ...items);
  const total = items.length;
  toast(`Added ${added.length} file${added.length > 1 ? "s" : ""} · ${total} page${total > 1 ? "s" : ""}`);
  // A single first file names the output after itself; more files keep "combined".
  if (state.order.length === 1 && (!state.settings.filename || state.settings.filename === DEFAULTS.filename)) {
    state.settings.filename = added[0].base;
    syncSettingsUI();
  }
  render();
}

// ---------------------------------------------------------------------------
// Undo / redo
// ---------------------------------------------------------------------------
const snapshot = () => ({
  pages: state.pages.map((p) => ({ ...p, blank: p.blank ? { ...p.blank } : undefined })),
  order: [...state.order],
  bookmarks: Object.fromEntries([...state.sources.values()].map((s) => [s.id, s.bookmark])),
});
function restore(snap) {
  state.pages = snap.pages;
  state.order = snap.order;
  for (const [id, bm] of Object.entries(snap.bookmarks)) { const s = state.sources.get(id); if (s) s.bookmark = bm; }
  const live = new Set(state.pages.map((p) => p.uid));
  state.sel = new Set([...state.sel].filter((u) => live.has(u)));
}
function pushUndo() {
  state.undo.push(snapshot());
  if (state.undo.length > 100) state.undo.shift();
  state.redo = [];
}
function undo() {
  if (!state.undo.length) return;
  state.redo.push(snapshot());
  restore(state.undo.pop());
  render();
}
function redo() {
  if (!state.redo.length) return;
  state.undo.push(snapshot());
  restore(state.redo.pop());
  render();
}
function commit(fn) {
  pushUndo();
  fn();
  render();
}

// ---------------------------------------------------------------------------
// Thumbnails (lazy, rendered by pdf.js, cached as object URLs)
// ---------------------------------------------------------------------------
const thumbs = new Map(); // key -> { url, aspect }
const thumbWaiting = new Map(); // key -> job
let thumbActive = 0;
const thumbKey = (p) => p.src + ":" + p.idx;

function requestThumb(p) {
  if (p.blank) return;
  const key = thumbKey(p);
  if (thumbs.has(key) || thumbWaiting.has(key)) return;
  const src = state.sources.get(p.src);
  if (!src) return;
  if (src.kind === "image") {
    thumbs.set(key, { url: src.thumb, aspect: src.w / src.h });
    paintThumb(key);
    return;
  }
  thumbWaiting.set(key, { key, src, idx: p.idx, t: performance.now() });
  pumpThumbs();
}
function pumpThumbs() {
  while (thumbActive < 3) {
    const queued = [...thumbWaiting.values()].filter((j) => !j.running);
    if (!queued.length) return;
    // newest request first, so pages scrolled into view render before old ones
    const job = queued.reduce((a, b) => (b.t > a.t ? b : a));
    job.running = true;
    thumbActive++;
    renderThumb(job).catch((e) => console.warn("thumb", e)).finally(() => {
      thumbActive--;
      thumbWaiting.delete(job.key);
      pumpThumbs();
    });
  }
}
async function renderThumb({ key, src, idx }) {
  const page = await src.pdfjs.getPage(idx + 1);
  const vp1 = page.getViewport({ scale: 1 });
  const scale = Math.min(2, 340 / Math.max(vp1.width, vp1.height));
  const vp = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.82));
  thumbs.set(key, { url: URL.createObjectURL(blob), aspect: vp.width / vp.height });
  page.cleanup();
  paintThumb(key);
}
function paintThumb(key) {
  for (const el of $$(`.tile[data-key="${key}"]`)) {
    const p = state.pages.find((x) => x.uid === el.dataset.uid);
    if (p) updateTileThumb(el, p);
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
const tileEls = new Map();
const io = new IntersectionObserver((entries) => {
  for (const en of entries) {
    if (!en.isIntersecting) continue;
    const p = state.pages.find((x) => x.uid === en.target.dataset.uid);
    if (p) requestThumb(p);
  }
}, { rootMargin: "400px" });

function thumbBox() { return parseInt(getComputedStyle(document.documentElement).getPropertyValue("--thumb")) || 150; }

function sizeForThumb(aspect, rot, box) {
  // returns the un-rotated element size so that after rotating by `rot` it fits in box x box
  const r = ((rot % 360) + 360) % 360;
  const va = r % 180 ? 1 / aspect : aspect; // visual aspect
  let vw, vh;
  if (va >= 1) { vw = box; vh = box / va; } else { vh = box; vw = box * va; }
  return r % 180 ? [vh, vw] : [vw, vh];
}

function updateTileThumb(el, p) {
  const holder = el.querySelector(".tile-thumb");
  const box = thumbBox();
  let aspect, node;
  if (p.blank) {
    aspect = p.blank.w / p.blank.h;
    node = holder.querySelector(".ph") || document.createElement("div");
    node.className = "ph blank";
  } else {
    const t = thumbs.get(thumbKey(p));
    if (t) {
      aspect = t.aspect;
      node = holder.querySelector("img") || document.createElement("img");
      if (node.getAttribute("src") !== t.url) node.src = t.url;
      node.alt = "";
      node.draggable = false;
    } else {
      aspect = 8.5 / 11;
      node = holder.querySelector(".ph") || document.createElement("div");
      node.className = "ph";
    }
  }
  if (node.parentNode !== holder) holder.replaceChildren(node);
  const [w, h] = sizeForThumb(aspect, p.rot, box);
  node.style.width = w + "px";
  node.style.height = h + "px";
  node.style.transform = p.rot ? `rotate(${p.rot}deg)` : "";
}

function createTile(p) {
  const el = document.createElement("div");
  el.className = "tile";
  el.dataset.uid = p.uid;
  el.tabIndex = 0;
  el.innerHTML = `
    <input type="checkbox" class="tile-check" tabindex="-1" aria-label="Select page">
    <span class="handle" title="Drag to move">&#x2807;</span>
    <div class="tile-thumb"></div>
    <div class="tile-actions">
      <button data-tact="rotL" title="Rotate left">&#x21BA;</button>
      <button data-tact="rotR" title="Rotate right">&#x21BB;</button>
      <button data-tact="view" title="Preview">&#x1F50D;</button>
      <button data-tact="dup" title="Duplicate">&#x29C9;</button>
      <button data-tact="del" class="x" title="Delete">&#x2715;</button>
    </div>
    <div class="tile-foot"><span class="dot"></span><span class="num"></span><span class="src"></span></div>`;
  return el;
}

function updateTile(el, p, i) {
  const src = state.sources.get(p.src);
  el.dataset.key = p.blank ? "" : thumbKey(p);
  const selected = state.sel.has(p.uid);
  el.classList.toggle("selected", selected);
  el.querySelector(".tile-check").checked = selected;
  el.querySelector(".num").textContent = i + 1;
  const dot = el.querySelector(".dot");
  dot.style.background = p.blank ? "#ccd4de" : src.color;
  const label = p.blank ? "Blank page" : (src.kind === "image" ? src.name : `${src.name} · p${p.idx + 1}`);
  el.querySelector(".src").textContent = label;
  el.title = `Page ${i + 1} — ${label}`;
  let rb = el.querySelector(".rot-badge");
  if (p.rot) {
    if (!rb) { rb = document.createElement("span"); rb.className = "rot-badge"; el.appendChild(rb); }
    rb.textContent = p.rot + "°";
  } else if (rb) rb.remove();
  updateTileThumb(el, p);
}

function renderPages() {
  const grid = $("#pageGrid");
  const live = new Set(state.pages.map((p) => p.uid));
  for (const [uid, el] of tileEls) {
    if (!live.has(uid)) { io.unobserve(el); el.remove(); tileEls.delete(uid); }
  }
  state.pages.forEach((p, i) => {
    let el = tileEls.get(p.uid);
    if (!el) { el = createTile(p); tileEls.set(p.uid, el); io.observe(el); }
    updateTile(el, p, i);
    if (grid.children[i] !== el) grid.insertBefore(el, grid.children[i] || null);
  });
}

function renderFiles() {
  const list = $("#fileList");
  const counts = new Map();
  for (const p of state.pages) if (!p.blank) counts.set(p.src, (counts.get(p.src) || 0) + 1);
  list.innerHTML = state.order.map((id) => {
    const s = state.sources.get(id);
    const used = counts.get(id) || 0;
    const usedTxt = s.kind === "image" ? "image" : `${used} of ${s.pageCount} page${s.pageCount > 1 ? "s" : ""}`;
    return `<li class="file-item" data-id="${id}" style="--c:${s.color}">
      <span class="handle" title="Drag to reorder">&#x2807;</span>
      <div class="file-main">
        <div class="file-name">${esc(s.name)}</div>
        <div class="file-meta">${usedTxt} · ${fmtBytes(s.size)}${s.password ? ' · <span class="lock">&#x1F512; unlocked</span>' : ""}</div>
      </div>
      <div class="file-controls">
        ${s.kind === "pdf" && s.pageCount > 1 ? `<input type="text" class="range-input" placeholder="Pages: 1-3, 5" title="Keep only these pages of this file (e.g. 1-3, 7, 10-). Blank = all. 'odd' / 'even' work too.">
        <button class="btn" data-fact="range">Apply</button>` : ""}
        <input type="text" class="bm-input" value="${esc(s.bookmark)}" title="Bookmark name for this file" placeholder="Bookmark name">
        <button class="btn" data-fact="select" title="Select this file's pages">Select</button>
        <button class="btn" data-fact="rotate" title="Rotate all pages of this file right">&#x21BB;</button>
        <button class="btn danger" data-fact="remove" title="Remove file">&#x2715;</button>
      </div>
    </li>`;
  }).join("");
}

function render() {
  renderPages();
  renderFiles();
  const n = state.pages.length;
  document.body.classList.toggle("has-pages", n > 0);
  $("#pageCount").textContent = n ? `(${n})` : "";
  $("#fileCount").textContent = state.order.length ? `(${state.order.length})` : "";
  $("#dropzone .dz-title").textContent = n ? "+ Drop more files here, or click to add" : "Drop PDFs or images here, or click to choose";
  updateSelectionUI();
  updateExportSummary();
}

function updateSelectionUI() {
  const k = state.sel.size;
  $("#selCount").textContent = `${k} selected`;
  $$("[data-needsel]").forEach((b) => { b.disabled = k === 0; });
  $("#undoBtn").disabled = !state.undo.length;
  $("#redoBtn").disabled = !state.redo.length;
  $("#collateBtn").disabled = state.order.length < 2;
  $("#sortFilesBtn").disabled = state.order.length < 2;
  for (const [uid, el] of tileEls) {
    const s = state.sel.has(uid);
    el.classList.toggle("selected", s);
    el.querySelector(".tile-check").checked = s;
  }
}

// ---------------------------------------------------------------------------
// Page operations
// ---------------------------------------------------------------------------
const selectedPages = () => state.pages.filter((p) => state.sel.has(p.uid));
const norm = (a) => ((a % 360) + 360) % 360;

function rotatePages(uids, delta) {
  commit(() => { for (const p of state.pages) if (uids.has(p.uid)) p.rot = norm(p.rot + delta); });
}
function deletePages(uids) {
  if (!uids.size) return;
  commit(() => {
    state.pages = state.pages.filter((p) => !uids.has(p.uid));
    for (const u of uids) state.sel.delete(u);
  });
}
function duplicatePages(uids) {
  commit(() => {
    const out = [];
    const fresh = new Set();
    // duplicates of a run of selected pages go right after the run
    let run = [];
    const flush = () => { for (const p of run) { const c = { ...p, uid: newUid(), blank: p.blank ? { ...p.blank } : undefined }; out.push(c); fresh.add(c.uid); } run = []; };
    for (const p of state.pages) {
      if (uids.has(p.uid)) { out.push(p); run.push(p); } else { flush(); out.push(p); }
    }
    flush();
    state.pages = out;
    state.sel = fresh;
  });
}
function movePages(uids, targetUid, after) {
  if (targetUid && uids.has(targetUid)) return;
  commit(() => {
    const moving = state.pages.filter((p) => uids.has(p.uid));
    const rest = state.pages.filter((p) => !uids.has(p.uid));
    let at = rest.length;
    if (targetUid) { at = rest.findIndex((p) => p.uid === targetUid); if (after) at++; }
    rest.splice(at, 0, ...moving);
    state.pages = rest;
  });
}
function reversePages() {
  const sel = state.sel.size ? state.sel : null;
  commit(() => {
    if (!sel) { state.pages.reverse(); return; }
    const positions = [];
    state.pages.forEach((p, i) => { if (sel.has(p.uid)) positions.push(i); });
    const items = positions.map((i) => state.pages[i]).reverse();
    positions.forEach((pos, k) => { state.pages[pos] = items[k]; });
  });
}
async function visualSize(p) {
  if (!p) return [612, 792];
  if (p.blank) return p.rot % 180 ? [p.blank.h, p.blank.w] : [p.blank.w, p.blank.h];
  const src = state.sources.get(p.src);
  if (src.kind === "image") {
    const [w, h] = imagePageSize(src);
    return p.rot % 180 ? [h, w] : [w, h];
  }
  try {
    const page = await src.pdfjs.getPage(p.idx + 1);
    const vp = page.getViewport({ scale: 1, rotation: norm(page.rotate + p.rot) });
    return [vp.width, vp.height];
  } catch { return [612, 792]; }
}
function imagePageSize(src) {
  const S = state.settings;
  if (S.imageSize === "image") return [src.w * 72 / IMAGE_DPI, src.h * 72 / IMAGE_DPI];
  const [W, H] = SIZES[S.imageSize] || SIZES.letter;
  return src.w > src.h ? [H, W] : [W, H];
}
async function insertBlank() {
  const sel = selectedPages();
  const ref = sel.length ? sel[sel.length - 1] : state.pages[state.pages.length - 1];
  const [w, h] = await visualSize(ref);
  commit(() => {
    const at = ref ? state.pages.indexOf(ref) + 1 : 0;
    const anchor = ref ? (ref.blank ? ref.anchor : ref.src) : null;
    const item = { uid: newUid(), src: null, idx: -1, rot: 0, blank: { w, h }, anchor };
    state.pages.splice(at, 0, item);
    state.sel = new Set([item.uid]);
  });
}
async function moveToPrompt() {
  const v = await modal({
    title: "Move selected pages",
    body: `<p>Move ${state.sel.size} page${state.sel.size > 1 ? "s" : ""} so the first one becomes page…</p>
      <label class="field"><span>New position (1–${state.pages.length - state.sel.size + 1})</span><input type="number" name="pos" min="1" value="1"></label>`,
    ok: "Move",
  });
  if (!v) return;
  const rest = state.pages.filter((p) => !state.sel.has(p.uid));
  const pos = Math.min(Math.max(parseInt(v.pos, 10) || 1, 1), rest.length + 1);
  if (pos > rest.length) movePages(new Set(state.sel), null, false);
  else movePages(new Set(state.sel), rest[pos - 1].uid, false);
}

// Regroup pages after the file order changes: pages follow their file, keeping
// their order within the file. Blank pages travel with the file they follow.
function regroupByFiles() {
  const rank = new Map(state.order.map((id, i) => [id, i]));
  const key = (p) => rank.get(p.blank ? p.anchor : p.src) ?? 1e9;
  state.pages = state.pages.map((p, i) => ({ p, i })).sort((a, b) => key(a.p) - key(b.p) || a.i - b.i).map((x) => x.p);
}

async function collate() {
  if (state.order.length < 2) return;
  const opts = state.order.map((id) => `<option value="${id}">${esc(state.sources.get(id).name)}</option>`).join("");
  const v = await modal({
    title: "Collate double-sided scans",
    body: `<p>Interleave two files page by page: A1, B1, A2, B2… Use this when the fronts and backs of a stack were scanned separately.</p>
      <label class="field"><span>Fronts (A)</span><select name="a">${opts}</select></label>
      <label class="field"><span>Backs (B)</span><select name="b">${opts}</select></label>
      <label class="check"><input type="checkbox" name="rev" checked> Backs were scanned in reverse order (flipped stack)</label>`,
    ok: "Collate",
    onOpen: (body) => { body.querySelector('[name="b"]').selectedIndex = 1; },
  });
  if (!v) return;
  if (v.a === v.b) { toast("Pick two different files", true); return; }
  commit(() => {
    const A = state.pages.filter((p) => p.src === v.a);
    let B = state.pages.filter((p) => p.src === v.b);
    if (v.rev) B = B.reverse();
    const merged = [];
    for (let i = 0; i < Math.max(A.length, B.length); i++) {
      if (A[i]) merged.push(A[i]);
      if (B[i]) merged.push(B[i]);
    }
    const first = state.pages.findIndex((p) => p.src === v.a || p.src === v.b);
    const rest = state.pages.filter((p) => p.src !== v.a && p.src !== v.b);
    const before = state.pages.slice(0, first).filter((p) => p.src !== v.a && p.src !== v.b).length;
    rest.splice(before, 0, ...merged);
    state.pages = rest;
  });
  toast("Pages collated");
}

function selectByRange(text) {
  try {
    const idx = parseRanges(text, state.pages.length);
    if (!idx) return;
    state.sel = new Set(idx.map((i) => state.pages[i].uid));
    updateSelectionUI();
    const first = tileEls.get(state.pages[idx[0]].uid);
    if (first) first.scrollIntoView({ block: "nearest", behavior: "smooth" });
  } catch (e) { toast(e.message, true); }
}

// ---------------------------------------------------------------------------
// Event wiring: toolbar, tiles, files
// ---------------------------------------------------------------------------
$("#toolbar").addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (!b || b.disabled) return;
  const sel = new Set(state.sel);
  switch (b.dataset.act) {
    case "selectAll": state.sel = new Set(state.pages.map((p) => p.uid)); updateSelectionUI(); break;
    case "selectNone": state.sel.clear(); updateSelectionUI(); break;
    case "selectOdd": state.sel = new Set(state.pages.filter((_, i) => i % 2 === 0).map((p) => p.uid)); updateSelectionUI(); break;
    case "selectEven": state.sel = new Set(state.pages.filter((_, i) => i % 2 === 1).map((p) => p.uid)); updateSelectionUI(); break;
    case "rotL": rotatePages(sel, -90); break;
    case "rotR": rotatePages(sel, 90); break;
    case "dup": duplicatePages(sel); break;
    case "del": deletePages(sel); break;
    case "move": moveToPrompt(); break;
    case "reverse": reversePages(); break;
    case "blank": insertBlank(); break;
    case "extract": exportPdf("extract"); break;
  }
});
$("#selectRangeForm").addEventListener("submit", (e) => { e.preventDefault(); selectByRange($("#selectRange").value); });
$("#undoBtn").addEventListener("click", undo);
$("#redoBtn").addEventListener("click", redo);
$("#collateBtn").addEventListener("click", collate);
$("#sortFilesBtn").addEventListener("click", () => {
  commit(() => {
    state.order.sort((a, b) => state.sources.get(a).name.localeCompare(state.sources.get(b).name, undefined, { numeric: true, sensitivity: "base" }));
    regroupByFiles();
  });
});

const zoom = $("#zoom");
try { const z = localStorage.getItem("retubeco.pdftools.zoom"); if (z) zoom.value = z; } catch { /* ignore */ }
function applyZoom() {
  document.documentElement.style.setProperty("--thumb", zoom.value + "px");
  for (const p of state.pages) { const el = tileEls.get(p.uid); if (el) updateTileThumb(el, p); }
}
zoom.addEventListener("input", () => { applyZoom(); try { localStorage.setItem("retubeco.pdftools.zoom", zoom.value); } catch { /* ignore */ } });
applyZoom();

let suppressClick = false;
$("#pageGrid").addEventListener("click", (e) => {
  if (suppressClick) { suppressClick = false; return; }
  const tile = e.target.closest(".tile");
  if (!tile) return;
  const uid = tile.dataset.uid;
  const act = e.target.closest("[data-tact]");
  if (act) {
    const one = new Set([uid]);
    switch (act.dataset.tact) {
      case "rotL": rotatePages(one, -90); break;
      case "rotR": rotatePages(one, 90); break;
      case "dup": duplicatePages(one); break;
      case "del": deletePages(one); break;
      case "view": openViewer(uid); break;
    }
    return;
  }
  const isCheck = e.target.classList.contains("tile-check");
  const coarse = matchMedia("(hover: none)").matches;
  if (e.shiftKey && state.anchorUid) {
    const a = state.pages.findIndex((p) => p.uid === state.anchorUid);
    const b = state.pages.findIndex((p) => p.uid === uid);
    if (a >= 0 && b >= 0) {
      if (!(e.ctrlKey || e.metaKey)) state.sel.clear();
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) state.sel.add(state.pages[i].uid);
    }
  } else if (e.ctrlKey || e.metaKey || isCheck || coarse) {
    if (state.sel.has(uid)) state.sel.delete(uid); else state.sel.add(uid);
    state.anchorUid = uid;
  } else {
    state.sel = new Set([uid]);
    state.anchorUid = uid;
  }
  updateSelectionUI();
});
$("#pageGrid").addEventListener("dblclick", (e) => {
  const tile = e.target.closest(".tile");
  if (tile && !e.target.closest("[data-tact], .tile-check")) openViewer(tile.dataset.uid);
});

$("#fileList").addEventListener("click", (e) => {
  const b = e.target.closest("[data-fact]");
  if (!b) return;
  const li = b.closest(".file-item");
  const id = li.dataset.id;
  const src = state.sources.get(id);
  switch (b.dataset.fact) {
    case "remove":
      commit(() => {
        state.order = state.order.filter((x) => x !== id);
        state.pages = state.pages.filter((p) => p.src !== id);
        for (const p of state.pages) if (p.blank && p.anchor === id) p.anchor = null;
      });
      break;
    case "select":
      state.sel = new Set(state.pages.filter((p) => p.src === id).map((p) => p.uid));
      updateSelectionUI();
      break;
    case "rotate":
      rotatePages(new Set(state.pages.filter((p) => p.src === id).map((p) => p.uid)), 90);
      break;
    case "range": {
      const text = li.querySelector(".range-input").value.trim();
      let idx;
      try { idx = text ? parseRanges(text, src.pageCount) : [...Array(src.pageCount).keys()]; }
      catch (err) { toast(err.message, true); return; }
      commit(() => {
        let at = state.pages.findIndex((p) => p.src === id);
        const old = state.pages.filter((p) => p.src === id);
        const rotOf = new Map(old.map((p) => [p.idx, p.rot]));
        state.pages = state.pages.filter((p) => p.src !== id);
        if (at < 0) at = state.pages.length;
        else at = Math.min(at, state.pages.length);
        state.pages.splice(at, 0, ...idx.map((i) => ({ uid: newUid(), src: id, idx: i, rot: rotOf.get(i) || 0 })));
      });
      toast(`${src.name}: using ${idx.length} page${idx.length > 1 ? "s" : ""}`);
      break;
    }
  }
});
$("#fileList").addEventListener("change", (e) => {
  if (!e.target.classList.contains("bm-input")) return;
  const s = state.sources.get(e.target.closest(".file-item").dataset.id);
  if (s) s.bookmark = e.target.value.trim() || s.base;
});
$("#fileList").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.classList.contains("range-input")) {
    e.preventDefault();
    e.target.closest(".file-item").querySelector('[data-fact="range"]').click();
  }
});

// ---------------------------------------------------------------------------
// Drag to reorder (pointer events: mouse drags anywhere on the item, touch
// uses the handle so normal scrolling still works)
// ---------------------------------------------------------------------------
function makeSortable(container, { item, axis, getIds, onDrop, label }) {
  container.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const el = e.target.closest(item);
    if (!el || !container.contains(el)) return;
    const onHandle = !!e.target.closest(".handle");
    if (e.pointerType !== "mouse" && !onHandle) return;
    if (!onHandle && e.target.closest("button, input, select, textarea, a")) return;
    const sx = e.clientX, sy = e.clientY;
    let dragging = false, ids = null, ghost = null, target = null, after = false, raf = 0, lastY = sy;
    const items = () => $$(item, container);
    const clearMarks = () => items().forEach((x) => x.classList.remove("drop-before", "drop-after"));

    const autoScroll = () => {
      if (!dragging) return;
      const edge = 70;
      if (lastY < edge) window.scrollBy(0, -Math.ceil((edge - lastY) / 4));
      else if (lastY > innerHeight - edge) window.scrollBy(0, Math.ceil((lastY - (innerHeight - edge)) / 4));
      raf = requestAnimationFrame(autoScroll);
    };
    const move = (ev) => {
      lastY = ev.clientY;
      if (!dragging) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return;
        dragging = true;
        ids = getIds(el);
        items().forEach((x) => { if (ids.has(x.dataset.uid || x.dataset.id)) x.classList.add("dragging"); });
        ghost = document.createElement("div");
        ghost.className = "drag-ghost";
        ghost.textContent = label(ids.size);
        document.body.appendChild(ghost);
        raf = requestAnimationFrame(autoScroll);
      }
      ev.preventDefault();
      ghost.style.left = ev.clientX + "px";
      ghost.style.top = ev.clientY + "px";
      const over = document.elementFromPoint(ev.clientX, ev.clientY);
      const t = over && over.closest(item);
      clearMarks();
      target = null;
      if (t && container.contains(t)) {
        const r = t.getBoundingClientRect();
        after = axis === "x" ? ev.clientX > r.left + r.width / 2 : ev.clientY > r.top + r.height / 2;
        target = t;
        t.classList.add(after ? "drop-after" : "drop-before");
      }
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      cancelAnimationFrame(raf);
      if (!dragging) return;
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 50);
      ghost.remove();
      clearMarks();
      items().forEach((x) => x.classList.remove("dragging"));
      if (target) onDrop(ids, target.dataset.uid || target.dataset.id, after);
    };
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });
}

makeSortable($("#pageGrid"), {
  item: ".tile",
  axis: "x",
  getIds: (el) => {
    const uid = el.dataset.uid;
    if (!state.sel.has(uid)) { state.sel = new Set([uid]); state.anchorUid = uid; updateSelectionUI(); }
    return new Set(state.sel);
  },
  onDrop: (ids, targetUid, after) => movePages(ids, targetUid, after),
  label: (n) => `Moving ${n} page${n > 1 ? "s" : ""}`,
});
makeSortable($("#fileList"), {
  item: ".file-item",
  axis: "y",
  getIds: (el) => new Set([el.dataset.id]),
  onDrop: (ids, targetId, after) => {
    const [id] = ids;
    if (id === targetId) return;
    commit(() => {
      const o = state.order.filter((x) => x !== id);
      let at = o.indexOf(targetId);
      if (after) at++;
      o.splice(at, 0, id);
      state.order = o;
      regroupByFiles();
    });
  },
  label: () => "Moving file",
});

// ---------------------------------------------------------------------------
// File input, drag & drop from the desktop, paste
// ---------------------------------------------------------------------------
const fileInput = $("#fileInput");
$("#addFilesBtn").addEventListener("click", () => fileInput.click());
$("#dropzone").addEventListener("click", () => fileInput.click());
$("#dropzone").addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileInput.click(); } });
fileInput.addEventListener("change", () => { addFiles(fileInput.files); fileInput.value = ""; });

let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
window.addEventListener("dragenter", (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; document.body.classList.add("drag-files"); });
window.addEventListener("dragleave", (e) => { if (!hasFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove("drag-files"); });
window.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove("drag-files");
  // Dropped onto a page: insert after it
  const tile = document.elementFromPoint(e.clientX, e.clientY)?.closest(".tile");
  const at = tile ? state.pages.findIndex((p) => p.uid === tile.dataset.uid) + 1 : null;
  addFiles(e.dataTransfer.files, at);
});
window.addEventListener("paste", (e) => {
  if (e.target.closest && e.target.closest("input, textarea")) return;
  const files = [...(e.clipboardData?.items || [])].filter((i) => i.kind === "file").map((i) => i.getAsFile()).filter(Boolean)
    .map((f, i) => (f.name && f.name !== "image.png" ? f : new File([f], `Pasted image ${new Date().toLocaleTimeString().replace(/:/g, ".")}${i ? "-" + i : ""}.png`, { type: f.type })));
  if (files.length) { e.preventDefault(); addFiles(files); }
});

// ---------------------------------------------------------------------------
// Keyboard shortcuts
// ---------------------------------------------------------------------------
window.addEventListener("keydown", (e) => {
  if (!$("#modal").hidden) { if (e.key === "Escape") closeModal(null); return; }
  if (!$("#viewer").hidden) {
    if (e.key === "Escape") closeViewer();
    else if (e.key === "ArrowLeft") viewerStep(-1);
    else if (e.key === "ArrowRight") viewerStep(1);
    return;
  }
  if (e.target.closest("input, textarea, select")) return;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (mod && k === "z" && !e.shiftKey) { e.preventDefault(); undo(); }
  else if ((mod && k === "y") || (mod && k === "z" && e.shiftKey)) { e.preventDefault(); redo(); }
  else if (mod && k === "a") { e.preventDefault(); state.sel = new Set(state.pages.map((p) => p.uid)); updateSelectionUI(); }
  else if (mod && k === "d") { e.preventDefault(); if (state.sel.size) duplicatePages(new Set(state.sel)); }
  else if (mod && k === "o") { e.preventDefault(); fileInput.click(); }
  else if (mod && k === "s") { e.preventDefault(); exportPdf("download"); }
  else if (e.key === "Delete" || e.key === "Backspace") { if (state.sel.size) { e.preventDefault(); deletePages(new Set(state.sel)); } }
  else if (k === "r" && !mod) { if (state.sel.size) rotatePages(new Set(state.sel), e.shiftKey ? -90 : 90); }
  else if (e.key === "Escape") { state.sel.clear(); updateSelectionUI(); }
  else if (e.key === " " && document.activeElement?.classList.contains("tile")) { e.preventDefault(); openViewer(document.activeElement.dataset.uid); }
});

$("#shortcutsBtn").addEventListener("click", () => modal({
  title: "Keyboard shortcuts",
  body: `<table class="shortcuts">
    <tr><td><kbd>Ctrl</kbd>+<kbd>O</kbd></td><td>Add files</td></tr>
    <tr><td><kbd>Ctrl</kbd>+<kbd>V</kbd></td><td>Paste a screenshot as a page</td></tr>
    <tr><td><kbd>Ctrl</kbd>+<kbd>S</kbd></td><td>Combine &amp; download</td></tr>
    <tr><td>Click / <kbd>Ctrl</kbd>+click / <kbd>Shift</kbd>+click</td><td>Select one / toggle / range</td></tr>
    <tr><td><kbd>Ctrl</kbd>+<kbd>A</kbd>, <kbd>Esc</kbd></td><td>Select all, clear selection</td></tr>
    <tr><td><kbd>R</kbd>, <kbd>Shift</kbd>+<kbd>R</kbd></td><td>Rotate right / left</td></tr>
    <tr><td><kbd>Ctrl</kbd>+<kbd>D</kbd></td><td>Duplicate</td></tr>
    <tr><td><kbd>Del</kbd></td><td>Delete selected</td></tr>
    <tr><td><kbd>Ctrl</kbd>+<kbd>Z</kbd>, <kbd>Ctrl</kbd>+<kbd>Y</kbd></td><td>Undo, redo</td></tr>
    <tr><td>Double-click, <kbd>Space</kbd></td><td>Preview page (<kbd>&larr;</kbd> <kbd>&rarr;</kbd> to flip)</td></tr>
  </table>`,
  ok: "Close",
  cancel: null,
}));

// ---------------------------------------------------------------------------
// Large page viewer
// ---------------------------------------------------------------------------
let viewerUid = null;
let viewerToken = 0;
function openViewer(uid) { viewerUid = uid; $("#viewer").hidden = false; drawViewer(); }
function closeViewer() { $("#viewer").hidden = true; $("#viewerStage").replaceChildren(); viewerUid = null; }
function viewerStep(d) {
  const i = state.pages.findIndex((p) => p.uid === viewerUid);
  const j = i + d;
  if (j < 0 || j >= state.pages.length) return;
  viewerUid = state.pages[j].uid;
  drawViewer();
}
async function drawViewer() {
  const token = ++viewerToken;
  const i = state.pages.findIndex((p) => p.uid === viewerUid);
  if (i < 0) { closeViewer(); return; }
  const p = state.pages[i];
  const src = state.sources.get(p.src);
  $("#viewerTitle").textContent = `Page ${i + 1} of ${state.pages.length} — ${p.blank ? "Blank page" : src.name + (src.kind === "pdf" ? ` · p${p.idx + 1}` : "")}`;
  const stage = $("#viewerStage");
  const maxW = stage.clientWidth - 20, maxH = stage.clientHeight - 20;
  if (p.blank) {
    const [w, h] = await visualSize(p);
    const s = Math.min(maxW / w, maxH / h);
    const d = document.createElement("div");
    d.className = "ph";
    d.style.width = w * s + "px"; d.style.height = h * s + "px";
    stage.replaceChildren(d);
    return;
  }
  if (src.kind === "image") {
    const img = document.createElement("img");
    img.src = src.fullUrl;
    const r = p.rot % 180;
    const [w, h] = r ? [src.h, src.w] : [src.w, src.h];
    const s = Math.min(maxW / w, maxH / h);
    img.style.width = src.w * s + "px"; img.style.height = src.h * s + "px";
    img.style.maxWidth = "none"; img.style.maxHeight = "none";
    img.style.transform = p.rot ? `rotate(${p.rot}deg)` : "";
    stage.replaceChildren(img);
    return;
  }
  const page = await src.pdfjs.getPage(p.idx + 1);
  if (token !== viewerToken) return;
  const rotation = norm(page.rotate + p.rot);
  const vp1 = page.getViewport({ scale: 1, rotation });
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const s = Math.min(maxW / vp1.width, maxH / vp1.height);
  const vp = page.getViewport({ scale: s * dpr, rotation });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
  canvas.style.width = vp.width / dpr + "px"; canvas.style.height = vp.height / dpr + "px";
  await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
  if (token !== viewerToken) return;
  stage.replaceChildren(canvas);
}
$("#viewerClose").addEventListener("click", closeViewer);
$("#viewerPrev").addEventListener("click", () => viewerStep(-1));
$("#viewerNext").addEventListener("click", () => viewerStep(1));
$("#viewerRotL").addEventListener("click", () => { rotatePages(new Set([viewerUid]), -90); drawViewer(); });
$("#viewerRotR").addEventListener("click", () => { rotatePages(new Set([viewerUid]), 90); drawViewer(); });
$("#viewer").addEventListener("click", (e) => { if (e.target.id === "viewerStage") closeViewer(); });

// ---------------------------------------------------------------------------
// Settings panel binding
// ---------------------------------------------------------------------------
function syncSettingsUI() {
  for (const el of $$("[data-s]")) {
    const v = getPath(state.settings, el.dataset.s);
    if (el.type === "checkbox") el.checked = !!v; else el.value = v ?? "";
  }
  updateConditional();
  updateBadges();
}
function updateConditional() {
  for (const el of $$("[data-show]")) {
    const m = el.dataset.show.match(/^([\w.]+)(!?=)(.*)$/);
    const v = String(getPath(state.settings, m[1]));
    el.hidden = m[2] === "=" ? v !== m[3] : v === m[3];
  }
}
function updateBadges() {
  const S = state.settings;
  const set = (id, on, txt) => { const b = $(id); b.textContent = on ? txt : "off"; b.classList.toggle("on", on); };
  set("#hfBadge", S.hf.on, "on");
  set("#wmBadge", S.wm.on, "on");
  set("#shrinkBadge", S.shrink.on, S.shrink.preset);
  const u = $("#secUser").value, o = $("#secOwner").value;
  set("#secBadge", !!(u || o), u ? "locked" : "restricted");
}
document.addEventListener("input", onSettingInput);
document.addEventListener("change", onSettingInput);
function onSettingInput(e) {
  const el = e.target;
  if (el.id === "secUser" || el.id === "secOwner") { updateBadges(); return; }
  if (!el.dataset || !el.dataset.s) return;
  const path = el.dataset.s;
  const cur = getPath(DEFAULTS, path);
  let v;
  if (el.type === "checkbox") v = el.checked;
  else if (typeof cur === "number") { v = parseFloat(el.value); if (!Number.isFinite(v)) { if (e.type === "change") el.value = getPath(state.settings, path); return; } }
  else v = el.value;
  setPath(state.settings, path, v);
  saveSettings();
  updateConditional();
  updateBadges();
  updateExportSummary();
}
const HF_PRESETS = {
  pageOf: { tl: "", tc: "", tr: "", bl: "", bc: "Page {n} of {total}", br: "" },
  plain: { tl: "", tc: "", tr: "", bl: "", bc: "{n}", br: "" },
  bates: { tl: "", tc: "", tr: "", bl: "", bc: "", br: "RTC-{n:6}" },
  file: { tl: "", tc: "", tr: "", bl: "{file}", bc: "", br: "Page {n} of {total}" },
  clear: { tl: "", tc: "", tr: "", bl: "", bc: "", br: "" },
};
document.addEventListener("click", (e) => {
  const p = e.target.closest("[data-preset]");
  if (p) {
    Object.assign(state.settings.hf, HF_PRESETS[p.dataset.preset]);
    if (p.dataset.preset !== "clear") state.settings.hf.on = true;
    saveSettings(); syncSettingsUI();
  }
  const w = e.target.closest("[data-wm]");
  if (w) { state.settings.wm.text = w.dataset.wm; state.settings.wm.on = true; saveSettings(); syncSettingsUI(); }
});
$("#resetSettings").addEventListener("click", () => {
  const fn = state.settings.filename;
  state.settings = deepMerge(DEFAULTS, {});
  state.settings.filename = fn;
  $("#secUser").value = ""; $("#secOwner").value = "";
  saveSettings(); syncSettingsUI(); updateExportSummary();
  toast("Settings reset");
});

function outputGroups(items) {
  const S = state.settings;
  const base = safeFileName(S.filename);
  const mode = S.split.mode;
  if (mode === "every") {
    const n = Math.max(1, Math.floor(S.split.every) || 1);
    const out = [];
    for (let i = 0; i < items.length; i += n) {
      const g = items.slice(i, i + n);
      out.push({ items: g, name: `${base}-${n === 1 ? "p" + (i + 1) : `p${i + 1}-${i + g.length}`}` });
    }
    return out;
  }
  if (mode === "files") {
    const groups = new Map();
    let last = null;
    for (const p of items) {
      const key = p.blank ? (p.anchor || last || "blank") : p.src;
      last = key;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(p);
    }
    const used = new Set();
    return [...groups.entries()].map(([key, g]) => {
      let name = safeFileName(state.sources.get(key)?.base || "blank pages");
      while (used.has(name.toLowerCase())) name += "-2";
      used.add(name.toLowerCase());
      return { items: g, name };
    });
  }
  if (mode === "ranges") {
    const groups = parseRangeGroups(S.split.ranges, items.length);
    if (!groups.length) throw new Error("Enter page ranges for the split, like 1-3, 4-10");
    return groups.map((g) => ({ items: g.idx.map((i) => items[i]), name: `${base}-p${g.label}` }));
  }
  return [{ items, name: base }];
}

function updateExportSummary() {
  const n = state.pages.length;
  const files = new Set(state.pages.filter((p) => !p.blank).map((p) => p.src)).size;
  let parts = 1;
  try { parts = n ? outputGroups(state.pages).length : 0; } catch { parts = 0; }
  const btn = $("#downloadBtn");
  btn.disabled = n === 0;
  $("#previewBtn").disabled = n === 0;
  if (state.settings.split.mode === "none") btn.textContent = files > 1 ? "Combine & download" : "Download PDF";
  else btn.textContent = parts > 1 ? `Split & download ${parts} PDFs (.zip)` : "Download PDF";
  $("#exportSummary").textContent = n ? `${n} page${n > 1 ? "s" : ""} from ${files} file${files === 1 ? "" : "s"}` : "Add files to get started";
}

// ---------------------------------------------------------------------------
// Building the PDF
// ---------------------------------------------------------------------------
function tokenize(text, ctx) {
  return text.replace(/\{(n|total|file|page|date)(?::(\d+))?\}/gi, (_, k, pad) => {
    k = k.toLowerCase();
    let v;
    if (k === "n") v = String(ctx.n);
    else if (k === "total") v = String(ctx.total);
    else if (k === "file") v = ctx.file;
    else if (k === "page") v = String(ctx.page);
    else v = ctx.date;
    return pad && /^\d+$/.test(v) ? v.padStart(+pad, "0") : v;
  });
}
// Standard PDF fonts only cover Latin-1 (WinAnsi); swap anything else out.
function winAnsiSafe(font, s) {
  let out = "";
  for (const ch of s) {
    try { font.encodeText(ch); out += ch; } catch { out += "?"; }
  }
  return out;
}

// Map a point in "what you see" coordinates (origin bottom-left of the
// displayed, rotated page) to the page's own coordinate space.
function visualToPage(page, X, Y) {
  const r = norm(page.getRotation().angle);
  const { x: bx, y: by, width: w, height: h } = page.getCropBox();
  switch (r) {
    case 90: return [bx + w - Y, by + X];
    case 180: return [bx + w - X, by + h - Y];
    case 270: return [bx + Y, by + h - X];
    default: return [bx + X, by + Y];
  }
}
function visualSizeOf(page) {
  const r = norm(page.getRotation().angle);
  const { width: w, height: h } = page.getCropBox();
  return r % 180 ? [h, w] : [w, h];
}
function drawVisualText(page, text, X, Y, { font, size, color, opacity = 1, angle = 0 }) {
  const r = norm(page.getRotation().angle);
  const [x, y] = visualToPage(page, X, Y);
  page.drawText(text, { x, y, font, size, color, opacity, rotate: degrees(r + angle) });
}
function drawVisualRect(page, X, Y, w, h, color) {
  const r = norm(page.getRotation().angle);
  const [x, y] = visualToPage(page, X, Y);
  page.drawRectangle({ x, y, width: w, height: h, color, rotate: degrees(r), borderWidth: 0 });
}

// Draw an embedded page or image so it appears rotated clockwise by `r`
// with its visual bottom-left corner at (x0, y0).
function drawRotated(page, obj, isImage, w, h, r, x0, y0) {
  let x = x0, y = y0, rot = 0;
  if (r === 90) { y = y0 + w; rot = -90; }
  else if (r === 180) { x = x0 + w; y = y0 + h; rot = 180; }
  else if (r === 270) { x = x0 + h; rot = 90; }
  const opts = { x, y, width: w, height: h, rotate: degrees(rot) };
  if (isImage) page.drawImage(obj, opts); else page.drawPage(obj, opts);
}

async function loadSourceDoc(run, src) {
  if (run.docs.has(src.id)) return run.docs.get(src.id);
  let doc = null;
  try {
    doc = await PDFDocument.load(src.bytes, { ignoreEncryption: true, updateMetadata: false });
    if (doc.isEncrypted) doc = await PDFDocument.load(src.bytes, { password: src.password || "", updateMetadata: false });
    if (state.settings.flatten) {
      try {
        const form = doc.getForm();
        if (form.getFields().length) form.flatten();
      } catch (e) {
        console.warn("flatten failed", src.name, e);
        run.warnings.add(`${src.name}: form fields could not be flattened`);
      }
    }
  } catch (e) {
    console.warn("pdf-lib could not read", src.name, e);
    run.warnings.add(`${src.name}: could not be copied directly, so its pages were rebuilt as images`);
    doc = null;
  }
  run.docs.set(src.id, doc);
  return doc;
}

async function renderPageJpeg(pdfjsDoc, pageNo, dpi, quality, gray, extraRot = 0) {
  const page = await pdfjsDoc.getPage(pageNo);
  const rotation = norm(page.rotate + extraRot);
  const vp1 = page.getViewport({ scale: 1, rotation });
  let scale = dpi / 72;
  const maxPx = 7000;
  scale = Math.min(scale, maxPx / Math.max(vp1.width, vp1.height));
  const vp = page.getViewport({ scale, rotation });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext("2d", { willReadFrequently: gray });
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  // "print" intent: renders print appearances and does not wait on animation
  // frames, so exports keep going in a background tab.
  await page.render({ canvasContext: ctx, viewport: vp, intent: "print" }).promise;
  if (gray) {
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      d[i] = d[i + 1] = d[i + 2] = g;
    }
    ctx.putImageData(img, 0, 0);
  }
  const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", quality));
  page.cleanup();
  canvas.width = canvas.height = 0;
  return { bytes: new Uint8Array(await blob.arrayBuffer()), w: vp1.width, h: vp1.height };
}

function addOutline(doc, entries) {
  if (!entries.length) return;
  const ctx = doc.context;
  const pages = doc.getPages();
  const outlineRef = ctx.nextRef();
  const refs = entries.map(() => ctx.nextRef());
  entries.forEach((en, i) => {
    const d = ctx.obj({
      Title: PDFHexString.fromText(en.title),
      Parent: outlineRef,
      Dest: [pages[en.page].ref, "XYZ", null, null, null],
    });
    if (i > 0) d.set(PDFName.of("Prev"), refs[i - 1]);
    if (i < refs.length - 1) d.set(PDFName.of("Next"), refs[i + 1]);
    ctx.assign(refs[i], d);
  });
  ctx.assign(outlineRef, ctx.obj({ Type: "Outlines", First: refs[0], Last: refs[refs.length - 1], Count: refs.length }));
  doc.catalog.set(PDFName.of("Outlines"), outlineRef);
  doc.catalog.set(PDFName.of("PageMode"), PDFName.of("UseOutlines"));
}

async function buildPdf(items, run, numbering, progress) {
  const S = state.settings;
  const out = await PDFDocument.create();
  const normalize = S.pageSize !== "keep";

  // 1. Resolve every page: where it comes from and how big it looks.
  const infos = [];
  for (const it of items) {
    if (it.blank) { infos.push({ type: "blank", it, w: it.blank.w, h: it.blank.h, r: norm(it.rot) }); continue; }
    const src = state.sources.get(it.src);
    if (src.kind === "image") {
      infos.push({ type: "image", it, src, w: src.w * 72 / IMAGE_DPI, h: src.h * 72 / IMAGE_DPI, r: norm(it.rot) });
      continue;
    }
    const doc = await loadSourceDoc(run, src);
    if (doc) {
      const pg = doc.getPage(it.idx);
      const cb = pg.getCropBox();
      infos.push({ type: "pdf", it, src, doc, pg, cb, w: cb.width, h: cb.height, r: norm(pg.getRotation().angle + it.rot) });
    } else {
      const key = src.id + ":" + it.idx;
      if (!run.raster.has(key)) {
        progress(`Rebuilding ${src.name} page ${it.idx + 1}…`);
        run.raster.set(key, await renderPageJpeg(src.pdfjs, it.idx + 1, 200, 0.85, false));
      }
      const ras = run.raster.get(key);
      infos.push({ type: "raster", it, src, ras, w: ras.w, h: ras.h, r: norm(it.rot) });
    }
  }
  for (const f of infos) { f.vw = f.r % 180 ? f.h : f.w; f.vh = f.r % 180 ? f.w : f.h; }

  // 2. Batch-copy / batch-embed PDF pages per source document.
  const copied = new Map(); // srcId -> PDFPage[] (in order)
  const embedded = new Map(); // srcId:idx -> PDFEmbeddedPage
  const bySrc = new Map();
  for (const f of infos) if (f.type === "pdf") { if (!bySrc.has(f.src.id)) bySrc.set(f.src.id, []); bySrc.get(f.src.id).push(f); }
  for (const [id, fs] of bySrc) {
    const doc = fs[0].doc;
    if (!normalize) {
      copied.set(id, await out.copyPages(doc, fs.map((f) => f.it.idx)));
    } else {
      const uniq = [...new Set(fs.map((f) => f.it.idx))];
      const pages = uniq.map((i) => doc.getPage(i));
      const boxes = pages.map((p) => { const b = p.getCropBox(); return { left: b.x, bottom: b.y, right: b.x + b.width, top: b.y + b.height }; });
      const emb = await out.embedPages(pages, boxes);
      uniq.forEach((i, k) => embedded.set(id + ":" + i, emb[k]));
    }
  }
  const images = new Map();
  async function imageFor(f) {
    const key = f.type === "image" ? f.src.id : f.src.id + ":" + f.it.idx;
    if (!images.has(key)) {
      if (f.type === "image") images.set(key, f.src.mime === "image/png" ? await out.embedPng(f.src.bytes) : await out.embedJpg(f.src.bytes));
      else images.set(key, await out.embedJpg(f.ras.bytes));
    }
    return images.get(key);
  }

  // Target page size when pages get placed on a new sheet.
  const first = infos[0];
  function target(f) {
    let W, H, m;
    if (normalize) {
      [W, H] = S.pageSize === "first" ? [first.vw, first.vh] : SIZES[S.pageSize];
      m = Math.max(0, S.margin) * 72;
      const wantLand = S.orient === "landscape" || (S.orient === "auto" && f.vw > f.vh);
      if ((W > H) !== wantLand && !(S.pageSize === "first" && S.orient === "auto" && f === first)) [W, H] = [H, W];
    } else if (f.type === "image") {
      if (S.imageSize === "image") { W = f.vw; H = f.vh; m = 0; }
      else {
        [W, H] = SIZES[S.imageSize] || SIZES.letter;
        if ((W > H) !== (f.vw > f.vh)) [W, H] = [H, W];
        m = Math.max(0, S.imageMargin) * 72;
      }
    } else { W = f.vw; H = f.vh; m = 0; }
    m = Math.min(m, W / 2 - 18, H / 2 - 18);
    return [W, H, Math.max(0, m)];
  }

  // 3. Lay out the pages.
  const placed = [];
  for (let i = 0; i < infos.length; i++) {
    const f = infos[i];
    if (i % 25 === 0) { progress(`Placing page ${i + 1} of ${infos.length}…`); await tick(); }
    if (f.type === "pdf" && !normalize) {
      const p = copied.get(f.src.id).shift();
      out.addPage(p);
      p.setRotation(degrees(f.r));
      if (!S.keepAnnots) p.node.delete(PDFName.of("Annots"));
      placed.push({ page: p, f });
      continue;
    }
    const [W, H, m] = target(f);
    const page = out.addPage([W, H]);
    if (f.type !== "blank") {
      const s = Math.min((W - 2 * m) / f.vw, (H - 2 * m) / f.vh);
      const dw = f.vw * s, dh = f.vh * s;
      const x0 = (W - dw) / 2, y0 = (H - dh) / 2;
      if (f.type === "pdf") drawRotated(page, embedded.get(f.src.id + ":" + f.it.idx), false, f.w * s, f.h * s, f.r, x0, y0);
      else drawRotated(page, await imageFor(f), true, f.w * s, f.h * s, f.r, x0, y0);
    }
    placed.push({ page, f });
  }

  // 4. Stamps: headers / footers / page numbers, then watermark.
  const fonts = {};
  const fontFor = async (name) => (fonts[name] ||= await out.embedFont(StandardFonts[name] || StandardFonts.Helvetica));
  const today = new Date();
  const dateStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  if (S.hf.on) {
    const font = await fontFor(S.hf.font);
    const size = Math.max(4, S.hf.size);
    const color = rgb(...(INK[S.hf.color] || INK.black));
    const edge = Math.max(0.05, S.hf.edge) * 72;
    const skip = Math.max(0, Math.floor(S.hf.skip));
    const start = Math.floor(S.hf.start);
    const totalNumbered = Math.max(0, numbering.total - skip);
    const slots = [["tl", "top", "left"], ["tc", "top", "center"], ["tr", "top", "right"], ["bl", "bottom", "left"], ["bc", "bottom", "center"], ["br", "bottom", "right"]]
      .filter(([k]) => S.hf[k] && S.hf[k].trim());
    for (let i = 0; i < placed.length; i++) {
      const g = numbering.offset + i;
      if (g < skip) continue;
      const { page, f } = placed[i];
      const [vw, vh] = visualSizeOf(page);
      const ctx = {
        n: g - skip + start,
        total: totalNumbered + start - 1,
        file: f.type === "blank" ? "" : f.src.base,
        page: f.type === "blank" ? "" : f.it.idx + 1,
        date: dateStr,
      };
      for (const [k, v, h] of slots) {
        const text = winAnsiSafe(font, tokenize(S.hf[k], ctx));
        if (!text.trim()) continue;
        const tw = font.widthOfTextAtSize(text, size);
        const X = h === "left" ? edge : h === "right" ? vw - edge - tw : (vw - tw) / 2;
        const Y = v === "top" ? vh - edge - size * 0.75 : edge;
        if (S.hf.box) drawVisualRect(page, X - 3, Y - size * 0.28, tw + 6, size * 1.2, rgb(1, 1, 1));
        drawVisualText(page, text, X, Y, { font, size, color });
      }
    }
  }
  if (S.wm.on && S.wm.text.trim()) {
    const font = await fontFor("HelveticaBold");
    const text = winAnsiSafe(font, S.wm.text.trim());
    const color = rgb(...(INK[S.wm.color] || INK.gray));
    const opacity = Math.min(1, Math.max(0.02, S.wm.opacity / 100));
    const a = (S.wm.angle * Math.PI) / 180;
    for (let i = 0; i < placed.length; i++) {
      const g = numbering.offset + i;
      if (S.wm.pages === "first" && g !== 0) continue;
      if (S.wm.pages === "sel" && !state.sel.has(placed[i].f.it.uid)) continue;
      const { page } = placed[i];
      const [vw, vh] = visualSizeOf(page);
      let size = Math.max(6, S.wm.size);
      const tw0 = font.widthOfTextAtSize(text, size);
      // keep the text on the page
      const c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
      const fit = Math.min(c > 0.01 ? (vw * 0.9) / c : Infinity, s > 0.01 ? (vh * 0.9) / s : Infinity);
      if (tw0 > fit) size *= fit / tw0;
      const tw = font.widthOfTextAtSize(text, size);
      const th = size * 0.7;
      const X = vw / 2 - Math.cos(a) * tw / 2 + Math.sin(a) * th / 2;
      const Y = vh / 2 - Math.sin(a) * tw / 2 - Math.cos(a) * th / 2;
      drawVisualText(page, text, X, Y, { font, size, color, opacity, angle: S.wm.angle });
    }
  }

  // Bookmarks: first page of each source file in this output.
  const outline = [];
  if (S.bookmarks) {
    const seen = new Set();
    placed.forEach(({ f }, i) => {
      if (f.type === "blank" || seen.has(f.src.id)) return;
      seen.add(f.src.id);
      outline.push({ title: f.src.bookmark || f.src.base, page: i });
    });
  }
  return { doc: out, outline: outline.length > 1 ? outline : [] };
}

async function shrinkDoc(bytes, progress) {
  const S = state.settings;
  const { dpi, q } = SHRINK[S.shrink.preset] || SHRINK.medium;
  const pdfjs = await loadPdfJs();
  const doc = await pdfjs.getDocument({ ...PDFJS_OPTS, data: bytes }).promise;
  const out = await PDFDocument.create();
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      progress(`Shrinking page ${i} of ${doc.numPages}…`);
      const r = await renderPageJpeg(doc, i, dpi, q, S.shrink.gray);
      const img = await out.embedJpg(r.bytes);
      const page = out.addPage([r.w, r.h]);
      page.drawImage(img, { x: 0, y: 0, width: r.w, height: r.h });
    }
  } finally {
    doc.destroy();
  }
  return out;
}

async function finishDoc(doc, outline, title) {
  const S = state.settings;
  addOutline(doc, outline);
  doc.setTitle(S.meta.title.trim() || title, { showInWindowTitleBar: true });
  if (S.meta.author.trim()) doc.setAuthor(S.meta.author.trim());
  if (S.meta.subject.trim()) doc.setSubject(S.meta.subject.trim());
  const kw = S.meta.keywords.split(",").map((s) => s.trim()).filter(Boolean);
  if (kw.length) doc.setKeywords(kw);
  doc.setProducer("RetubeCo PDF Tools");
  doc.setCreator("RetubeCo PDF Tools");
  doc.setCreationDate(new Date());
  doc.setModificationDate(new Date());
  const user = $("#secUser").value;
  const owner = $("#secOwner").value;
  if (user || owner) {
    doc.encrypt({
      userPassword: user,
      ownerPassword: owner || user,
      permissions: {
        printing: S.sec.print ? "highResolution" : false,
        copying: S.sec.copy,
        modifying: S.sec.modify,
        documentAssembly: S.sec.modify,
        annotating: S.sec.annotate,
        fillingForms: S.sec.annotate,
        contentAccessibility: true,
      },
    });
  }
  return doc.save({ useObjectStreams: true });
}

let lastResultUrl = null;
async function exportPdf(mode) {
  const items = mode === "extract" ? selectedPages() : [...state.pages];
  if (!items.length) { toast(mode === "extract" ? "Select some pages first" : "Add some files first", true); return; }
  const previewWin = mode === "preview" ? window.open("about:blank", "_blank") : null;
  if (previewWin) previewWin.document.title = "Building PDF…";
  const S = state.settings;
  const run = { docs: new Map(), raster: new Map(), warnings: new Set() };
  const progress = (t) => busy(t);
  busy("Building PDF…");
  await tick();
  const t0 = performance.now();
  try {
    let groups;
    if (mode === "download") groups = outputGroups(items);
    else groups = [{ items, name: safeFileName(S.filename) + (mode === "extract" ? "-extract" : "") }];
    const restart = S.split.restart && groups.length > 1;
    const outputs = [];
    let offset = 0;
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      const prefix = groups.length > 1 ? `File ${gi + 1} of ${groups.length}: ` : "";
      const p = (t) => progress(prefix + t);
      const numbering = restart ? { offset: 0, total: g.items.length } : { offset, total: items.length };
      let { doc, outline } = await buildPdf(g.items, run, numbering, p);
      if (S.shrink.on) {
        p("Saving…");
        const raw = await doc.save();
        doc = await shrinkDoc(raw, p);
      }
      p("Saving…");
      const bytes = await finishDoc(doc, outline, g.name);
      outputs.push({ name: g.name + ".pdf", bytes, pages: g.items.length });
      offset += g.items.length;
      await tick();
    }

    let blob, fileName;
    if (outputs.length === 1) {
      blob = new Blob([outputs[0].bytes], { type: "application/pdf" });
      fileName = outputs[0].name;
    } else {
      progress("Zipping…");
      const zip = new window.JSZip();
      for (const o of outputs) zip.file(o.name, o.bytes);
      blob = await zip.generateAsync({ type: "blob" });
      fileName = safeFileName(S.filename) + ".zip";
    }
    if (lastResultUrl) URL.revokeObjectURL(lastResultUrl);
    const url = URL.createObjectURL(blob);
    lastResultUrl = url;

    if (previewWin && !previewWin.closed) previewWin.location.href = url;
    else download(url, fileName);

    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    const res = $("#result");
    res.hidden = false;
    res.classList.toggle("warn", run.warnings.size > 0);
    const desc = outputs.length === 1
      ? `<b>${esc(fileName)}</b> &middot; ${outputs[0].pages} page${outputs[0].pages > 1 ? "s" : ""} &middot; ${fmtBytes(blob.size)}`
      : `<b>${esc(fileName)}</b> &middot; ${outputs.length} PDFs &middot; ${fmtBytes(blob.size)}`;
    res.innerHTML = `${mode === "preview" ? "Preview ready" : "Done"} in ${secs}s &mdash; ${desc}<br>
      <a href="${url}" download="${esc(fileName)}">Download again</a>${outputs.length === 1 ? ` &middot; <a href="${url}" target="_blank" rel="noopener">Open</a>` : ""}
      ${[...run.warnings].map((w) => `<div>&#x26A0; ${esc(w)}</div>`).join("")}`;
    if (mode !== "preview") toast(`Saved ${fileName}`);
  } catch (e) {
    console.error(e);
    if (previewWin) previewWin.close();
    toast("Could not build the PDF: " + (e.message || e), true, 7000);
  } finally {
    busy(false);
  }
}
function download(url, name) {
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}
$("#downloadBtn").addEventListener("click", () => exportPdf("download"));
$("#previewBtn").addEventListener("click", () => exportPdf("preview"));

window.addEventListener("beforeunload", (e) => {
  if (state.pages.length) { e.preventDefault(); e.returnValue = ""; }
});

syncSettingsUI();
render();
loadPdfJs().catch((e) => { console.error(e); toast("Could not load the PDF viewer — thumbnails unavailable", true); });

// handy for debugging from the console
window.__pdfTools = { state, exportPdf, addFiles };
