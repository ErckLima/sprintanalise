// Personal notes on issues, visible only to the logged-in user (Supabase Auth
// + RLS on sprintanalise.issue_notes). Self-contained: it builds its own
// modals/tooltip and decorates any rendered `.issue-item[data-issue-id]`, so
// index.html and weeks.html only need to call decorateIssues() after render.
import { supabase } from "./supabaseClient.js";
import { REDMINE_BASE_URL } from "./config.js";
import { escapeHtml, formatDateTime } from "./format.js";

// Login is by username; Supabase Auth needs an e-mail, so a bare username maps
// to this internal domain. The user is created by hand in the dashboard with
// exactly this e-mail.
const LOGIN_EMAIL_DOMAIN = "sprintanalise.local";

const PENCIL_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zm17.71-10.21a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>`;

let session = null;
const notesByIssue = new Map(); // issueId -> notes[] (newest first)
const roots = new Set(); // containers we've decorated, re-decorated on auth change
let authListeners = [];

// ---------- formatting ----------

// Raw text -> safe HTML. Supports [texto](url), bare URLs, **negrito**,
// lines starting with "- " as lists and #123456 as a Redmine link.
const INLINE_TOKEN = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<]+)|(?<![\w/&])#(\d{3,})\b/g;

function renderInline(text) {
  let out = "";
  let last = 0;
  for (const m of text.matchAll(INLINE_TOKEN)) {
    out += plain(text.slice(last, m.index));
    let consumed = m[0];
    if (m[1]) {
      out += link(m[2], m[1]);
    } else if (m[3]) {
      // Trailing punctuation usually belongs to the sentence, not the URL.
      const url = m[3].replace(/[.,;:!?)\]]+$/, "");
      consumed = url;
      out += link(url, url);
    } else {
      out += link(`${REDMINE_BASE_URL}/issues/${m[4]}`, `#${m[4]}`);
    }
    last = m.index + consumed.length;
  }
  return out + plain(text.slice(last));
}

