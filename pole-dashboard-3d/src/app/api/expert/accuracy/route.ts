import { NextResponse } from "next/server";
import pool from "@/lib/db";
import { getSessionUser } from "@/lib/auth";
export const dynamic = "force-dynamic";

export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const poolStats = await client.query(`
      SELECT
        (SELECT COUNT(*) FROM expert_review_pool_v7) AS pool_total,
        (SELECT COUNT(DISTINCT ea.pole_id) FROM expert_annotations_v7 ea WHERE ea.status IN ('accepted','rejected')) AS reviewed,
        (SELECT COUNT(*) FROM expert_annotations_v7 WHERE status = 'accepted') AS expert_accepted,
        (SELECT COUNT(*) FROM expert_annotations_v7 WHERE status = 'rejected') AS expert_rejected
    `);

    const comparisons = await client.query(`
      SELECT
        p.original_labeller_id AS labeller_id,
        la.pole_type AS labeller_type,
        la.pole_material AS labeller_material,
        la.transformer_present AS labeller_tx,
        ea.pole_type AS expert_type,
        ea.pole_material AS expert_material,
        ea.transformer_present AS expert_tx,
        ea.status AS expert_status,
        la.status AS labeller_status
      FROM expert_review_pool_v7 p
      JOIN pole_annotations_v7 la ON la.pole_id = p.pole_id AND la.labeller_id = p.original_labeller_id
      JOIN expert_annotations_v7 ea ON ea.pole_id = p.pole_id
      WHERE ea.status = 'accepted' AND la.status = 'accepted'
    `);

    let typeMatch = 0, typeMismatch = 0;
    let matMatch = 0, matMismatch = 0;
    let txMatch = 0, txMismatch = 0;

    const byLabeller: Record<string, { total: number; type_match: number; mat_match: number; tx_match: number }> = {};
    const typeConfusion: Record<string, number> = {};

    for (const r of comparisons.rows) {
      const lab = r.labeller_id as string;
      if (!byLabeller[lab]) byLabeller[lab] = { total: 0, type_match: 0, mat_match: 0, tx_match: 0 };
      byLabeller[lab].total += 1;

      if (r.labeller_type === r.expert_type) { typeMatch++; byLabeller[lab].type_match++; }
      else {
        typeMismatch++;
        const key = `${r.labeller_type}->${r.expert_type}`;
        typeConfusion[key] = (typeConfusion[key] || 0) + 1;
      }

      if (r.labeller_material === r.expert_material) { matMatch++; byLabeller[lab].mat_match++; }
      else { matMismatch++; }

      if (r.labeller_tx === r.expert_tx) { txMatch++; byLabeller[lab].tx_match++; }
      else { txMismatch++; }
    }

    const myStats = await client.query(`
      SELECT
        count(*) AS my_total,
        count(*) FILTER (WHERE status = 'accepted') AS my_accepted,
        count(*) FILTER (WHERE status = 'rejected') AS my_rejected
      FROM expert_annotations_v7 WHERE expert_id = $1
    `, [user.id]);
    const my = myStats.rows[0];

    const total = comparisons.rows.length;
    const ps = poolStats.rows[0];

    await client.query("COMMIT");

    return NextResponse.json({
      my: {
        total: Number(my.my_total || 0),
        accepted: Number(my.my_accepted || 0),
        rejected: Number(my.my_rejected || 0),
      },
      pool: {
        total: Number(ps.pool_total || 0),
        reviewed: Number(ps.reviewed || 0),
        remaining: Math.max(Number(ps.pool_total || 0) - Number(ps.reviewed || 0), 0),
        expert_accepted: Number(ps.expert_accepted || 0),
        expert_rejected: Number(ps.expert_rejected || 0),
      },
      accuracy: {
        compared: total,
        pole_type: { match: typeMatch, mismatch: typeMismatch, pct: total > 0 ? Math.round((typeMatch / total) * 1000) / 10 : null },
        material: { match: matMatch, mismatch: matMismatch, pct: total > 0 ? Math.round((matMatch / total) * 1000) / 10 : null },
        transformer: { match: txMatch, mismatch: txMismatch, pct: total > 0 ? Math.round((txMatch / total) * 1000) / 10 : null },
      },
      type_confusion: Object.entries(typeConfusion)
        .map(([key, count]) => ({ from_to: key, count }))
        .sort((a, b) => b.count - a.count),
      by_labeller: Object.entries(byLabeller)
        .map(([id, s]) => ({
          labeller_id: id,
          compared: s.total,
          type_accuracy_pct: s.total > 0 ? Math.round((s.type_match / s.total) * 1000) / 10 : null,
          material_accuracy_pct: s.total > 0 ? Math.round((s.mat_match / s.total) * 1000) / 10 : null,
          tx_accuracy_pct: s.total > 0 ? Math.round((s.tx_match / s.total) * 1000) / 10 : null,
        }))
        .sort((a, b) => b.compared - a.compared),
    });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("expert accuracy error:", e);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  } finally {
    client.release();
  }
}
