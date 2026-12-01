import { isEligibleForCurrentSprint } from "./weekLabel.ts";

export interface RedmineConfig {
  baseUrl: string;
  apiKey: string;
  trackerId: string;
  sprintCfId: string;
}

export interface RedmineIssue {
  id: number;
  subject: string;
  status: { id: number; name: string };
  priority?: { id: number; name: string };
  project?: { id: number; name: string };
  assigned_to?: { id: number; name: string };
  custom_fields?: { id: number; name: string; value: unknown }[];
}

export interface RedmineStatus {
  id: number;
  name: string;
  is_closed: boolean;
}

export function loadRedmineConfig(): RedmineConfig {
  const baseUrl = Deno.env.get("REDMINE_BASE_URL");
  const apiKey = Deno.env.get("REDMINE_API_KEY");
  const trackerId = Deno.env.get("REDMINE_TRACKER_ID");
  const sprintCfId = Deno.env.get("SPRINT_CF_ID");
  if (!baseUrl || !apiKey || !trackerId || !sprintCfId) {
    throw new Error(
      "Configuração do Redmine incompleta (REDMINE_BASE_URL, REDMINE_API_KEY, REDMINE_TRACKER_ID, SPRINT_CF_ID).",
    );
  }
  // baseUrl must include the /redmine subpath in this instance — without it every call 404s.
  return { baseUrl: baseUrl.replace(/\/+$/, ""), apiKey, trackerId, sprintCfId };
}

async function redmineFetch(cfg: RedmineConfig, path: string, params: Record<string, string>) {
  const url = new URL(cfg.baseUrl + path);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const res = await fetch(url, { headers: { "X-Redmine-API-Key": cfg.apiKey } });
  if (!res.ok) {
    throw new Error(`Redmine ${path} respondeu ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

function sprintFilterParams(cfg: RedmineConfig, assignedToId?: number): Record<string, string> {
  const params: Record<string, string> = {
    status_id: "o",
    tracker_id: cfg.trackerId,
    [`cf_${cfg.sprintCfId}`]: "*",
  };
  if (assignedToId != null) params.assigned_to_id = String(assignedToId);
  return params;
}

export async function fetchSprintIssues(
  cfg: RedmineConfig,
  currentWeekKey: number,
  assignedToId?: number,
): Promise<RedmineIssue[]> {
  const issues: RedmineIssue[] = [];
  const limit = 100;
  let offset = 0;
  let total = Infinity;
  while (offset < total) {
    const data = await redmineFetch(cfg, "/issues.json", {
      ...sprintFilterParams(cfg, assignedToId),
      limit: String(limit),
      offset: String(offset),
    });
    issues.push(...(data.issues ?? []));
    total = data.total_count ?? issues.length;
    offset += limit;
  }
  // The Redmine filter only checks the sprint field is non-empty -- the
  // leader pre-fills future weeks too, so a demand only really counts once
  // its own week is current or already past.
  return issues.filter((issue) => isEligibleForCurrentSprint(sprintCfValue(cfg, issue), currentWeekKey));
}

export async function fetchIssuesForPeople(
  cfg: RedmineConfig,
  currentWeekKey: number,
  redmineUserIds: number[],
): Promise<Map<number, RedmineIssue[]>> {
  const entries = await Promise.all(
    redmineUserIds.map(async (id) => [id, await fetchSprintIssues(cfg, currentWeekKey, id)] as const),
  );
  return new Map(entries);
}

export async function fetchIssueById(cfg: RedmineConfig, issueId: number): Promise<RedmineIssue | null> {
  try {
    const data = await redmineFetch(cfg, `/issues/${issueId}.json`, {});
    return data.issue ?? null;
  } catch {
    return null;
  }
}

export async function fetchIssuesByIds(
  cfg: RedmineConfig,
  issueIds: number[],
): Promise<Map<number, RedmineIssue | null>> {
  const entries = await Promise.all(
    issueIds.map(async (id) => [id, await fetchIssueById(cfg, id)] as const),
  );
  return new Map(entries);
}

export interface RedmineSubtask {
  id: number;
  subject: string;
  status: { id: number; name: string };
  tracker?: { id: number; name: string };
  parent?: { id: number };
  created_on?: string;
}

interface RedmineJournal {
  created_on: string;
  details?: { property: string; name: string; old_value?: string | null; new_value?: string | null }[];
}

// Status id the issue had at `at`, rebuilt from its journals: the old_value of
// the first status change after `at`, or the current status if none happened.
// Returns undefined if the issue couldn't be read.
export async function fetchStatusIdAt(cfg: RedmineConfig, issueId: number, at: string): Promise<number | undefined> {
  try {
    const data = await redmineFetch(cfg, `/issues/${issueId}.json`, { include: "journals" });
    const issue = data.issue;
    if (!issue) return undefined;
    const atMs = Date.parse(at);
    const journals: RedmineJournal[] = (issue.journals ?? [])
      .filter((j: RedmineJournal) => Date.parse(j.created_on) > atMs)
      .sort((a: RedmineJournal, b: RedmineJournal) => Date.parse(a.created_on) - Date.parse(b.created_on));
    for (const j of journals) {
      const change = j.details?.find((d) => d.property === "attr" && d.name === "status_id");
      if (change?.old_value != null) return Number(change.old_value);
    }
    return issue.status?.id;
  } catch {
    return undefined;
  }
}

// Direct children of the given demands, any status, any tracker. Redmine's
// parent_id filter accepts a comma list, so this is one paginated query per
// chunk instead of one request per demand.
export async function fetchSubtasks(cfg: RedmineConfig, parentIds: number[]): Promise<RedmineSubtask[]> {
  const result: RedmineSubtask[] = [];
  const chunkSize = 50;
  for (let i = 0; i < parentIds.length; i += chunkSize) {
    const chunk = parentIds.slice(i, i + chunkSize);
    const chunkSet = new Set(chunk);
    const limit = 100;
    let offset = 0;
    let total = Infinity;
    while (offset < total) {
      const data = await redmineFetch(cfg, "/issues.json", {
        parent_id: chunk.join(","),
        status_id: "*",
        limit: String(limit),
        offset: String(offset),
      });
      total = data.total_count ?? 0;
      // Safety net: if this Redmine ignored the parent_id list it would page
      // through the whole database. 50 demands never have this many children.
      if (total > 2000) {
        throw new Error(`Filtro parent_id parece ignorado pelo Redmine (total_count=${total}).`);
      }
      result.push(...(data.issues ?? []).filter((s: RedmineSubtask) => s.parent?.id != null && chunkSet.has(s.parent.id)));
      offset += limit;
    }
  }
  return result;
}

export async function fetchIssueStatuses(cfg: RedmineConfig): Promise<RedmineStatus[]> {
  const data = await redmineFetch(cfg, "/issue_statuses.json", {});
  return data.issue_statuses ?? [];
}

export function sprintCfValue(cfg: RedmineConfig, issue: RedmineIssue): string | null {
  const cf = issue.custom_fields?.find((f) => f.id === Number(cfg.sprintCfId));
  if (cf == null || cf.value == null) return null;
  return String(cf.value);
}
