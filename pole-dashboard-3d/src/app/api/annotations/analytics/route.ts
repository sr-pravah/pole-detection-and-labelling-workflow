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

    const overviewRes = await client.query(
      `
      SELECT
        (SELECT COUNT(*) FROM poles_deduped_v7 p WHERE p.label != ALL($1)) AS scope_total,
        (SELECT COUNT(DISTINCT a.pole_id) FROM pole_annotations_v7 a WHERE a.status IN ('accepted','rejected')) AS finalized_poles,
        (SELECT COUNT(*) FROM pole_annotations_v7 a WHERE a.status = 'accepted') AS accepted_rows,
        (SELECT COUNT(*) FROM pole_annotations_v7 a WHERE a.status = 'rejected') AS rejected_rows,
        (SELECT COUNT(*) FROM pole_annotations_v7 a WHERE a.updated_at > NOW() - INTERVAL '24 hours') AS finalized_last_24h,
        (
          SELECT AVG(EXTRACT(EPOCH FROM (a.updated_at - a.assigned_at)) / 60.0)
          FROM pole_annotations_v7 a
          WHERE a.status IN ('accepted','rejected')
            AND a.assigned_at IS NOT NULL
            AND a.updated_at > a.assigned_at
        ) AS avg_minutes_per_pole
      `,
      [EXCLUDED_LABELS],
    );

    const byLabellerRes = await client.query(
      `
      SELECT
        a.labeller_id,
        COUNT(*) AS total,
        SUM(CASE WHEN a.status='accepted' THEN 1 ELSE 0 END) AS accepted,
        SUM(CASE WHEN a.status='rejected' THEN 1 ELSE 0 END) AS rejected,
        AVG(EXTRACT(EPOCH FROM (a.updated_at - a.assigned_at)) / 60.0)
          FILTER (WHERE a.assigned_at IS NOT NULL AND a.updated_at > a.assigned_at) AS avg_minutes_per_pole
      FROM pole_annotations_v7 a
      GROUP BY a.labeller_id
      ORDER BY total DESC
      `,
    );

    const byTypeRes = await client.query(
      `
      SELECT
        COALESCE(a.pole_type, 'UNKNOWN') AS pole_type,
        COUNT(*) AS total
      FROM pole_annotations_v7 a
      WHERE a.status = 'accepted'
      GROUP BY COALESCE(a.pole_type, 'UNKNOWN')
      ORDER BY total DESC
      `,
    );

    const byTransformerRes = await client.query(
      `
      SELECT
        CASE WHEN a.transformer_present THEN 'with_transformer' ELSE 'without_transformer' END AS bucket,
        COUNT(*) AS total
      FROM pole_annotations_v7 a
      WHERE a.status = 'accepted'
      GROUP BY CASE WHEN a.transformer_present THEN 'with_transformer' ELSE 'without_transformer' END
      ORDER BY bucket
      `,
    );

    const sessionRes = await client.query(
      `
      SELECT
        labeller_id,
        COUNT(*) AS total_sessions,
        SUM(CASE WHEN logout_at IS NOT NULL
          THEN EXTRACT(EPOCH FROM (logout_at - login_at)) / 60.0
          ELSE 0 END) AS total_logged_minutes,
        MAX(login_at) AS last_login,
        MAX(logout_at) AS last_logout
      FROM labeller_sessions_v7
      GROUP BY labeller_id
      ORDER BY last_login DESC
      `,
    );

    const recentPolesRes = await client.query(
      `
      SELECT
        a.pole_id,
        a.labeller_id,
        a.status,
        a.pole_type,
        a.pole_material,
        a.crossarm_present,
        a.transformer_present,
        a.assigned_at,
        a.updated_at,
        EXTRACT(EPOCH FROM (a.updated_at - a.assigned_at)) / 60.0 AS minutes_spent
      FROM pole_annotations_v7 a
      WHERE a.status IN ('accepted','rejected')
      ORDER BY a.updated_at DESC
      LIMIT 200
      `,
    );

    await client.query("COMMIT");

    const o = overviewRes.rows[0];
    const scopeTotal = Number(o.scope_total || 0);
    const finalizedPoles = Number(o.finalized_poles || 0);
    const remainingPoles = Math.max(scopeTotal - finalizedPoles, 0);
    const finalizedLast24h = Number(o.finalized_last_24h || 0);
    const polesPerHour = finalizedLast24h / 24;
    const avgMinutesPerPole = Number(o.avg_minutes_per_pole || 0);
    const etaManHours = avgMinutesPerPole > 0 ? (remainingPoles * avgMinutesPerPole) / 60 : null;
    const etaClockHoursAtCurrentRate = polesPerHour > 0 ? remainingPoles / polesPerHour : null;

    return NextResponse.json({
      generated_at: new Date().toISOString(),
      overview: {
        scope_total: scopeTotal,
        finalized_poles: finalizedPoles,
        remaining_poles: remainingPoles,
        accepted_rows: Number(o.accepted_rows || 0),
        rejected_rows: Number(o.rejected_rows || 0),
        finalized_last_24h: finalizedLast24h,
        poles_per_hour_last_24h: polesPerHour,
        avg_minutes_per_pole: avgMinutesPerPole,
        eta_man_hours: etaManHours,
        eta_clock_hours_at_current_rate: etaClockHoursAtCurrentRate,
      },
      by_labeller: byLabellerRes.rows.map((r) => ({
        labeller_id: r.labeller_id,
        total: Number(r.total || 0),
        accepted: Number(r.accepted || 0),
        rejected: Number(r.rejected || 0),
        avg_minutes_per_pole: r.avg_minutes_per_pole === null ? null : Number(r.avg_minutes_per_pole),
      })),
      by_pole_type: byTypeRes.rows.map((r) => ({
        pole_type: r.pole_type,
        total: Number(r.total || 0),
      })),
      by_transformer_bucket: byTransformerRes.rows.map((r) => ({
        bucket: r.bucket,
        total: Number(r.total || 0),
      })),
      recent_poles: recentPolesRes.rows.map((r) => ({
        pole_id: r.pole_id,
        labeller_id: r.labeller_id,
        status: r.status,
        pole_type: r.pole_type,
        pole_material: r.pole_material,
        crossarm_present: r.crossarm_present,
        transformer_present: r.transformer_present,
        assigned_at: r.assigned_at,
        updated_at: r.updated_at,
        minutes_spent: r.minutes_spent === null ? null : Number(r.minutes_spent),
      })),
      by_session: sessionRes.rows.map((r) => ({
        labeller_id: r.labeller_id,
        total_sessions: Number(r.total_sessions || 0),
        total_logged_minutes: r.total_logged_minutes === null ? null : Number(r.total_logged_minutes),
        last_login: r.last_login,
        last_logout: r.last_logout,
      })),
    });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("annotations analytics error:", e);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  } finally {
    client.release();
  }
}
