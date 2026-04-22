import { NextRequest, NextResponse } from "next/server";
import pool from "@/lib/db";
import { getSessionUser } from "@/lib/auth";
export const dynamic = "force-dynamic";

interface SaveBody {
  pole_id: string;
  status: "accepted" | "rejected";
  pole_type?: "HT" | "LT" | "Dual" | "DTC";
  pole_material?: "Concrete" | "Wooden" | "Steel" | "Aluminum";
  crossarm_present?: boolean;
  ht_pattern?: "ht_3_phase" | "ht_double_circuit_3_phase";
  lt_pattern?: "lt_bundle_no_crossarm";
  dual_pattern?: "dual_ht_lt_3_phase";
  transformer_present?: boolean;
  transformer_reference_images?: string[];
  transformer_references?: Array<{
    crop_key?: string | null;
    clip_key: string;
    clip_bbox?: number[] | null;
    pano_bbox?: number[] | null;
    score?: number | null;
    clip_size?: number | null;
  }>;
  pole_type_reference_images?: string[];
  material_reference_images?: string[];
  pole_type_references?: Array<{
    crop_key?: string | null;
    clip_key: string;
    clip_bbox?: number[] | null;
    pano_bbox?: number[] | null;
    score?: number | null;
    clip_size?: number | null;
  }>;
  material_references?: Array<{
    crop_key?: string | null;
    clip_key: string;
    clip_bbox?: number[] | null;
    pano_bbox?: number[] | null;
    score?: number | null;
    clip_size?: number | null;
  }>;
  notes?: string;
}

function hasPairRefs(
  refs:
    | Array<{
        crop_key?: string | null;
        clip_key: string;
      }>
    | undefined,
): boolean {
  return Array.isArray(refs)
    && refs.length > 0
    && refs.every((r) => typeof r.clip_key === "string" && r.clip_key.length > 0 && typeof r.crop_key === "string" && r.crop_key.length > 0);
}

function validateAccepted(payload: SaveBody): string | null {
  if (!payload.pole_type) return "pole_type is required";
  if (!payload.pole_material) return "pole_material is required";
  if (typeof payload.transformer_present !== "boolean") return "transformer_present is required";
  if (!hasPairRefs(payload.pole_type_references)) {
    return "select at least one pole type evidence pair (crop + clip)";
  }
  if (!hasPairRefs(payload.material_references)) {
    return "select at least one material evidence pair (crop + clip)";
  }
  if (payload.transformer_present && !hasPairRefs(payload.transformer_references)) {
    return "select at least one transformer evidence pair (crop + clip)";
  }
  return null;
}

function normalizeKeys(keys: string[] | undefined): string[] {
  return Array.isArray(keys) ? [...new Set(keys.filter(Boolean))] : [];
}

function nullIfEmpty<T extends string>(value: T | undefined): T | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  return v.length > 0 ? (v as T) : null;
}