function plain(s) {
  return escapeHtml(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
}

function link(url, label) {
  return `<a href="${escapeHtml(url).replace(/"/g, "&quot;")}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
}

export function renderNoteBody(text) {
  const blocks = [];
  let list = null;
  let para = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const item = line.match(/^\s*[-*•]\s+(.*)$/);
    if (item) {
      para = null;
      if (!list) blocks.push((list = { type: "ul", lines: [] }));
      list.lines.push(item[1]);
    } else if (line.trim() === "") {
      list = null;
      para = null;
    } else {
      list = null;
      if (!para) blocks.push((para = { type: "p", lines: [] }));
      para.lines.push(line);
    }
  }
  return blocks
    .map((b) =>
      b.type === "ul"
        ? `<ul>${b.lines.map((l) => `<li>${renderInline(l)}</li>`).join("")}</ul>`
        : `<p>${b.lines.map(renderInline).join("<br>")}</p>`,
    )
    .join("");
}

// ---------- data ----------

async function loadNotes() {
  notesByIssue.clear();
  if (!session) return;
  const { data, error } = await supabase
    .from("issue_notes")
    .select("id, issue_id, body, created_at, updated_at")
    .order("created_at", { ascending: false });
  if (error) {
    console.error("[notes] load failed", error);
    return;
  }
  for (const n of data ?? []) {
    if (!notesByIssue.has(n.issue_id)) notesByIssue.set(n.issue_id, []);
    notesByIssue.get(n.issue_id).push(n);
  }
}

function sortIssueNotes(issueId) {
  const list = notesByIssue.get(issueId);
  if (!list) return;
  if (list.length === 0) notesByIssue.delete(issueId);
  else list.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

// ---------- decoration ----------

export function decorateIssues(root = document) {
  roots.add(root);
  for (const li of root.querySelectorAll(".issue-item[data-issue-id]")) {
    li.querySelector(".note-btn")?.remove();
    if (!session) continue;
    const issueId = Number(li.dataset.issueId);
    const notes = notesByIssue.get(issueId) ?? [];
    const count = notes.length;
    // Blue only when a note on this demand was written or edited today.
    const touchedToday = notes.some((n) => isToday(n.created_at) || isToday(n.updated_at));
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `note-btn${count ? " has-note" : ""}${touchedToday ? " is-today" : ""}`;
    btn.title = count ? `Observações (${count})` : "Adicionar observação";
    btn.innerHTML = count ? `${PENCIL_SVG}<span class="note-count">${count}</span>` : PENCIL_SVG;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      hideTooltip(true);
      openNotesModal(issueId, li.dataset.subject ?? "");
    });
    li.appendChild(btn);
  }
}

function redecorateAll() {
  for (const root of roots) if (root.isConnected || root === document) decorateIssues(root);
}

// ---------- tooltip (latest notes on hover) ----------

const TOOLTIP_NOTES = 3;

// "Hoje"/"Ontem" tag next to a note's date, by the viewer's local calendar day.
function isToday(iso) {
  if (!iso) return false;
  const d = new Date(iso);
  const t = new Date();
  return d.getFullYear() === t.getFullYear() && d.getMonth() === t.getMonth() && d.getDate() === t.getDate();
}

function dayTag(iso) {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const same = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (same(d, today)) return ` <span class="note-day note-day--today">hoje</span>`;
  if (same(d, yesterday)) return ` <span class="note-day note-day--yesterday">ontem</span>`;
  return "";
}

let tooltipEl = null;
let tooltipIssue = null;
let showTimer = null;
let hideTimer = null;

function ensureTooltip() {
  if (tooltipEl) return tooltipEl;
  tooltipEl = document.createElement("div");
  tooltipEl.className = "note-tooltip";
  tooltipEl.addEventListener("mouseenter", () => clearTimeout(hideTimer));
  tooltipEl.addEventListener("mouseleave", () => hideTooltip());
  document.body.appendChild(tooltipEl);
  return tooltipEl;
}

function showTooltip(li) {
  const issueId = Number(li.dataset.issueId);
  const all = notesByIssue.get(issueId) ?? [];
  if (!all.length) return;
  const shown = all.slice(0, TOOLTIP_NOTES);
  const el = ensureTooltip();
  el.innerHTML = `
    <div class="note-tooltip-title">
      <span>${shown.length > 1 ? `Últimas ${shown.length} observações` : "Última observação"}</span>
      ${all.length > shown.length ? `<span class="note-tooltip-more">+${all.length - shown.length} anterior(es)</span>` : ""}
    </div>
    ${shown
      .map(
        (n) => `
      <section class="note-tooltip-item">
        <div class="note-tooltip-head">${formatDateTime(n.created_at)}${dayTag(n.created_at)}</div>
        <div class="note-body">${renderNoteBody(n.body)}</div>
      </section>`,
      )
      .join("")}
  `;
  el.classList.add("open");
  tooltipIssue = issueId;

  const r = li.getBoundingClientRect();
  const w = Math.min(480, window.innerWidth - 16);
  el.style.width = `${w}px`;
  el.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`;
  const h = el.offsetHeight;
  const below = r.bottom + 6;
  el.style.top = below + h > window.innerHeight - 8 && r.top - h - 6 > 8 ? `${r.top - h - 6}px` : `${below}px`;
}

function hideTooltip(immediate = false) {
  clearTimeout(showTimer);
  clearTimeout(hideTimer);
  const doHide = () => {
    tooltipEl?.classList.remove("open");
    tooltipIssue = null;
  };
  if (immediate) doHide();
  else hideTimer = setTimeout(doHide, 180);
}

function setupHover() {
  document.addEventListener("mouseover", (e) => {
    if (!session || document.querySelector(".modal-overlay.open")) return;
    const li = e.target.closest?.(".issue-item[data-issue-id]");
    if (!li) return;
    const issueId = Number(li.dataset.issueId);
    if (tooltipIssue === issueId) {
      clearTimeout(hideTimer);
      return;
    }
    clearTimeout(showTimer);
    // Moved onto a different demand: only cancel the pending hide of the
    // previous tooltip when this one will replace it.
    if (!notesByIssue.get(issueId)?.length) return;
    clearTimeout(hideTimer);
    showTimer = setTimeout(() => showTooltip(li), 250);
  });
  document.addEventListener("mouseout", (e) => {
    const li = e.target.closest?.(".issue-item[data-issue-id]");
    if (!li || li.contains(e.relatedTarget) || tooltipEl?.contains(e.relatedTarget)) return;
    hideTooltip();
  });
  window.addEventListener("scroll", () => hideTooltip(true), { passive: true });
}

// ---------- notes modal ----------

// Close on a click that both starts and ends on the backdrop -- a text
// selection dragged from inside the box and released outside must not close it.
export function closeOnBackdrop(overlay, close) {
  let downOnBackdrop = false;
  overlay.addEventListener("mousedown", (e) => {
    downOnBackdrop = e.target === overlay;
  });
  overlay.addEventListener("click", (e) => {
    if (downOnBackdrop && e.target === overlay) close();
    downOnBackdrop = false;
  });
}

let notesModal = null;
let currentIssue = null;

function buildNotesModal() {
  notesModal = document.createElement("div");
  notesModal.className = "modal-overlay";
  notesModal.innerHTML = `
    <div class="modal-box notes-modal" role="dialog" aria-modal="true">
      <header class="notes-modal-head">
        <h3 class="notes-modal-title"></h3>
        <button type="button" class="notes-close" title="Fechar">×</button>
      </header>
      <div class="notes-list"></div>
      <div class="notes-compose">
        ${toolbarHtml()}
        <textarea class="notes-input" rows="4" placeholder="Descreva o que fez, o que fará..."></textarea>
        <div class="notes-compose-foot">
          <span class="notes-hint">Ctrl+Enter salva · selecione um texto e cole uma URL para virar link</span>
          <button type="button" class="btn btn-primary notes-add">Adicionar observação</button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(notesModal);

  const input = notesModal.querySelector(".notes-input");
  setupEditor(notesModal.querySelector(".notes-compose"), input);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) addNote();
  });
  notesModal.querySelector(".notes-add").addEventListener("click", addNote);
  notesModal.querySelector(".notes-close").addEventListener("click", closeNotesModal);
  closeOnBackdrop(notesModal, closeNotesModal);
  notesModal.querySelector(".notes-list").addEventListener("click", onListClick);
}

function toolbarHtml() {
  return `
    <div class="notes-toolbar">
      <button type="button" data-fmt="bold" title="Negrito (Ctrl+B)"><strong>B</strong></button>
      <button type="button" data-fmt="link" title="Link (Ctrl+K)">🔗 Link</button>
      <button type="button" data-fmt="list" title="Lista">• Lista</button>
    </div>
  `;
}

function setupEditor(scope, textarea) {
  scope.querySelector(".notes-toolbar").addEventListener("click", (e) => {
    const fmt = e.target.closest("[data-fmt]")?.dataset.fmt;
    if (fmt) applyFormat(textarea, fmt);
  });
  textarea.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    if (e.key === "b" || e.key === "B") {
      e.preventDefault();
      applyFormat(textarea, "bold");
    } else if (e.key === "k" || e.key === "K") {
      e.preventDefault();
      applyFormat(textarea, "link");
    }
  });
  // Selecting text and pasting a URL turns the selection into a link.
  textarea.addEventListener("paste", (e) => {
    const pasted = e.clipboardData?.getData("text")?.trim() ?? "";
    const { selectionStart: s, selectionEnd: t, value } = textarea;
    if (s === t || !/^https?:\/\/\S+$/.test(pasted)) return;
    e.preventDefault();
    replaceRange(textarea, s, t, `[${value.slice(s, t)}](${pasted})`);
  });
}

function replaceRange(textarea, start, end, text, selStart, selEnd) {
  textarea.focus();
  textarea.setRangeText(text, start, end, "end");
  if (selStart != null) textarea.setSelectionRange(start + selStart, start + selEnd);
}

function applyFormat(textarea, fmt) {
  const { selectionStart: s, selectionEnd: t, value } = textarea;
  const sel = value.slice(s, t);
  if (fmt === "bold") {
    const inner = sel || "texto";
    replaceRange(textarea, s, t, `**${inner}**`, 2, 2 + inner.length);
  } else if (fmt === "link") {
    if (/^https?:\/\/\S+$/.test(sel)) {
      replaceRange(textarea, s, t, `[texto](${sel})`, 1, 6);
    } else {
      const label = sel || "texto";
      const text = `[${label}](https://)`;
      replaceRange(textarea, s, t, text, text.length - 1, text.length - 1);
    }
  } else if (fmt === "list") {
    const lineStart = value.lastIndexOf("\n", s - 1) + 1;
    const block = value.slice(lineStart, t) || "";
    const listed = block
      .split("\n")
      .map((l) => (/^\s*[-*•]\s+/.test(l) ? l : `- ${l}`))
      .join("\n");
    replaceRange(textarea, lineStart, t, listed);
  }
}

