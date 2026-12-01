/* ============================================================
   Airmen Accountability Tracker — configuration
   Fill these in after creating your free Supabase project
   (see DEPLOY.md). Then host this whole folder (the repo root).
   ============================================================ */
window.ATK_CONFIG = {
  SUPABASE_URL: "https://eyxrgvwfqmlxdiokhvaj.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_5CiBBEpu8_JYac3KuCQmQA_zixQiKC7",
  // Session email reports are sent through the "send-report" Edge Function
  // (supabase/functions/send-report), which relays via Brevo.
  // The Brevo API key and sender address live as function secrets in the
  // Supabase dashboard — nothing email-related is stored here.
  };
