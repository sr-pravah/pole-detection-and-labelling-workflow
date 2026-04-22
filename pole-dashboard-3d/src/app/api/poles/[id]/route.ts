import { NextRequest, NextResponse } from "next/server";
import pool from "@/lib/db";
import { presignedUrl } from "@/lib/s3";

export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  const poleRes = await pool.query(
    `SELECT pole_id, lat, lon, confidence, label, label_class,
            distance_m, num_sightings, merged_count, s3_folder, created_at
     FROM poles_deduped_v7
     WHERE pole_id = $1
       AND NOT EXISTS (
         SELECT 1
         FROM pole_annotations_v7 a
         WHERE a.pole_id = poles_deduped_v7.pole_id
           AND a.status = 'rejected'
       )`,
    [id],
  );
  if (poleRes.rows.length === 0) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const sightingsRes = await pool.query(
    `SELECT sighting_id, source_image_key, clip_idx, heading, pitch, fov,
            bbox_x1, bbox_y1, bbox_x2, bbox_y2, score, label, distance_m, lat, lon
     FROM pole_sightings_deduped_v7 WHERE pole_id = $1
     ORDER BY score DESC`,
    [id],
  );

  const artifactsRes = await pool.query(
    `SELECT artifact_id, artifact_type, s3_key
     FROM pole_artifacts_deduped_v7 WHERE pole_id = $1
     ORDER BY artifact_type, s3_key`,
    [id],
  );

  const artifacts = await Promise.all(
    artifactsRes.rows.map(async (a: { artifact_id: string; artifact_type: string; s3_key: string }) => ({
      artifact_id: a.artifact_id,
      type: a.artifact_type,
      key: a.s3_key,
      url: await presignedUrl(a.s3_key, 3600),
    })),
  );

  return NextResponse.json({
    pole: poleRes.rows[0],
    sightings: sightingsRes.rows,
    artifacts,
  });
}
