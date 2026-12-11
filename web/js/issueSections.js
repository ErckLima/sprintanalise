import { REDMINE_BASE_URL } from "./config.js";
import { escapeHtml, eventBadgeClass, eventLabel, priorityBadgeClass } from "./format.js";

// Highest priority first; anything unrecognized sinks to the bottom instead
// of erroring.
const PRIORITY_RANK = { Imediata: 0, Urgente: 1, Alta: 2, Normal: 3, Baixa: 4 };
function priorityRank(name) {
  return PRIORITY_RANK[name] ?? 99;
}
function byPriority(a, b) {
  return priorityRank(a.row.priority_name) - priorityRank(b.row.priority_name);
}
// When SprintAnalise last detected a change on the demand (not Redmine's own
// updated_on). Demands without any event sink to the bottom.
function lastEventAt(item) {
  let latest = 0;
  for (const ev of item.eventsByType?.values() ?? []) {
    latest = Math.max(latest, Date.parse(ev.detected_at) || 0);
  }
  return latest;
}
// Most recent first; changes caught by the same sync share a timestamp, so
// priority breaks the tie.
function byLastUpdate(a, b) {
  return lastEventAt(b) - lastEventAt(a) || byPriority(a, b);
}

// Shared between the dashboard (current week only) and the weeks overview
// (any week) so both render issue lists the same way.
//
// eventsByIssue is Map<issueId, Map<eventType, latestEventOfThatType>> --
// an issue can legitimately rack up more than one distinct event type in the
// same week (e.g. added mid-week, then its status changed), and each one
// needs its own badge rather than the newest event hiding the others.
// Map<parentIssueId, subtaskRow[]> with only the subtasks whose status moved
// this week (or that were created during it -- baseline_status_id null).
export function buildSubtaskChangesByParent(subtaskRows) {
  const byParent = new Map();
  for (const s of subtaskRows ?? []) {
    if (s.baseline_status_id != null && s.baseline_status_id === s.status_id) continue;
    if (!byParent.has(s.parent_issue_id)) byParent.set(s.parent_issue_id, []);
    byParent.get(s.parent_issue_id).push(s);
  }
  return byParent;
}

export function groupIssuesForPerson(personId, currentStateByPerson, baselineByIssue, eventsByIssue, subtaskChangesByParent) {
  const rows = currentStateByPerson.get(personId) ?? [];
  const changed = [];
  const unchanged = [];

  for (const row of rows) {
    const baseline = baselineByIssue.get(row.issue_id);
    const eventsByType = eventsByIssue.get(row.issue_id);
    const isNew = !baseline;
    const hasEvents = eventsByType && eventsByType.size > 0;
    const item = { row, baseline, eventsByType, isNew };
    if (hasEvents || isNew) {
      changed.push(item);
    } else {
      // Only flagged in "Sem alteração": the demand itself didn't move, but
      // something inside it did.
      item.subtaskChanges = subtaskChangesByParent?.get(row.issue_id) ?? [];
      unchanged.push(item);
    }
  }

  changed.sort(byLastUpdate);
  unchanged.sort(byPriority);

  return { changed, unchanged };
}

export function renderIssueSectionsHtml(changed, unchanged) {
  return `
    <section class="issue-section">
      <h3>Alteradas, novas ou removidas (${changed.length})</h3>
      <ul class="issue-list">${changed.map(renderIssueItem).join("") || emptyIssueRow()}</ul>
    </section>
    <section class="issue-section">
      <h3>Sem alteração (${unchanged.length})</h3>
      <ul class="issue-list">${unchanged.map(renderIssueItem).join("") || emptyIssueRow()}</ul>
    </section>
  `;
}

function emptyIssueRow() {
  return `<li class="issue-empty">Nada por aqui.</li>`;
}

// Fixed order so badges read consistently regardless of which order the
// events happened to fire in (e.g. always "Adicionada" before "Mudou status").
const EVENT_TYPE_ORDER = ["added", "status_changed", "reverted_to_original", "completed", "removed_from_sprint"];

