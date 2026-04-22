import { NextResponse } from "next/server";
import pool, { EXCLUDED_LABELS } from "@/lib/db";
import { getSessionUser } from "@/lib/auth";
import { presignedUrl, readJsonObject } from "@/lib/s3";
export const dynamic = "force-dynamic";
const ASSIGN_TIMEOUT_MIN = 30;
const SKIP_COOLDOWN_MIN = 30;

function parseClipIdxFromKey(key: string): number | null {
  const m = key.match(/(?:^|[_/-])clip[_-]?(\d+)(?:[_./-]|$)/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function parseHeadingFromClipKey(key: string): number | null {
  const m = key.match(/clip_h(-?\d+)/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function folderOfKey(key: string): string {
  const idx = key.lastIndexOf("/");
  return idx >= 0 ? key.slice(0, idx) : "";
}

function parseCropIndexFromKey(key: string): number | null {
  const m = key.match(/crop[_-]?(\d+)\./i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function sanitizeBBox(bbox: number[] | undefined, clipSize: number | undefined): number[] | null {
  if (!Array.isArray(bbox) || bbox.length !== 4) return null;
  const size = Number.isFinite(clipSize) && (clipSize as number) > 0 ? (clipSize as number) : 1280;
  const clamp = (v: number) => Math.max(0, Math.min(size, v));
  const x1 = clamp(Number(bbox[0]));
  const y1 = clamp(Number(bbox[1]));
  const x2 = clamp(Number(bbox[2]));
  const y2 = clamp(Number(bbox[3]));
  return [x1, y1, x2, y2];
}

function angleDiff(a: number, b: number): number {
  const d = Math.abs(((a - b + 540) % 360) - 180);
  return d;
}

export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const assigned = await client.query(
      `
      UPDATE poles_deduped_v7
      SET assigned_to = $1, assigned_at = NOW()
      WHERE pole_id = (
        SELECT p.pole_id
        FROM poles_deduped_v7 p
        WHERE p.label != ALL($2)
          AND NOT EXISTS (
            SELECT 1 FROM pole_annotations_v7 a
            WHERE a.pole_id = p.pole_id
              AND a.status IN ('accepted', 'rejected')
          )
          AND NOT EXISTS (
            SELECT 1
            FROM pole_annotation_events_v7 e
            WHERE e.pole_id = p.pole_id
              AND e.labeller_id = $1
              AND e.event_type = 'skipped'
              AND e.created_at > NOW() - INTERVAL '${SKIP_COOLDOWN_MIN} minutes'
          )
          AND (
            p.assigned_to IS NULL
            OR p.assigned_to = $1
            OR p.assigned_at < NOW() - INTERVAL '${ASSIGN_TIMEOUT_MIN} minutes'
          )
        ORDER BY p.created_at NULLS LAST, p.pole_id
        LIMIT 1
        FOR UPDATE OF p SKIP LOCKED
      )
      RETURNING pole_id, lat, lon, label, confidence, num_sightings, merged_count
      `,
      [user.id, EXCLUDED_LABELS],
    );

    if (assigned.rows.length === 0) {
      await client.query("COMMIT");
      return NextResponse.json({ pole: null, artifacts: [], sightings: [] });
    }

    const pole = assigned.rows[0];
    const poleId = pole.pole_id;

    await client.query(
      `INSERT INTO pole_annotation_events_v7 (pole_id, labeller_id, event_type, metadata)
       VALUES ($1, $2, 'assigned', $3::jsonb)`,
      [poleId, user.id, JSON.stringify({ source: "next" })],
    );
    await client.query("COMMIT");

    const [artRes, sightRes] = await Promise.all([
      pool.query(
        `
        SELECT artifact_id, artifact_type, s3_key
        FROM pole_artifacts_deduped_v7
        WHERE pole_id = $1
          AND artifact_type IN ('clip', 'crop', 'detections_json')
        ORDER BY s3_key
        `,
        [poleId],
      ),
      pool.query(
        `
        SELECT sighting_id, source_image_key, clip_idx,
               bbox_x1, bbox_y1, bbox_x2, bbox_y2,
               score, label, distance_m, heading
        FROM pole_sightings_deduped_v7
        WHERE pole_id = $1
        ORDER BY score DESC
        `,
        [poleId],
      ),
    ]);

    const artifacts = await Promise.all(
      artRes.rows
        .filter((a: { artifact_type: string }) => a.artifact_type !== "detections_json")
        .map(async (a: { artifact_id: string; artifact_type: string; s3_key: string }) => ({
        artifact_id: a.artifact_id,
        type: a.artifact_type,
        key: a.s3_key,
        clip_idx: parseClipIdxFromKey(a.s3_key),
        url: await presignedUrl(a.s3_key, 3600),
        })),
    );

    const clipArtifacts = artifacts.filter((a) => a.type === "clip");
    const cropArtifacts = artifacts.filter((a) => a.type === "crop");
    const detectionJsonKeys = artRes.rows
      .filter((a: { artifact_type: string }) => a.artifact_type === "detections_json")
      .map((a: { s3_key: string }) => a.s3_key);

    type JsonDet = {
      clip_heading?: number;
      clip_idx?: number;
      clip_bbox?: number[];
      pano_bbox?: number[];
      score?: number;
      is_this_pole?: boolean;
    };
    type JsonDoc = { detections?: JsonDet[]; clip_size?: number };
    const transformer_options: Array<{
      id: string;
      crop_key: string | null;
      crop_url: string | null;
      clip_key: string;
      clip_url: string;
      clip_idx: number | null;
      clip_bbox: number[] | null;
      pano_bbox: number[] | null;
      score: number | null;
      clip_size: number | null;
    }> = [];

    for (const k of detectionJsonKeys) {
      const folder = folderOfKey(k);
      const folderClips = clipArtifacts.filter((c) => folderOfKey(c.key) === folder);
      const folderCrops = cropArtifacts
        .filter((c) => folderOfKey(c.key) === folder)
        .sort((a, b) => (parseCropIndexFromKey(a.key) || 0) - (parseCropIndexFromKey(b.key) || 0));
      const doc = await readJsonObject<JsonDoc>(k);
      const rawDets = doc?.detections || [];
      const flagged = rawDets.filter((d) => d.is_this_pole === true);
      const dets = flagged.length > 0 ? flagged : rawDets;
      for (let i = 0; i < dets.length; i += 1) {
        const d = dets[i];
        let matchedClip = folderClips.find((c) => c.clip_idx !== null && d.clip_idx !== undefined && c.clip_idx === d.clip_idx) || null;
        if (!matchedClip && d.clip_heading !== undefined) {
          const withHeading = folderClips
            .map((c) => ({ c, h: parseHeadingFromClipKey(c.key) }))
            .filter((x) => x.h !== null) as Array<{ c: typeof clipArtifacts[number]; h: number }>;
          if (withHeading.length > 0) {
            withHeading.sort((a, b) => angleDiff(a.h, d.clip_heading as number) - angleDiff(b.h, d.clip_heading as number));
            matchedClip = withHeading[0].c;
          }
        }
        if (!matchedClip) continue;
        const crop = folderCrops[i] || null;
        if (!crop) continue;
        const clipSize = typeof doc?.clip_size === "number" ? doc.clip_size : 1280;
        transformer_options.push({
          id: `${k}#${i}`,
          crop_key: crop.key,
          crop_url: crop.url,
          clip_key: matchedClip.key,
          clip_url: matchedClip.url,
          clip_idx: matchedClip.clip_idx,
          clip_bbox: sanitizeBBox(d.clip_bbox, clipSize),
          pano_bbox: Array.isArray(d.pano_bbox) ? d.pano_bbox : null,
          score: typeof d.score === "number" ? d.score : null,
          clip_size: clipSize,
        });
      }
    }

    return NextResponse.json({
      pole: {
        pole_id: pole.pole_id,
        lat: pole.lat,
        lon: pole.lon,
        label: pole.label,
        confidence: pole.confidence,
        num_sightings: pole.num_sightings,
        merged_count: pole.merged_count,
      },
      artifacts,
      sightings: sightRes.rows,
      transformer_options,
    });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("annotations next error:", e);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  } finally {
    client.release();
  }
}
