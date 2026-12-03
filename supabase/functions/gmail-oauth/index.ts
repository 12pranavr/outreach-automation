// Connect a sending Gmail account.
//   Start:    GET /functions/v1/gmail-oauth?account=<gmail address>
//   Callback: Google redirects back here with ?code=&state=
import { db } from "../_shared/db.ts";
import { exchangeCode, gmail, GMAIL_SCOPE, redirectUri } from "../_shared/gmail.ts";

const enc = new TextEncoder();

async function sign(value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(Deno.env.get("OAUTH_STATE_SECRET")!), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(value)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Compares two signatures in constant time, so the check reveals nothing about how close a forged one came.
function sameSignature(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Supabase serves function responses on its own domain as text/plain, so keep these as readable text.
function page(title: string, message: string, status = 200): Response {
  return new Response(`${title}\n\n${message}\n`, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const account = url.searchParams.get("account");
  const code = url.searchParams.get("code");

  if (!Deno.env.get("GOOGLE_CLIENT_ID") || !Deno.env.get("GOOGLE_CLIENT_SECRET")) {
    return page("Not ready yet", "The Google login app is not set up yet (Client ID and secret missing). Try this link again once they are added.", 503);
  }

  if (account) {
    const { data: acc } = await db.from("accounts").select("id").eq("email", account).maybeSingle();
    if (!acc) return page("Unknown account", `${account} is not set up as a sending account yet.`, 404);
    const payload = `${account.toLowerCase()}|${Date.now()}`;
    const state = `${btoa(payload)}.${await sign(payload)}`;
    const google = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    google.search = new URLSearchParams({
      client_id: Deno.env.get("GOOGLE_CLIENT_ID")!,
      redirect_uri: redirectUri(),
      response_type: "code",
      scope: GMAIL_SCOPE,
      access_type: "offline",
      prompt: "consent",
      login_hint: account,
      state,
    }).toString();
    return Response.redirect(google.toString(), 302);
  }

  if (code) {
    const [b64, sig] = (url.searchParams.get("state") ?? "").split(".");
    let payload = "";
    try { payload = atob(b64); } catch { /* falls through to the check below */ }
    if (!payload || !sig || !sameSignature(sig, await sign(payload))) return page("Link expired", "Start again from the Connect link.", 400);
    const [expected, issued] = payload.split("|");
    if (Date.now() - Number(issued) > 15 * 60_000) return page("Link expired", "Start again from the Connect link.", 400);

    const tokens = await exchangeCode(code);
    if (!tokens.refresh_token) {
      return page("No offline access", "Google did not return a refresh token. Remove the app under Google Account → Security → Third-party access, then connect again.", 400);
    }
    const profile = await gmail(tokens.access_token, "/profile");
    if (profile.emailAddress.toLowerCase() !== expected) {
      return page("Wrong Google account", `You signed in as ${profile.emailAddress}, but this link is for ${expected}.`, 400);
    }
    const { error } = await db.rpc("store_account_token", {
      p_email: expected, p_refresh_token: tokens.refresh_token, p_history_id: String(profile.historyId),
    });
    if (error) {
      console.error("store_account_token", error);
      return page("Could not save", "The connection could not be saved. Try the Connect link again, or tell Claude.", 500);
    }
    return page("Connected", `${expected} is connected. You can close this tab.`);
  }

  return page("Connect Gmail", "Open this link with ?account=your-address@gmail.com");
});
