import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { seal, unseal } from "@/lib/seal";
import { openSecret, sealSecret } from "@/lib/secret-box";
import type { createAdminClient } from "@/lib/supabase/admin";

/**
 * Canva の Connect API（2026-12-03）。
 * - 接続はスタッフごと（sns_canva_tokens）。デザインの編集URLは接続した本人しか開けないため
 * - アクセストークンは約4時間。リフレッシュトークンは1回しか使えず、使うと新しいものに替わる
 * - トークンは secret-box で暗号化して保存する
 */
type Db = ReturnType<typeof createAdminClient>;

const API = "https://api.canva.com/rest/v1";
const AUTHORIZE = "https://www.canva.com/api/oauth/authorize";
/** 開発者ポータルで選んだものと同じにする（多く頼むと、審査で理由を求められる） */
export const CANVA_SCOPES = [
  "design:content:read", "design:content:write", "design:meta:read",
  "brandtemplate:meta:read", "brandtemplate:content:read",
  "asset:read", "asset:write",
];
const STATE_COOKIE = "sns_canva_oauth";
const COOKIE_PATH = "/api/canva";
const secure = process.env.NODE_ENV === "production";

export function canvaApp() {
  const clientId = process.env.CANVA_CLIENT_ID?.trim();
  const clientSecret = process.env.CANVA_CLIENT_SECRET?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}
type App = NonNullable<ReturnType<typeof canvaApp>>;

// ---------- 接続の開始と照合 ----------

type State = { state: string; userId: string; verifier: string };

/** 認可画面のURLを作り、照合用の state と PKCE の verifier を暗号化した Cookie に預ける（10分） */
export async function canvaAuthorizeUrl(app: App, userId: string, redirectUri: string): Promise<string> {
  const state = randomBytes(16).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  (await cookies()).set(STATE_COOKIE, seal({ state, userId, verifier } satisfies State, 600), {
    httpOnly: true, secure, sameSite: "lax", path: COOKIE_PATH, maxAge: 600,
  });
  const q = new URLSearchParams({
    response_type: "code", client_id: app.clientId, redirect_uri: redirectUri, scope: CANVA_SCOPES.join(" "),
    state, code_challenge: challenge, code_challenge_method: "S256",
  });
  return `${AUTHORIZE}?${q}`;
}

/** コールバックで state を照合する。一致しなければ null。Cookie は使い捨て */
export async function canvaFinish(state: string | null, userId: string): Promise<State | null> {
  const jar = await cookies();
  const saved = unseal<State>(jar.get(STATE_COOKIE)?.value);
  jar.delete({ name: STATE_COOKIE, path: COOKIE_PATH });
  if (!saved || !state || saved.state !== state || saved.userId !== userId) return null;
  return saved;
}

// ---------- トークン ----------

type TokenResponse = { access_token: string; refresh_token: string; expires_in: number; scope?: string };

async function tokenRequest(app: App, body: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(`${API}/oauth/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(body),
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token || !data.refresh_token) {
    // エラーの本文にトークンは含まれないが、念のため種類と説明だけを残す
    // Canva のエラーは { code, message } の形（OAuth 標準の error / error_description ではない）。本文にトークンは含まれない
    throw new Error(`Canva のトークン取得に失敗しました（${res.status} ${data.code ?? data.error ?? ""} ${data.message ?? data.error_description ?? ""}）`.trim());
  }
  return data as TokenResponse;
}

/** 認可コードをトークンに替え、接続した Canva の利用者を確かめて保存する */
export async function canvaConnect(admin: Db, app: App, userId: string, code: string, verifier: string, redirectUri: string) {
  const t = await tokenRequest(app, { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri });
  const me = await canvaGet<{ team_user?: { user_id?: string; team_id?: string } }>(t.access_token, "/users/me");
  const canvaUserId = me.team_user?.user_id;
  if (!canvaUserId) throw new Error("Canva の利用者を確かめられませんでした");
  const { error } = await admin.from("sns_canva_tokens").upsert({
    user_id: userId,
    canva_user_id: canvaUserId,
    canva_team_id: me.team_user?.team_id ?? null,
    access_token: sealSecret(t.access_token),
    refresh_token: sealSecret(t.refresh_token),
    token_expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString(),
    scope: t.scope ?? null,
    connected_at: new Date().toISOString(),
  });
  if (error) throw new Error(`接続を保存できませんでした（${error.message}）`);
  return { canvaUserId };
}

type Row = { access_token: string; refresh_token: string; token_expires_at: string };

/**
 * 使えるアクセストークンを返す。期限まで5分を切っていたら更新する。接続していなければ null。
 * リフレッシュトークンは1回きりなので、保存は「読んだときの refresh_token のまま」を条件にする。
 * 別の処理が先に更新していたら、そちらの結果を読み直して使う。
 */
export async function canvaAccessToken(admin: Db, userId: string): Promise<string | null> {
  const app = canvaApp();
  if (!app) return null;
  const { data } = await admin.from("sns_canva_tokens").select("access_token,refresh_token,token_expires_at").eq("user_id", userId).maybeSingle<Row>();
  if (!data) return null;
  if (new Date(data.token_expires_at).getTime() - Date.now() > 5 * 60_000) return openSecret(data.access_token);
  const refresh = openSecret(data.refresh_token);
  if (!refresh) return null;
  let t: TokenResponse;
  try {
    t = await tokenRequest(app, { grant_type: "refresh_token", refresh_token: refresh });
  } catch (e) {
    // 先に別の処理が更新していれば、新しいトークンが入っている
    const again = await admin.from("sns_canva_tokens").select("access_token,refresh_token,token_expires_at").eq("user_id", userId).maybeSingle<Row>();
    if (again.data && again.data.refresh_token !== data.refresh_token) return openSecret(again.data.access_token);
    throw e;
  }
  const { data: saved } = await admin.from("sns_canva_tokens")
    .update({
      access_token: sealSecret(t.access_token),
      refresh_token: sealSecret(t.refresh_token),
      token_expires_at: new Date(Date.now() + t.expires_in * 1000).toISOString(),
      scope: t.scope ?? null,
    })
    .eq("user_id", userId).eq("refresh_token", data.refresh_token)
    .select("user_id");
  if (!saved?.length) console.error("Canva のトークン更新が別の処理と重なりました（今回のトークンはそのまま使います）");
  return t.access_token;
}

/** 接続を外す。Canva 側の許可も取り消す（失敗しても、こちらの保存は消す） */
export async function canvaDisconnect(admin: Db, userId: string) {
  const app = canvaApp();
  const { data } = await admin.from("sns_canva_tokens").select("refresh_token").eq("user_id", userId).maybeSingle<{ refresh_token: string }>();
  const refresh = openSecret(data?.refresh_token);
  if (app && refresh) {
    await fetch(`${API}/oauth/revoke`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ token: refresh }),
      cache: "no-store",
    }).catch(() => undefined);
  }
  await admin.from("sns_canva_tokens").delete().eq("user_id", userId);
}

/** 画面に出す接続の状態（トークンは返さない） */
export async function canvaStatus(admin: Db, userId: string): Promise<{ connectedAt: string; canvaUserId: string } | null> {
  const { data } = await admin.from("sns_canva_tokens").select("connected_at,canva_user_id").eq("user_id", userId).maybeSingle<{ connected_at: string; canva_user_id: string }>();
  return data ? { connectedAt: data.connected_at, canvaUserId: data.canva_user_id } : null;
}

// ---------- API ----------

export async function canvaGet<T>(token: string, path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Canva API ${path}：${res.status} ${data.code ?? ""} ${data.message ?? ""}`.trim());
  return data as T;
}