function openNotesModal(issueId, subject) {
  if (!notesModal) buildNotesModal();
  currentIssue = issueId;
  notesModal.querySelector(".notes-modal-title").textContent = `Observações — #${issueId}${subject ? ` · ${subject}` : ""}`;
  notesModal.querySelector(".notes-input").value = "";
  renderNotesList();
  notesModal.classList.add("open");
  notesModal.querySelector(".notes-input").focus();
}

function closeNotesModal() {
  notesModal?.classList.remove("open");
  currentIssue = null;
}

function renderNotesList() {
  const list = notesModal.querySelector(".notes-list");
  const notes = notesByIssue.get(currentIssue) ?? [];
  list.innerHTML = notes.length
    ? notes.map(noteCardHtml).join("")
    : `<p class="notes-empty">Nenhuma observação ainda.</p>`;
}

function noteCardHtml(n) {
  const edited = n.updated_at && n.updated_at.slice(0, 19) !== n.created_at.slice(0, 19)
    ? ` <span class="note-edited" title="Editada em ${formatDateTime(n.updated_at)}">(editada)</span>`
    : "";
  return `
    <article class="note-card" data-note-id="${n.id}">
      <div class="note-card-head">
        <span class="note-date">${formatDateTime(n.created_at)}${dayTag(n.created_at)}${edited}</span>
        <button type="button" class="note-edit" title="Editar">${PENCIL_SVG}</button>
      </div>
      <div class="note-body">${renderNoteBody(n.body)}</div>
    </article>
  `;
}

