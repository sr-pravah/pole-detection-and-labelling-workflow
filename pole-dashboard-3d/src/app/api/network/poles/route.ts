import { NextResponse } from "next/server";
import pool from "@/lib/db";
import { getSessionUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const { rows } = await pool.query(`
    SELECT p.pole_id, p.lat, p.lon
    FROM poles_deduped_v7 p
    WHERE EXISTS (
      SELECT 1 FROM pole_annotations_v7 a
      WHERE a.pole_id = p.pole_id AND a.status = 'accepted'
    )
    ORDER BY p.pole_id
  `);

  return NextResponse.json({ poles: rows });
}
