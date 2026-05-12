import { NextResponse } from "next/server";
import pool from "@/lib/db";
import { getSessionUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const { rows } = await pool.query(`
    SELECT s.span_id, s.pole_a, s.pole_b,
           s.distance_m, s.labeller_id,
           pa.lat AS lat_a, pa.lon AS lon_a,
           pb.lat AS lat_b, pb.lon AS lon_b
    FROM pole_spans_v7 s
    JOIN poles_deduped_v7 pa ON pa.pole_id = s.pole_a
    JOIN poles_deduped_v7 pb ON pb.pole_id = s.pole_b
    WHERE s.deleted_at IS NULL
    ORDER BY s.created_at DESC
  `);

  return NextResponse.json({ spans: rows });
}