function findNote(id) {
  return (notesByIssue.get(currentIssue) ?? []).find((n) => n.id === id);
}

function onListClick(e) {
  const card = e.target.closest(".note-card");
  if (!card) return;
  const note = findNote(Number(card.dataset.noteId));
  if (!note) return;

  if (e.target.closest(".note-edit")) {
    card.innerHTML = `
      <div class="notes-compose notes-compose--inline">
        ${toolbarHtml()}
        <textarea class="notes-input" rows="4"></textarea>
        <div class="notes-compose-foot">
          <button type="button" class="btn btn-danger note-delete">Excluir</button>
          <span class="spacer"></span>
          <button type="button" class="btn btn-secondary note-cancel">Cancelar</button>
          <button type="button" class="btn btn-primary note-save">Salvar</button>
        </div>
      </div>
    `;
    const ta = card.querySelector("textarea");
    ta.value = note.body;
    setupEditor(card, ta);
    ta.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) saveEdit(card, note);
    });
    ta.focus();
  } else if (e.target.closest(".note-cancel")) {
    renderNotesList();
  } else if (e.target.closest(".note-save")) {
    saveEdit(card, note);
  } else if (e.target.closest(".note-delete")) {
    deleteNote(note);
  }
}

async function addNote() {
  const input = notesModal.querySelector(".notes-input");
  const body = input.value.trim();
  if (!body || currentIssue == null) return;
  const btn = notesModal.querySelector(".notes-add");
  btn.disabled = true;
  const { data, error } = await supabase
    .from("issue_notes")
    .insert({ issue_id: currentIssue, body })
    .select("id, issue_id, body, created_at, updated_at")
    .single();
  btn.disabled = false;
  if (error) return alertError("salvar", error);
  if (!notesByIssue.has(currentIssue)) notesByIssue.set(currentIssue, []);
  notesByIssue.get(currentIssue).push(data);
  sortIssueNotes(currentIssue);
  input.value = "";
  renderNotesList();
  redecorateAll();
}

