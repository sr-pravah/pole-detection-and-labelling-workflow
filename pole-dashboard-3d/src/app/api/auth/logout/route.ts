import { NextResponse } from "next/server";
import pool from "@/lib/db";
import { getSessionUser } from "@/lib/auth";
export const dynamic = "force-dynamic";

export async function POST() {
  const user = await getSessionUser();

  if (user) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      await client.query(
        `UPDATE labeller_sessions_v7
         SET logout_at = NOW()
         WHERE labeller_id = $1
           AND logout_at IS NULL
           AND session_id = (
             SELECT session_id FROM labeller_sessions_v7
             WHERE labeller_id = $1 AND logout_at IS NULL
             ORDER BY login_at DESC LIMIT 1
           )`,
        [user.id],
      );

      await client.query(
        `UPDATE poles_deduped_v7
         SET assigned_to = NULL, assigned_at = NULL
         WHERE assigned_to = $1`,
        [user.id],
      );

      await client.query("COMMIT");
    } catch {
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  }

  const res = NextResponse.json({ ok: true });
  res.cookies.set("session", "", { path: "/", maxAge: 0 });
  return res;
}
