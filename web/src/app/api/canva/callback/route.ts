import { redirect } from "next/navigation";
import { getViewer } from "@/lib/auth";
import { canvaApp, canvaConnect, canvaFinish } from "@/lib/canva";
import { clientIp, siteUrl } from "@/lib/http";
import { createAdminClient } from "@/lib/supabase/admin";
import { audit } from "@/lib/sns/store";

/** Canva の認可画面から戻ってくる先（開発者ポータルの Redirect URLs に登録済み） */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const v = await getViewer();
  if (!v || v.kind !== "staff") return new Response("権限がありません", { status: 403 });
  const flow = await canvaFinish(url.searchParams.get("state"), v.id);
  if (!flow) redirect("/account?canva=state#canva");
  if (url.searchParams.get("error")) redirect("/account?canva=denied#canva");
  const code = url.searchParams.get("code");
  const app = canvaApp();
  if (!code || !app) redirect("/account?canva=env#canva");
  const admin = createAdminClient();
  try {
    const r = await canvaConnect(admin, app, v.id, code, flow.verifier, `${siteUrl(req)}/api/canva/callback`);
    await audit(admin, v, "canva.connect", null, `Canva 利用者 ${r.canvaUserId}`, await clientIp());
  } catch (e) {
    await audit(admin, v, "canva.connect.failed", null, e instanceof Error ? e.message : "", await clientIp());
    redirect("/account?canva=failed#canva");
  }
  redirect("/account?canva=ok#canva");
}