async function saveEdit(card, note) {
  const body = card.querySelector("textarea").value.trim();
  if (!body) return;
  const { data, error } = await supabase
    .from("issue_notes")
    .update({ body, updated_at: new Date().toISOString() })
    .eq("id", note.id)
    .select("id, issue_id, body, created_at, updated_at")
    .single();
  if (error) return alertError("salvar", error);
  Object.assign(note, data);
  renderNotesList();
  redecorateAll();
}

async function deleteNote(note) {
  if (!confirm("Excluir esta observação?")) return;
  const { error } = await supabase.from("issue_notes").delete().eq("id", note.id);
  if (error) return alertError("excluir", error);
  const list = notesByIssue.get(currentIssue) ?? [];
  list.splice(list.indexOf(note), 1);
  sortIssueNotes(currentIssue);
  renderNotesList();
  redecorateAll();
}

function alertError(action, error) {
  console.error(`[notes] ${action} failed`, error);
  alert(`Erro ao ${action} observação: ${error.message}`);
}

// ---------- login ----------

let loginModal = null;

function buildLoginModal() {
  loginModal = document.createElement("div");
  loginModal.className = "modal-overlay";
  loginModal.innerHTML = `
    <form class="modal-box login-box" autocomplete="on">
      <h3>Entrar</h3>
      <p class="modal-hint">Acesso às suas observações pessoais nas demandas.</p>
      <label class="modal-field">
        <span>Usuário</span>
        <input name="username" autocomplete="username" required />
      </label>
      <label class="modal-field">
        <span>Senha</span>
        <input name="password" type="password" autocomplete="current-password" required />
      </label>
      <p class="login-error"></p>
      <div class="modal-actions">
        <button type="button" class="btn btn-secondary login-cancel">Cancelar</button>
        <button type="submit" class="btn btn-primary">Entrar</button>
      </div>
    </form>
  `;
  document.body.appendChild(loginModal);
  const form = loginModal.querySelector("form");
  const errEl = loginModal.querySelector(".login-error");
  loginModal.querySelector(".login-cancel").addEventListener("click", () => loginModal.classList.remove("open"));
  closeOnBackdrop(loginModal, () => loginModal.classList.remove("open"));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errEl.textContent = "";
    const user = form.username.value.trim();
    const email = user.includes("@") ? user : `${user.toLowerCase()}@${LOGIN_EMAIL_DOMAIN}`;
    const submit = form.querySelector("[type=submit]");
    submit.disabled = true;
    const { error } = await supabase.auth.signInWithPassword({ email, password: form.password.value });
    submit.disabled = false;
    if (error) {
      errEl.textContent = "Usuário ou senha inválidos.";
      return;
    }
    form.password.value = "";
    loginModal.classList.remove("open");
  });
}

export function openLogin() {
  if (!loginModal) buildLoginModal();
  loginModal.classList.add("open");
  loginModal.querySelector("[name=username]").focus();
}

export async function logout() {
  await supabase.auth.signOut();
}

export function currentUsername() {
  return session?.user?.email?.replace(`@${LOGIN_EMAIL_DOMAIN}`, "") ?? null;
}

export function onNotesAuthChange(fn) {
  authListeners.push(fn);
}

// ---------- init ----------

export async function initNotes() {
  setupHover();
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    closeNotesModal();
    loginModal?.classList.remove("open");
    hideTooltip(true);
  });

  const { data } = await supabase.auth.getSession();
  session = data.session;
  await loadNotes();

  supabase.auth.onAuthStateChange((event, newSession) => {
    const changedUser = (newSession?.user?.id ?? null) !== (session?.user?.id ?? null);
    session = newSession;
    if (!changedUser) return;
    // Deferred: awaiting supabase calls inside this callback can deadlock.
    setTimeout(async () => {
      await loadNotes();
      hideTooltip(true);
      if (!session) closeNotesModal();
      redecorateAll();
      authListeners.forEach((fn) => fn(currentUsername()));
    }, 0);
  });
  authListeners.forEach((fn) => fn(currentUsername()));
}
