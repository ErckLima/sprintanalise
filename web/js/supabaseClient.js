import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { SUPABASE_ANON_KEY, SUPABASE_URL } from "./config.js";

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  db: { schema: "sprintanalise" },
  // Persisted so the personal-notes login survives reloads and is shared
  // between index.html and weeks.html.
  auth: { persistSession: true, autoRefreshToken: true, storageKey: "sprintanalise_auth" },
});
