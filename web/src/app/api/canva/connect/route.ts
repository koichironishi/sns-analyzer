import { redirect } from "next/navigation";
import { getViewer } from "@/lib/auth";
import { canvaApp, canvaAuthorizeUrl } from "@/lib/canva";
import { siteUrl } from "@/lib/http";

/** Canva と接続する（スタッフごと）。アカウント設定の「Canva と接続」から来る */
export async function GET(req: Request) {
  const v = await getViewer();
  if (!v || v.kind !== "staff") return new Response("権限がありません", { status: 403 });
  const app = canvaApp();
  if (!app) redirect("/account?canva=env#canva");
  redirect(await canvaAuthorizeUrl(app, v.id, `${siteUrl(req)}/api/canva/callback`));
}
