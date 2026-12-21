import { AppState } from "react-native";
import { createClient } from "@supabase/supabase-js";
import { SUPABASE_CONFIG } from "../constants/config";
import { reportSupabaseResponse } from "./reportHandled";

/** fetch for the Supabase client: failed uploads/queries the screens handle quietly → Sentry. A success costs one check. */
const reportingFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  if (response.status >= 400) reportSupabaseResponse(input, init, response);
  return response;
};

/**
 * False when the build was made without EXPO_PUBLIC_SUPABASE_URL /
 * EXPO_PUBLIC_SUPABASE_ANON_KEY. createClient() throws on an empty URL or
 * key, and this module is imported by Home, so such a build used to crash on
 * launch. It now starts and runs on polling alone: Realtime is skipped
 * (lib/riderRealtimeAuth.ts) and photo uploads report a clear error
 * (lib/storage.ts).
 */
export const isSupabaseConfigured = !!SUPABASE_CONFIG.URL && !!SUPABASE_CONFIG.ANON_KEY;

/**
 * The single Supabase client for this app.
 *
 * Used for (a) Realtime subscriptions on the rider's own rows, authorised by
 * the backend-minted bridge session that lib/riderRealtimeAuth.ts restores
 * onto this client, and (b) profile-photo uploads via uploadToSignedUrl
 * (lib/storage.ts), which are authorised by a backend-issued token, not RLS —
 * so it no longer matters that this client carries an `authenticated` role
 * after setSession(). home.tsx and pending-verification.tsx used to create
 * their own clients to dodge that RLS issue; three GoTrue instances each
 * rotating the same single-use refresh token invalidated each other.
 *
 * Session persistence is handled by riderRealtimeAuth (SecureStore), so
 * GoTrue's own storage is disabled.
 *
 * When unconfigured the client points at a placeholder host and is never
 * used for a request; check `isSupabaseConfigured` first.
 */
export const supabase = createClient(
  isSupabaseConfigured ? SUPABASE_CONFIG.URL : "https://supabase-not-configured.invalid",
  isSupabaseConfigured ? SUPABASE_CONFIG.ANON_KEY : "supabase-not-configured",
  {
    auth: {
      persistSession: false,
      autoRefreshToken: isSupabaseConfigured,
      detectSessionInUrl: false,
    },
    global: { fetch: reportingFetch },
  }
);

/**
 * Suffix for a realtime topic, new for every subscription. supabase.channel()
 * hands back the existing channel for a topic still in its list (a channel
 * stays there until its unsubscribe completes), and adding .on() to an
 * already joined channel throws (realtime-js 2.110). Home and
 * pending-verification both watched `rider-status:<id>`, and one screen's
 * removeChannel also tore down the other's subscription. The postgres_changes
 * filter, not the topic, selects the rows, so this changes nothing server-side.
 */
export function uniqueTopicSuffix(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

// supabase-js only refreshes tokens while it believes the app is in the
// foreground; wire that to React Native's AppState as the docs recommend.
if (isSupabaseConfigured) {
  AppState.addEventListener("change", (state) => {
    if (state === "active") supabase.auth.startAutoRefresh();
    else supabase.auth.stopAutoRefresh();
  });
}
