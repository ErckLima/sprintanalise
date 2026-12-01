import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { fetchStatusIdAt, fetchSubtasks, type RedmineConfig, type RedmineStatus } from "./redmine.ts";

// How a subtask seen for the first time this week gets its baseline:
// - "current":  baseline = current status (week start: nothing happened yet).
// - "history":  baseline = status at week start, rebuilt from Redmine journals
//               (first sync of a week started before this feature existed).
// - "new":      baseline = null, i.e. "created during the week".
export type BaselineMode = "current" | "history" | "new";

export async function syncSubtasks(
  db: SupabaseClient,
  cfg: RedmineConfig,
  weekId: number,
  parentIds: number[],
  mode: BaselineMode,
  opts: { weekStartedAt?: string; statusMap?: Map<number, RedmineStatus>; budgetMs?: number } = {},
): Promise<boolean> {
  if (parentIds.length === 0) return true;
  const subtasks = await fetchSubtasks(cfg, parentIds);

  const { data: existing, error } = await db
    .from("week_subtasks")
    .select("subtask_id")
    .eq("week_id", weekId);
  if (error) throw error;
  const known = new Set((existing ?? []).map((r: any) => r.subtask_id));

  const now = new Date().toISOString();
  const updates: any[] = [];
  const fresh: { row: any; createdOn?: string }[] = [];
  for (const s of subtasks) {
    const row = {
      week_id: weekId,
      parent_issue_id: s.parent!.id,
      subtask_id: s.id,
      subject: s.subject,
      tracker_name: s.tracker?.name ?? null,
      status_id: s.status.id,
      status_name: s.status.name,
      last_polled_at: now,
    };
    if (known.has(s.id)) updates.push(row);
    else fresh.push({ row, createdOn: s.created_on });
  }

  // Upsert without baseline_* columns so existing baselines are never touched.
  if (updates.length > 0) {
    const { error: upErr } = await db.from("week_subtasks").upsert(updates, { onConflict: "week_id,subtask_id" });
    if (upErr) throw upErr;
  }

  if (mode === "history" && opts.weekStartedAt) {
    const startedMs = Date.parse(opts.weekStartedAt);
    const deadline = Date.now() + (opts.budgetMs ?? 40_000);
    // Small batches, each saved right away, under a time budget: a week with
    // hundreds of subtasks is reconstructed across a few syncs instead of
    // timing out the Edge Function. Returns false while work remains.
    for (let i = 0; i < fresh.length; i += 10) {
      if (Date.now() > deadline) return false;
      const batch = fresh.slice(i, i + 10);
      const resolved = await Promise.all(batch.map(async ({ row, createdOn }) => {
        if (createdOn && Date.parse(createdOn) > startedMs) {
          return { ...row, baseline_status_id: null, baseline_status_name: null };
        }
        const statusId = await fetchStatusIdAt(cfg, row.subtask_id, opts.weekStartedAt!) ?? row.status_id;
        const statusName = statusId === row.status_id
          ? row.status_name
          : opts.statusMap?.get(statusId)?.name ?? String(statusId);
        return { ...row, baseline_status_id: statusId, baseline_status_name: statusName };
      }));
      const { error: insErr } = await db.from("week_subtasks").insert(resolved);
      if (insErr) throw insErr;
    }
    return true;
  }

  const inserts = fresh.map(({ row }) => ({
    ...row,
    baseline_status_id: mode === "new" ? null : row.status_id,
    baseline_status_name: mode === "new" ? null : row.status_name,
  }));
  if (inserts.length > 0) {
    const { error: insErr } = await db.from("week_subtasks").insert(inserts);
    if (insErr) throw insErr;
  }
  return true;
}
