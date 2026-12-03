import { createClient } from "npm:@supabase/supabase-js@2.45.4";

// Edge functions get SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY injected by Supabase.
export const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);
