"use server";
import { revalidatePath } from "next/cache";
import { getViewer } from "@/lib/auth";
import { canvaDisconnect } from "@/lib/canva";
import { clientIp } from "@/lib/http";
import { createAdminClient } from "@/lib/supabase/admin";
import { audit } from "@/lib/sns/store";
import type { ActionState } from "../(app)/clients/[id]/settings/actions";

/** Canva との接続を外す（Canva 側の許可も取り消す） */
export async function disconnectCanva(): Promise<ActionState> {
  const v = await getViewer();
  if (!v || v.kind !== "staff") return { error: "権限がありません" };
  const admin = createAdminClient();
  await canvaDisconnect(admin, v.id);
  await audit(admin, v, "canva.disconnect", null, "", await clientIp());
  revalidatePath("/account");
  return { ok: "Canva との接続を外しました。" };
}
