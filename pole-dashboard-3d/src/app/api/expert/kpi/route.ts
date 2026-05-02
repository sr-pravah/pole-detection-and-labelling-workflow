import { NextResponse } from "next/server";
import pool from "@/lib/db";
import { getSessionUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  // V1 pool stats
  const v1Pool = await pool.query(`
    SELECT
      count(*) AS total,
      count(*) FILTER (WHERE pole_id IN (
        SELECT DISTINCT pole_id FROM expert_annotations_v7 WHERE status IN ('accepted','rejected')
      )) AS reviewed
    FROM expert_review_pool_v7
  `);

  // V2 pool stats
  const v2Pool = await pool.query(`
    SELECT
      count(*) AS total,
      count(*) FILTER (WHERE pole_id IN (
        SELECT DISTINCT pole_id FROM expert_annotations_v2_v7 WHERE status IN ('accepted','rejected')
      )) AS reviewed
    FROM expert_review_pool_v2_v7
  `);

  // Per-expert volume & speed (V1)
  const v1ByExpert = await pool.query(`
    SELECT expert_id,
           count(*) AS total,
           count(*) FILTER (WHERE status='accepted') AS accepted,
           count(*) FILTER (WHERE status='rejected') AS rejected,
           count(DISTINCT pole_type) AS type_diversity,
           EXTRACT(EPOCH FROM avg(updated_at - created_at))/60.0 AS avg_min_per_pole
    FROM expert_annotations_v7
    GROUP BY expert_id ORDER BY expert_id
  `);

  // Per-expert volume (V2)
  const v2ByExpert = await pool.query(`
    SELECT expert_id,
           count(*) AS total,
           count(*) FILTER (WHERE status='accepted') AS accepted,
           count(*) FILTER (WHERE status='rejected') AS rejected
    FROM expert_annotations_v2_v7
    GROUP BY expert_id ORDER BY expert_id
  `);

  // V1 vs Original Labeller agreement
  const v1VsLabeller = await pool.query(`
    SELECT
      count(*) AS compared,
      count(*) FILTER (WHERE ea.pole_type = la.pole_type) AS type_match,
      count(*) FILTER (WHERE ea.pole_material = la.pole_material) AS material_match,
      count(*) FILTER (WHERE ea.transformer_present = la.transformer_present) AS transformer_match,
      count(*) FILTER (WHERE ea.pole_type = la.pole_type AND ea.pole_material = la.pole_material) AS full_match
    FROM expert_annotations_v7 ea
    JOIN expert_review_pool_v7 p ON p.pole_id = ea.pole_id
    JOIN pole_annotations_v7 la ON la.pole_id = ea.pole_id AND la.labeller_id = p.original_labeller_id
    WHERE ea.status = 'accepted' AND la.status = 'accepted'
  `);

  // Per-labeller agreement (V1 vs labeller)
  const v1PerLabeller = await pool.query(`
    SELECT p.original_labeller_id AS labeller_id,
           count(*) AS compared,
           count(*) FILTER (WHERE ea.pole_type = la.pole_type) AS type_match,
           count(*) FILTER (WHERE ea.pole_material = la.pole_material) AS material_match,
           count(*) FILTER (WHERE ea.pole_type = la.pole_type AND ea.pole_material = la.pole_material) AS full_match
    FROM expert_annotations_v7 ea
    JOIN expert_review_pool_v7 p ON p.pole_id = ea.pole_id
    JOIN pole_annotations_v7 la ON la.pole_id = ea.pole_id AND la.labeller_id = p.original_labeller_id
    WHERE ea.status = 'accepted' AND la.status = 'accepted'
    GROUP BY p.original_labeller_id ORDER BY compared DESC
  `);

  // V1 vs V2 inter-rater: use pool to match V1 expert with V2 expert (may differ)
  const v1VsV2 = await pool.query(`
    SELECT
      p.expert_id_v1 AS v1_expert,
      v2.expert_id AS v2_expert,
      count(*) AS compared,
      count(*) FILTER (WHERE v1.pole_type = v2.pole_type) AS type_match,
      count(*) FILTER (WHERE v1.pole_material = v2.pole_material) AS material_match,
      count(*) FILTER (WHERE v1.pole_type = v2.pole_type AND v1.pole_material = v2.pole_material) AS full_match
    FROM expert_annotations_v2_v7 v2
    JOIN expert_review_pool_v2_v7 p ON p.pole_id = v2.pole_id
    JOIN expert_annotations_v7 v1 ON v1.pole_id = v2.pole_id AND v1.expert_id = p.expert_id_v1
    WHERE v1.status = 'accepted' AND v2.status = 'accepted'
    GROUP BY p.expert_id_v1, v2.expert_id
    ORDER BY p.expert_id_v1, v2.expert_id
  `);

  // Overall V1 vs V2
  const v1VsV2Overall = await pool.query(`
    SELECT
      count(*) AS compared,
      count(*) FILTER (WHERE v1.pole_type = v2.pole_type) AS type_match,
      count(*) FILTER (WHERE v1.pole_material = v2.pole_material) AS material_match,
      count(*) FILTER (WHERE v1.pole_type = v2.pole_type AND v1.pole_material = v2.pole_material) AS full_match,
      count(*) FILTER (WHERE v1.status = v2.status) AS status_match
    FROM expert_annotations_v2_v7 v2
    JOIN expert_review_pool_v2_v7 p ON p.pole_id = v2.pole_id
    JOIN expert_annotations_v7 v1 ON v1.pole_id = v2.pole_id AND v1.expert_id = p.expert_id_v1
    WHERE v1.status = 'accepted' AND v2.status = 'accepted'
  `);

  // Type confusion matrix (V1 vs labeller)
  const typeConfusion = await pool.query(`
    SELECT la.pole_type AS labeller_type, ea.pole_type AS expert_type, count(*)
    FROM expert_annotations_v7 ea
    JOIN expert_review_pool_v7 p ON p.pole_id = ea.pole_id
    JOIN pole_annotations_v7 la ON la.pole_id = ea.pole_id AND la.labeller_id = p.original_labeller_id
    WHERE ea.status = 'accepted' AND la.status = 'accepted' AND ea.pole_type != la.pole_type
    GROUP BY la.pole_type, ea.pole_type ORDER BY count(*) DESC
  `);

  // V1 vs V2 type confusion
  const v2TypeConfusion = await pool.query(`
    SELECT v1.pole_type AS v1_type, v2.pole_type AS v2_type, count(*)
    FROM expert_annotations_v2_v7 v2
    JOIN expert_review_pool_v2_v7 p ON p.pole_id = v2.pole_id
    JOIN expert_annotations_v7 v1 ON v1.pole_id = v2.pole_id AND v1.expert_id = p.expert_id_v1
    WHERE v1.status = 'accepted' AND v2.status = 'accepted' AND v1.pole_type != v2.pole_type
    GROUP BY v1.pole_type, v2.pole_type ORDER BY count(*) DESC
  `);

  // Daily annotation counts (V1 + V2)
  const dailyV1 = await pool.query(`
    SELECT date_trunc('day', created_at)::date AS day, count(*) AS cnt
    FROM expert_annotations_v7
    GROUP BY day ORDER BY day
  `);
  const dailyV2 = await pool.query(`
    SELECT date_trunc('day', created_at)::date AS day, count(*) AS cnt
    FROM expert_annotations_v2_v7
    GROUP BY day ORDER BY day
  `);

  return NextResponse.json({
    v1_pool: v1Pool.rows[0],
    v2_pool: v2Pool.rows[0],
    v1_by_expert: v1ByExpert.rows,
    v2_by_expert: v2ByExpert.rows,
    v1_vs_labeller: v1VsLabeller.rows[0],
    v1_per_labeller: v1PerLabeller.rows,
    v1_vs_v2_pairs: v1VsV2.rows,
    v1_vs_v2_overall: v1VsV2Overall.rows[0],
    type_confusion: typeConfusion.rows,
    v2_type_confusion: v2TypeConfusion.rows,
    daily_v1: dailyV1.rows,
    daily_v2: dailyV2.rows,
  });
}
