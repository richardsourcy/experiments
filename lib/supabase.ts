import { createClient } from "@supabase/supabase-js";

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured on the server.`);
  return value;
}

function createAdminClient() {
  return createClient(requiredEnvironment("SUPABASE_URL"), requiredEnvironment("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

// One client per process so queries reuse a warm TCP/TLS connection. Creating a
// client per call made every query pay a fresh handshake, which cost ~700ms per
// round trip from the deployed region versus ~180ms on a pooled connection.
// Safe only because every caller uses the service role key and no per-request
// state: a user-scoped client under RLS must never be shared this way.
let client: ReturnType<typeof createAdminClient> | null = null;

export function adminSupabase() {
  // Resolved lazily so a missing variable still throws at call time, not import time.
  if (!client) client = createAdminClient();
  return client;
}
