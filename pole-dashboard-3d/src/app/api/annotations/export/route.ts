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
    const { rows } = await client.query(
      `
      SELECT
        a.pole_id::text,
        a.labeller_id,
        a.status,
        a.pole_type,
        a.pole_material,
        a.crossarm_present,
        a.ht_pattern,
        a.lt_pattern,
        a.dual_pattern,
        a.transformer_present,
        a.transformer_reference_images,
        a.notes,
        a.version,
        a.created_at,
        a.updated_at,
        p.lat,
        p.lon,
        p.label AS detector_label
      FROM pole_annotations_v7 a
      JOIN poles_deduped_v7 p ON p.pole_id = a.pole_id
      ORDER BY a.updated_at DESC
      `,
    );
    const ev = await client.query(
      `
      SELECT pole_id::text, labeller_id, annotation_version, artifact_key, evidence_for, created_at
      FROM pole_annotation_evidence_v7
      ORDER BY created_at DESC
      `,
    );
    await client.query("COMMIT");

    return NextResponse.json({
      exported_at: new Date().toISOString(),
      annotations: rows,
      evidence: ev.rows,
    });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("annotations export error:", e);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  } finally {
    client.release();
  }
}
