import { NextRequest, NextResponse } from "next/server";
import pool from "@/lib/db";
import { presignedUrl } from "@/lib/s3";
import { getSessionUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const pole_id = req.nextUrl.searchParams.get("pole_id");
  if (!pole_id) return NextResponse.json({ error: "pole_id required" }, { status: 400 });

  // Fetch all clip images for this pole, ordered by heading
  const { rows } = await pool.query(`
    SELECT a.s3_key, a.s3_bucket,
           -- extract heading from key e.g. clip_h270.jpg -> 270
           regexp_replace(a.s3_key, '.*clip_h([0-9]+)\\.jpg$', '\\1')::int AS heading
    FROM pole_artifacts_deduped_v7 a
    WHERE a.pole_id = $1::uuid
      AND a.artifact_type = 'clip'
    ORDER BY heading
  `, [pole_id]);

  if (rows.length === 0) {
    return NextResponse.json({ clips: [] });
  }

  // Generate pre-signed URLs in parallel (1 hr expiry)
  const clips = await Promise.all(
    rows.map(async (r) => ({
      heading: r.heading,
      url: await presignedUrl(r.s3_key, 3600),
    }))
  );

  return NextResponse.json({ clips });
}
