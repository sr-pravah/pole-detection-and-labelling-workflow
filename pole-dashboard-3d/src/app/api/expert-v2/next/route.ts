import { NextResponse } from "next/server";
import pool from "@/lib/db";
import { getSessionUser } from "@/lib/auth";
import { presignedUrl } from "@/lib/s3";

export const dynamic = "force-dynamic";
const ASSIGN_TIMEOUT_MIN = 30;

export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.role !== "expert" && user.role !== "admin") return NextResponse.json({ error: "Expert access only" }, { status: 403 });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const assigned = await client.query(
      `
      UPDATE expert_review_pool_v2_v7
      SET assigned_to = $1, assigned_at = NOW()
      WHERE pole_id = (
        SELECT p.pole_id
        FROM expert_review_pool_v2_v7 p
        WHERE NOT EXISTS (
          SELECT 1 FROM expert_annotations_v2_v7 ea
          WHERE ea.pole_id = p.pole_id AND ea.status IN ('accepted', 'rejected')
        )
        AND p.expert_id_v1 != $1
        AND (
          p.assigned_to IS NULL
          OR p.assigned_to = $1
          OR p.assigned_at < NOW() - INTERVAL '${ASSIGN_TIMEOUT_MIN} minutes'
        )
        ORDER BY p.created_at, p.pole_id
        LIMIT 1
        FOR UPDATE OF p SKIP LOCKED
      )
      RETURNING pole_id, expert_id_v1
      `,
      [user.id],
    );

    if (assigned.rows.length === 0) {
      await client.query("COMMIT");
      return NextResponse.json({ pole: null, artifacts: [], sightings: [], transformer_options: [] });
    }

    const poleId = assigned.rows[0].pole_id;
    const originalLabeller = assigned.rows[0].expert_id_v1;

    const poleRes = await client.query(
      `SELECT pole_id, lat, lon, label, confidence, num_sightings, merged_count
       FROM poles_deduped_v7 WHERE pole_id = $1`,
      [poleId],
    );
    const pole = poleRes.rows[0];
    await client.query("COMMIT");

    const origLabeller = await pool.query(
      `SELECT original_labeller_id FROM expert_review_pool_v7 WHERE pole_id = $1`,
      [poleId],
    );
    const labellerId = origLabeller.rows[0]?.original_labeller_id;

    const evRes = await pool.query(
      `SELECT DISTINCT
         evidence_metadata->>'crop_key' AS crop_key,
         evidence_metadata->>'clip_key' AS clip_key,
         evidence_metadata->'clip_bbox' AS clip_bbox,
         evidence_metadata->'pano_bbox' AS pano_bbox,
         (evidence_metadata->>'score')::double precision AS score,
         (evidence_metadata->>'clip_size')::int AS clip_size
       FROM pole_annotation_evidence_v7
       WHERE pole_id = $1 AND labeller_id = $2
         AND evidence_metadata->>'crop_key' IS NOT NULL
         AND evidence_metadata->>'clip_key' IS NOT NULL`,
      [poleId, labellerId],
    );

    const evidencePairs = evRes.rows as Array<{
      crop_key: string; clip_key: string;
      clip_bbox: number[] | null; pano_bbox: number[] | null;
      score: number | null; clip_size: number | null;
    }>;

    const uniqueS3Keys = new Set<string>();
    for (const ev of evidencePairs) {
      if (ev.crop_key) uniqueS3Keys.add(ev.crop_key);
      if (ev.clip_key) uniqueS3Keys.add(ev.clip_key);
    }

    const urlMap = new Map<string, string>();
    await Promise.all(
      Array.from(uniqueS3Keys).map(async (key) => {
        urlMap.set(key, await presignedUrl(key, 3600));
      }),
    );

    const artifacts = Array.from(uniqueS3Keys).map((key) => {
      const isClip = key.includes("/clip_");
      const isCrop = key.includes("/crop_");
      return {
        artifact_id: key,
        type: isClip ? "clip" : isCrop ? "crop" : "other",
        key,
        clip_idx: isClip ? (() => { const m = key.match(/clip[_-]?h?(-?\d+)/i); return m ? Number(m[1]) : null; })() : null,
        url: urlMap.get(key) || "",
      };
    });

    const transformer_options = evidencePairs.map((ev, i) => ({
      id: `ev#${i}`,
      crop_key: ev.crop_key,
      crop_url: urlMap.get(ev.crop_key) || null,
      clip_key: ev.clip_key,
      clip_url: urlMap.get(ev.clip_key) || "",
      clip_idx: (() => { const m = ev.clip_key.match(/clip[_-]?h?(-?\d+)/i); return m ? Number(m[1]) : null; })(),
      clip_bbox: Array.isArray(ev.clip_bbox) ? ev.clip_bbox : null,
      pano_bbox: Array.isArray(ev.pano_bbox) ? ev.pano_bbox : null,
      score: typeof ev.score === "number" ? ev.score : null,
      clip_size: typeof ev.clip_size === "number" ? ev.clip_size : 1280,
    }));

    const sightRes = await pool.query(
      `SELECT sighting_id, source_image_key, clip_idx,
              bbox_x1, bbox_y1, bbox_x2, bbox_y2,
              score, label, distance_m, heading
       FROM pole_sightings_deduped_v7
       WHERE pole_id = $1 ORDER BY score DESC`,
      [poleId],
    );

    return NextResponse.json({
      pole: {
        pole_id: pole.pole_id, lat: pole.lat, lon: pole.lon,
        label: pole.label, confidence: pole.confidence,
        num_sightings: pole.num_sightings, merged_count: pole.merged_count,
      },
      artifacts,
      sightings: sightRes.rows,
      transformer_options,
    });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("expert-v2 next error:", e);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  } finally {
    client.release();
  }
}