function subtaskChangeLine(s) {
  const name = s.tracker_name || s.subject || `#${s.subtask_id}`;
  const from = s.baseline_status_name ?? "criada na semana";
  return `${name} (#${s.subtask_id}): ${from} → ${s.status_name ?? "?"}`;
}

// One status trail instead of one "from → to" per event type, which repeated
// statuses (e.g. "A → B" plus "B → A"). Returns the statuses *before* the
// current one, oldest first; the current status is rendered as its own pill
// right after. Only the latest event per type is kept upstream, so a gap
// between the baseline status and the first known transition becomes "…".
function buildStatusPath(eventsByType, baseline, currentStatus) {
  const moves = Array.from(eventsByType?.values() ?? [])
    .filter((ev) => ev.from_status && ev.to_status)
    .sort((a, b) => String(a.detected_at).localeCompare(String(b.detected_at)));
  if (moves.length === 0) return [];

  const path = baseline?.status_name ? [baseline.status_name] : [];
  for (const ev of moves) {
    if (path[path.length - 1] !== ev.from_status) {
      if (path.length) path.push("…");
      path.push(ev.from_status);
    }
    path.push(ev.to_status);
  }
  if (path[path.length - 1] === currentStatus) path.pop();
  else path.push("…");
  return path;
}

export function renderIssueItem({ row, baseline, eventsByType, isNew, subtaskChanges }) {
  const url = `${REDMINE_BASE_URL}/issues/${row.issue_id}`;
  const types = new Set(eventsByType ? eventsByType.keys() : []);
  if (isNew) types.add("added"); // safety net if an "added" event is somehow missing

  const badges = [];
  for (const type of EVENT_TYPE_ORDER) {
    if (!types.has(type)) continue;
    badges.push(`<span class="badge ${eventBadgeClass(type)}">${escapeHtml(eventLabel(type))}</span>`);
  }
  const statusPath = buildStatusPath(eventsByType, baseline, row.status_name);
  const trail = statusPath.map(escapeHtml).join(" → ");
  const trailTitle = `${trail} → ${escapeHtml(row.status_name ?? "")}`.replace(/"/g, "&quot;");

  const carryoverTag = baseline?.is_carryover
    ? '<span class="tag-carryover" title="Também estava na sprint imediatamente anterior">transbordo</span>'
    : "";

  const sprintTag = row.sprint_cf_value
    ? `<span class="tag-sprint" title="Sprint desta demanda">${escapeHtml(row.sprint_cf_value)}</span>`
    : "";

  const priorityTag = row.priority_name
    ? `<span class="badge ${priorityBadgeClass(row.priority_name)}" title="Prioridade">${escapeHtml(row.priority_name)}</span>`
    : "";

  const statusHtml = subtaskChanges?.length
    ? `<span class="status-name status-name--subtask-activity" title="${escapeHtml(
      `Subtarefas movimentadas nesta semana:\n${subtaskChanges.map(subtaskChangeLine).join("\n")}`,
    ).replace(/"/g, "&quot;")}">${escapeHtml(row.status_name ?? "")}</span>`
    : `<span class="status-name">${escapeHtml(row.status_name ?? "")}</span>`;

  return `
    <li class="issue-item" data-issue-id="${row.issue_id}" data-subject="${escapeHtml(row.subject ?? "").replace(/"/g, "&quot;")}">
      ${priorityTag}
      ${sprintTag}
      <a href="${url}" target="_blank" rel="noopener" title="#${row.issue_id} ${escapeHtml(row.subject ?? "").replace(/"/g, "&quot;")}">#${row.issue_id} ${escapeHtml(row.subject ?? "")}</a>
      ${statusPath.length ? `<span class="transition" title="${trailTitle}">${trail} →</span>` : ""}
      ${statusHtml}
      ${badges.join("")}
      ${carryoverTag}
    </li>
  `;
}