export async function POST(req: NextRequest) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const body = (await req.json()) as SaveBody;
  if (!body.pole_id || !body.status) {
    return NextResponse.json({ error: "pole_id and status are required" }, { status: 400 });
  }
  if (!["accepted", "rejected"].includes(body.status)) {
    return NextResponse.json({ error: "invalid status" }, { status: 400 });
  }
  if (body.status === "accepted") {
    const err = validateAccepted(body);
    if (err) return NextResponse.json({ error: err }, { status: 400 });
  }

  const txRefsObj = Array.isArray(body.transformer_references)
    ? body.transformer_references.filter((r) => r && typeof r.clip_key === "string" && r.clip_key.length > 0)
    : [];
  const typeRefsObj = Array.isArray(body.pole_type_references)
    ? body.pole_type_references.filter((r) => r && typeof r.clip_key === "string" && r.clip_key.length > 0)
    : [];
  const materialRefsObj = Array.isArray(body.material_references)
    ? body.material_references.filter((r) => r && typeof r.clip_key === "string" && r.clip_key.length > 0)
    : [];
  const txRefs = txRefsObj.length > 0
    ? [...new Set(txRefsObj.map((r) => r.clip_key))]
    : normalizeKeys(body.transformer_reference_images);
  const typeRefs = typeRefsObj.length > 0
    ? [...new Set(typeRefsObj.map((r) => r.clip_key))]
    : normalizeKeys(body.pole_type_reference_images);
  const materialRefs = materialRefsObj.length > 0
    ? [...new Set(materialRefsObj.map((r) => r.clip_key))]
    : normalizeKeys(body.material_reference_images);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const assignRes = await client.query(
      `SELECT assigned_to
       FROM poles_deduped_v7
       WHERE pole_id = $1::uuid
       FOR UPDATE`,
      [body.pole_id],
    );
    if (assignRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return NextResponse.json({ error: "Pole not found" }, { status: 404 });
    }
    if (assignRes.rows[0].assigned_to !== user.id) {
      await client.query("ROLLBACK");
      return NextResponse.json({ error: "Pole is not assigned to you" }, { status: 409 });
    }

    const finalizedByOther = await client.query(
      `SELECT 1
       FROM pole_annotations_v7
       WHERE pole_id = $1::uuid
         AND status IN ('accepted', 'rejected')
         AND labeller_id <> $2
       LIMIT 1`,
      [body.pole_id, user.id],
    );
    if (finalizedByOther.rows.length > 0) {
      await client.query("ROLLBACK");
      return NextResponse.json({ error: "Pole already finalized by another labeller" }, { status: 409 });
    }

    const evidenceKeys = body.status === "accepted"
      ? [...new Set([
        ...txRefs,
        ...typeRefs,
        ...materialRefs,
        ...txRefsObj.map((r) => r.crop_key || "").filter(Boolean) as string[],
        ...typeRefsObj.map((r) => r.crop_key || "").filter(Boolean) as string[],
        ...materialRefsObj.map((r) => r.crop_key || "").filter(Boolean) as string[],
      ])]
      : [];
    if (evidenceKeys.length > 0) {
      const evRes = await client.query(
        `SELECT COUNT(DISTINCT s3_key) AS c
         FROM pole_artifacts_deduped_v7
         WHERE pole_id = $1::uuid
           AND artifact_type IN ('clip', 'crop')
           AND s3_key = ANY($2::text[])`,
        [body.pole_id, evidenceKeys],
      );
      const validCount = Number(evRes.rows[0]?.c || 0);
      if (validCount !== evidenceKeys.length) {
        await client.query("ROLLBACK");
        return NextResponse.json({ error: "One or more reference images are invalid for this pole" }, { status: 400 });
      }
    }

    const upsert = await client.query(
      `
      INSERT INTO pole_annotations_v7 (
        pole_id, labeller_id, status,
        pole_type, pole_material, crossarm_present,
        ht_pattern, lt_pattern, dual_pattern,
        transformer_present, transformer_reference_images,
        notes, assigned_at
      ) VALUES (
        $1::uuid, $2, $3,
        $4, $5, $6,
        $7, $8, $9,
        $10, $11::text[],
        $12,
        (SELECT assigned_at FROM poles_deduped_v7 WHERE pole_id = $1::uuid)
      )
      ON CONFLICT (pole_id, labeller_id) DO UPDATE SET
        status = EXCLUDED.status,
        pole_type = EXCLUDED.pole_type,
        pole_material = EXCLUDED.pole_material,
        crossarm_present = EXCLUDED.crossarm_present,
        ht_pattern = EXCLUDED.ht_pattern,
        lt_pattern = EXCLUDED.lt_pattern,
        dual_pattern = EXCLUDED.dual_pattern,
        transformer_present = EXCLUDED.transformer_present,
        transformer_reference_images = EXCLUDED.transformer_reference_images,
        notes = EXCLUDED.notes,
        version = pole_annotations_v7.version + 1,
        updated_at = NOW()
      RETURNING version
      `,
      [
        body.pole_id,
        user.id,
        body.status,
        body.status === "accepted" ? body.pole_type ?? null : null,
        body.status === "accepted" ? body.pole_material ?? null : null,
        body.status === "accepted" ? body.crossarm_present ?? null : null,
        body.status === "accepted" ? nullIfEmpty(body.ht_pattern) : null,
        body.status === "accepted" ? nullIfEmpty(body.lt_pattern) : null,
        body.status === "accepted" ? nullIfEmpty(body.dual_pattern) : null,
        body.status === "accepted" ? body.transformer_present ?? false : false,
        body.status === "accepted" ? txRefs : [],
        body.notes?.trim() || null,
      ],
    );
    const version = Number(upsert.rows[0].version);

    await client.query(
      `DELETE FROM pole_annotation_evidence_v7
       WHERE pole_id = $1::uuid AND labeller_id = $2 AND annotation_version = $3`,
      [body.pole_id, user.id, version],
    );
    if (body.status === "accepted") {
      for (const ref of txRefsObj) {
        await client.query(
          `INSERT INTO pole_annotation_evidence_v7
             (pole_id, labeller_id, annotation_version, artifact_key, evidence_for, evidence_metadata)
           VALUES ($1::uuid, $2, $3, $4, 'transformer', $5::jsonb)
           ON CONFLICT DO NOTHING`,
          [
            body.pole_id,
            user.id,
            version,
            ref.crop_key || ref.clip_key,
            JSON.stringify({
              crop_key: ref.crop_key || null,
              clip_key: ref.clip_key,
              clip_bbox: ref.clip_bbox || null,
              pano_bbox: ref.pano_bbox || null,
              score: ref.score ?? null,
              clip_size: ref.clip_size ?? null,
            }),
          ],
        );
      }
      for (const ref of typeRefsObj) {
        await client.query(
          `INSERT INTO pole_annotation_evidence_v7
             (pole_id, labeller_id, annotation_version, artifact_key, evidence_for, evidence_metadata)
           VALUES ($1::uuid, $2, $3, $4, 'pole_type', $5::jsonb)
           ON CONFLICT DO NOTHING`,
          [
            body.pole_id,
            user.id,
            version,
            ref.crop_key || ref.clip_key,
            JSON.stringify({
              crop_key: ref.crop_key || null,
              clip_key: ref.clip_key,
              clip_bbox: ref.clip_bbox || null,
              pano_bbox: ref.pano_bbox || null,
              score: ref.score ?? null,
              clip_size: ref.clip_size ?? null,
            }),
          ],
        );
      }
      for (const ref of materialRefsObj) {
        await client.query(
          `INSERT INTO pole_annotation_evidence_v7
             (pole_id, labeller_id, annotation_version, artifact_key, evidence_for, evidence_metadata)
           VALUES ($1::uuid, $2, $3, $4, 'material', $5::jsonb)
           ON CONFLICT DO NOTHING`,
          [
            body.pole_id,
            user.id,
            version,
            ref.crop_key || ref.clip_key,
            JSON.stringify({
              crop_key: ref.crop_key || null,
              clip_key: ref.clip_key,
              clip_bbox: ref.clip_bbox || null,
              pano_bbox: ref.pano_bbox || null,
              score: ref.score ?? null,
              clip_size: ref.clip_size ?? null,
            }),
          ],
        );
      }
    }

    await client.query(
      `INSERT INTO pole_annotation_events_v7 (pole_id, labeller_id, event_type, metadata)
       VALUES ($1::uuid, $2, $3, $4::jsonb)`,
      [
        body.pole_id,
        user.id,
        body.status === "rejected" ? "rejected" : "saved",
        JSON.stringify({
          version,
          status: body.status,
          wrong_detection: body.status === "rejected",
          transformer_refs: txRefs.length,
          pole_type_refs: typeRefs.length,
          material_refs: materialRefs.length,
        }),
      ],
    );

    await client.query(
      `UPDATE poles_deduped_v7
       SET assigned_to = NULL, assigned_at = NULL
       WHERE pole_id = $1::uuid AND assigned_to = $2`,
      [body.pole_id, user.id],
    );

    await client.query("COMMIT");
    return NextResponse.json({ ok: true, version });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("annotations save error:", e);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  } finally {
    client.release();
  }
}
