import type { Metadata } from "next";
import { requireViewer } from "@/lib/auth";
import { ActionForm } from "@/components/action-form";
import { AppChrome } from "@/components/app-chrome";
import { SubmitButton } from "@/components/submit-button";
import { CaptchaField } from "@/components/captcha-field";
import { MfaManager } from "@/components/mfa-manager";
import { createClient } from "@/lib/supabase/server";
import { changeEmail, changePassword } from "./actions";
import { disconnectCanva } from "./canva-actions";
import { canvaApp, canvaStatus } from "@/lib/canva";
import { createAdminClient } from "@/lib/supabase/admin";
import { fmtDateTime } from "@/lib/format";

export const metadata: Metadata = { title: "アカウント設定" };

/** アカウント設定（MEO と同じ形：ログイン情報のカードに、メールアドレスとパスワードの変更を並べる） */
/** Canva の接続から戻ったときの知らせ */
const CANVA_MSG: Record<string, { kind: "ok" | "error"; text: string }> = {
  ok: { kind: "ok", text: "Canva と接続しました。" },
  denied: { kind: "error", text: "Canva の画面で許可されなかったため、接続していません。" },
  state: { kind: "error", text: "接続の確認が時間切れになったか、別の画面から始まりました。もう一度「Canva と接続」を押してください。" },
  env: { kind: "error", text: "Canva のアプリの設定（CANVA_CLIENT_ID / CANVA_CLIENT_SECRET）が入っていません。" },
  failed: { kind: "error", text: "Canva との接続に失敗しました。もう一度お試しください。続く場合は操作ログに理由が残っています。" },
};

export default async function AccountPage({ searchParams }: { searchParams: Promise<{ canva?: string }> }) {
  const v = await requireViewer();
  const canvaMsg = CANVA_MSG[(await searchParams).canva ?? ""];
  const canva = v.kind === "staff" ? await canvaStatus(createAdminClient(), v.id).catch(() => null) : null;
  const first = v.kind === "client" && v.mustChangePassword;
  // 多要素認証の要素（スタッフだけ設定できる。クライアントの方には出さない：端末をなくしたときの解除をこちらで引き受けることになるため）
  const factor = v.kind === "staff"
    ? ((await (await createClient()).auth.getUser()).data.user?.factors ?? []).find((f) => f.factor_type === "totp" && f.status === "verified") ?? null
    : null;
  return (
    <AppChrome v={v}>
      <main id="main" className="app-main" tabIndex={-1}>
        <h1 className="page-title">アカウント設定</h1>
        <p className="sub">ログインに使うメールアドレスとパスワードを変更します。</p>
        {first && <div className="msg" role="status">初回ログインのため、パスワードを変更してください。変更するとレポートを見られるようになります。</div>}

        <section className="card flush account-card" aria-labelledby="h-login">
          <div className="account-head">
            <h2 id="h-login">ログイン情報</h2>
            <span className="muted">{v.email}</span>
          </div>
          <div className="account-grid">
            <ActionForm action={changeEmail} className="account-col" resetOnSuccess label="メールアドレスの変更">
              <p className="account-label">現在のメールアドレス</p>
              <p className="account-current">{v.email}</p>
              {v.kind === "staff" ? (
                <>
                  <label htmlFor="new-email">新しいメールアドレス</label>
                  <input id="new-email" name="email" type="email" autoComplete="email" placeholder="new@rhythmos-works.jp" required aria-describedby="new-email-hint" />
                  <p className="hint" id="new-email-hint">今のアドレスと新しいアドレスの両方に確認メールが届きます。<strong>2通ともリンクを開くと</strong>変更が確定します（片方だけでは変わりません）。アカウントは MEO と共通のため、MEO のログインにも反映されます。</p>
                  <div className="form-actions"><SubmitButton pendingText="送信しています…">メールアドレスを変更</SubmitButton></div>
                </>
              ) : (
                <p className="hint">メールアドレスを変更したい場合は、担当者にご連絡ください。</p>
              )}
            </ActionForm>

            <ActionForm action={changePassword} className="account-col" resetOnSuccess label="パスワードの変更">
              <label htmlFor="pw-current" style={{ marginTop: 0 }}>現在のパスワード</label>
              <input id="pw-current" name="current_password" type="password" autoComplete="current-password" required />
              <label htmlFor="pw">新しいパスワード</label>
              <input id="pw" name="password" type="password" autoComplete="new-password" required minLength={12} maxLength={72} placeholder="12文字以上" aria-describedby="pw-hint" />
              <label htmlFor="pw2">新しいパスワード（確認）</label>
              <input id="pw2" name="password_confirm" type="password" autoComplete="new-password" required minLength={12} maxLength={72} />
              <p className="hint" id="pw-hint">12文字以上。ほかのサービスと同じパスワードは使わないでください。{v.kind === "staff" && "MEO のパスワードも変わります。"}</p>
              <CaptchaField />
              <div className="form-actions"><SubmitButton pendingText="変更しています…">パスワードを変更</SubmitButton></div>
            </ActionForm>
          </div>
        </section>

        {v.kind === "staff" && (
          <section className="card account-card" aria-labelledby="h-mfa" style={{ marginTop: "var(--s4)" }}>
            <h2 id="h-mfa" style={{ fontSize: "var(--fs-lg)", margin: "0 0 var(--s2)" }}>多要素認証（2段階のログイン）</h2>
            <p className="hint" style={{ marginTop: 0 }}>パスワードのあとに、スマートフォンの認証アプリに出る6桁の数字を入れてログインします。アカウントは MEO と共通なので、ここでの設定は MEO にも効きます。</p>
            <MfaManager factor={factor ? { id: factor.id, createdAt: factor.created_at } : null} />
          </section>
        )}

        {v.kind === "staff" && (
          <section className="card account-card" id="canva" aria-labelledby="h-canva" style={{ marginTop: "var(--s4)" }}>
            <h2 id="h-canva" style={{ fontSize: "var(--fs-lg)", margin: "0 0 var(--s2)" }}>Canva との接続</h2>
            <p className="hint" style={{ marginTop: 0 }}>投稿の画像を Canva のテンプレートから作るために使います。接続はあなたのログインだけに結びつき、ほかのスタッフには使われません。Canva で作ったデザインの編集画面も、接続した本人しか開けません。</p>
            {canvaMsg && <div className={canvaMsg.kind === "ok" ? "msg ok" : "msg error"} role={canvaMsg.kind === "ok" ? "status" : "alert"}>{canvaMsg.text}</div>}
            {canva ? (
              <ActionForm action={disconnectCanva} label="Canva との接続を外す">
                <p>接続済み（{fmtDateTime(canva.connectedAt)}）</p>
                <div className="form-actions"><SubmitButton pendingText="外しています…">接続を外す</SubmitButton></div>
              </ActionForm>
            ) : canvaApp() ? (
              <p><a className="btn primary" href="/api/canva/connect">Canva と接続</a></p>
            ) : (
              <p className="hint">Canva のアプリの設定が入っていないため、まだ接続できません。</p>
            )}
          </section>
        )}
      </main>
    </AppChrome>
  );
}
