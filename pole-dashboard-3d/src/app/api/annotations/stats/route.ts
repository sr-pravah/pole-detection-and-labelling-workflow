import { NextResponse } from "next/server";
import pool, { EXCLUDED_LABELS } from "@/lib/db";
import { getSessionUser } from "@/lib/auth";
export const dynamic = "force-dynamic";

export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await client.query(
      `UPDATE labeller_sessions_v7
       SET logout_at = login_at + INTERVAL '12 hours'
       WHERE logout_at IS NULL
         AND login_at < NOW() - INTERVAL '12 hours'`,
    );

    const summary = await client.query(
      `
      SELECT
        (SELECT COUNT(*) FROM poles_deduped_v7 WHERE label != ALL($1)) AS total,
        (SELECT COUNT(DISTINCT a.pole_id) FROM pole_annotations_v7 a) AS annotated,
        (SELECT COUNT(*) FROM pole_annotations_v7 WHERE status = 'accepted') AS accepted,
        (SELECT COUNT(*) FROM pole_annotations_v7 WHERE status = 'rejected') AS rejected
      `,
      [EXCLUDED_LABELS],
    );

    const byLabeller = await client.query(
      `
      SELECT labeller_id, COUNT(*) AS total,
             SUM(CASE WHEN status='accepted' THEN 1 ELSE 0 END) AS accepted,
             SUM(CASE WHEN status='rejected' THEN 1 ELSE 0 END) AS rejected
      FROM pole_annotations_v7
      GROUP BY labeller_id
      ORDER BY total DESC
      `,
    );

    const myStatsRes = await client.query(
      `
      SELECT
        (SELECT COUNT(*) FROM pole_annotations_v7
         WHERE labeller_id = $1 AND status IN ('accepted','rejected')) AS my_total,
        (SELECT COUNT(*) FROM pole_annotations_v7
         WHERE labeller_id = $1 AND status = 'accepted') AS my_accepted,
        (SELECT COUNT(*) FROM pole_annotations_v7
         WHERE labeller_id = $1 AND status = 'rejected') AS my_rejected,
        (SELECT AVG(EXTRACT(EPOCH FROM (a.updated_at - a.assigned_at)) / 60.0)
         FROM pole_annotations_v7 a
         WHERE a.labeller_id = $1
           AND a.status IN ('accepted','rejected')
           AND a.assigned_at IS NOT NULL
           AND a.updated_at > a.assigned_at) AS my_avg_minutes,
        (SELECT COALESCE(SUM(
           CASE WHEN s.logout_at IS NOT NULL
             THEN EXTRACT(EPOCH FROM (s.logout_at - s.login_at)) / 60.0
             ELSE EXTRACT(EPOCH FROM (NOW() - s.login_at)) / 60.0
           END), 0)
         FROM labeller_sessions_v7 s
         WHERE s.labeller_id = $1) AS my_total_logged_minutes
      `,
      [user.id],
    );

    await client.query("COMMIT");

    const s = summary.rows[0];
    const total = Number(s.total || 0);
    const annotated = Number(s.annotated || 0);
    const my = myStatsRes.rows[0];

    return NextResponse.json({
      total_poles: total,
      annotated,
      remaining: Math.max(total - annotated, 0),
      accepted: Number(s.accepted || 0),
      rejected: Number(s.rejected || 0),
      by_labeller: byLabeller.rows,
      my: {
        total: Number(my.my_total || 0),
        accepted: Number(my.my_accepted || 0),
        rejected: Number(my.my_rejected || 0),
        avg_minutes_per_pole: my.my_avg_minutes === null ? null : Number(my.my_avg_minutes),
        total_logged_minutes: Number(my.my_total_logged_minutes || 0),
      },
    });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("annotations stats error:", e);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  } finally {
    client.release();
  }
}
