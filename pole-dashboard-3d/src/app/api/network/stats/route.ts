import { NextResponse } from "next/server";
import pool from "@/lib/db";
import { getSessionUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const { rows } = await pool.query(`
    SELECT
      (SELECT count(*)        FROM pole_spans_v7 WHERE deleted_at IS NULL)::int                    AS total_spans,
      (SELECT count(*)        FROM pole_spans_v7 WHERE deleted_at IS NULL AND labeller_id = $1)::int AS my_spans,
      (SELECT COALESCE(sum(distance_m), 0) / 1000.0
                              FROM pole_spans_v7 WHERE deleted_at IS NULL)                          AS total_km,
      (SELECT count(*) FROM poles_deduped_v7 p
       WHERE EXISTS (SELECT 1 FROM pole_annotations_v7 a WHERE a.pole_id = p.pole_id AND a.status = 'accepted')
         AND NOT EXISTS (
           SELECT 1 FROM pole_spans_v7 s
           WHERE (s.pole_a = p.pole_id OR s.pole_b = p.pole_id) AND s.deleted_at IS NULL
         ))::int                                                                                     AS isolated_poles,
      (SELECT count(*) FROM poles_deduped_v7 p
       WHERE EXISTS (SELECT 1 FROM pole_annotations_v7 a WHERE a.pole_id = p.pole_id AND a.status = 'accepted'))::int
                                                                                                    AS total_accepted_poles,
      -- pace: spans created in last 60 minutes (active only, all labellers)
      (SELECT count(*) FROM pole_spans_v7
       WHERE deleted_at IS NULL AND created_at >= NOW() - INTERVAL '60 minutes')::int               AS spans_last_hour,
      -- oldest active span to compute overall fallback pace
      (SELECT EXTRACT(EPOCH FROM (NOW() - MIN(created_at)))
       FROM pole_spans_v7 WHERE deleted_at IS NULL)                                                 AS session_seconds,
      (SELECT count(*) FROM pole_spans_v7
       WHERE deleted_at IS NULL AND labeller_id = $1
         AND created_at >= NOW() - INTERVAL '60 minutes')::int                                      AS my_spans_last_hour
  `, [user.id]);

  const r = rows[0];
  const totalSpans     = Number(r.total_spans);
  const spansLastHour  = Number(r.spans_last_hour);
  const sessionSeconds = Number(r.session_seconds) || 0;
  const isolatedPoles  = Number(r.isolated_poles);

  // Prefer last-hour pace (current speed); fall back to overall session average.
  let secsPerSpan: number | null = null;
  if (spansLastHour >= 2) {
    secsPerSpan = 3600 / spansLastHour;
  } else if (totalSpans > 0 && sessionSeconds > 0) {
    secsPerSpan = sessionSeconds / totalSpans;
  }

  // Each span connects 2 poles so ~isolated/2 spans needed to clear remaining poles.
  const spansRemaining = Math.ceil(isolatedPoles / 2);
  const eta_hours = secsPerSpan && isolatedPoles > 0
    ? (spansRemaining * secsPerSpan) / 3600
    : null;

  return NextResponse.json({
    total_spans:          totalSpans,
    my_spans:             Number(r.my_spans),
    total_km:             Math.round(Number(r.total_km) * 100) / 100,
    isolated_poles:       isolatedPoles,
    total_accepted_poles: Number(r.total_accepted_poles),
    spans_last_hour:      spansLastHour,
    my_spans_last_hour:   Number(r.my_spans_last_hour),
    secs_per_span:        secsPerSpan ? Math.round(secsPerSpan) : null,
    eta_hours:            eta_hours ? Math.round(eta_hours * 10) / 10 : null,
  });
}
