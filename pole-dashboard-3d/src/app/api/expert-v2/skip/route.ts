import { NextRequest, NextResponse } from "next/server";
import pool from "@/lib/db";
import { getSessionUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.role !== "expert" && user.role !== "admin") return NextResponse.json({ error: "Expert access only" }, { status: 403 });

  const { pole_id } = await req.json();
  if (!pole_id) return NextResponse.json({ error: "pole_id required" }, { status: 400 });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const rel = await client.query(
      `UPDATE expert_review_pool_v2_v7
       SET assigned_to = NULL, assigned_at = NULL
       WHERE pole_id = $1::uuid AND assigned_to = $2`,
      [pole_id, user.id],
    );
    if (rel.rowCount === 0) {
      await client.query("ROLLBACK");
      return NextResponse.json({ error: "Pole is not assigned to you" }, { status: 409 });
    }
    await client.query("COMMIT");
    return NextResponse.json({ ok: true });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("expert-v2 skip error:", e);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  } finally {
    client.release();
  }
}
