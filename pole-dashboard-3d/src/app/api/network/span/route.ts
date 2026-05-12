import { NextRequest, NextResponse } from "next/server";
import pool from "@/lib/db";
import { getSessionUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// normalise so pole_a < pole_b (UUID lexicographic order) — prevents duplicate reverse pairs
function normalisePair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: NextRequest) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  let body: { pole_a?: string; pole_b?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const { pole_a: rawA, pole_b: rawB } = body;
  if (!rawA || !rawB) return NextResponse.json({ error: "pole_a and pole_b required" }, { status: 400 });
  if (!UUID_RE.test(rawA) || !UUID_RE.test(rawB))
    return NextResponse.json({ error: "pole_a and pole_b must be valid UUIDs" }, { status: 400 });
  if (rawA === rawB) return NextResponse.json({ error: "Cannot span a pole to itself" }, { status: 400 });

  const [pole_a, pole_b] = normalisePair(rawA, rawB);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Validate both poles are accepted
    const check = await client.query(
      `SELECT p.pole_id, p.lat, p.lon
       FROM poles_deduped_v7 p
       WHERE p.pole_id IN ($1::uuid, $2::uuid)
         AND EXISTS (
           SELECT 1 FROM pole_annotations_v7 a
           WHERE a.pole_id = p.pole_id AND a.status = 'accepted'
         )`,
      [pole_a, pole_b],
    );
    if (check.rows.length < 2) {
      await client.query("ROLLBACK");
      return NextResponse.json({ error: "Both poles must be accepted before stitching" }, { status: 400 });
    }

    const byId = Object.fromEntries(check.rows.map((r) => [r.pole_id, r]));
    const distance_m = haversineM(
      byId[pole_a].lat, byId[pole_a].lon,
      byId[pole_b].lat, byId[pole_b].lon,
    );

    const lonA = byId[pole_a].lon;
    const latA = byId[pole_a].lat;
    const lonB = byId[pole_b].lon;
    const latB = byId[pole_b].lat;

    await client.query(
      `INSERT INTO pole_spans_v7 (pole_a, pole_b, labeller_id, distance_m, geom)
       VALUES ($1::uuid, $2::uuid, $3, $4,
               ST_SetSRID(ST_MakeLine(ST_MakePoint($5::float8, $6::float8),
                                      ST_MakePoint($7::float8, $8::float8)), 4326))
       ON CONFLICT (pole_a, pole_b) DO UPDATE
         SET labeller_id = EXCLUDED.labeller_id,
             distance_m  = EXCLUDED.distance_m,
             geom        = EXCLUDED.geom`,
      [pole_a, pole_b, user.id, Math.round(distance_m * 10) / 10, lonA, latA, lonB, latB],
    );

    await client.query("COMMIT");
    return NextResponse.json({ ok: true, distance_m });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("network/span POST error:", e);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  } finally {
    client.release();
  }
}

export async function DELETE(req: NextRequest) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  let delBody: { pole_a?: string; pole_b?: string };
  try {
    delBody = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const { pole_a: rawA, pole_b: rawB } = delBody;
  if (!rawA || !rawB) return NextResponse.json({ error: "pole_a and pole_b required" }, { status: 400 });
  if (!UUID_RE.test(rawA) || !UUID_RE.test(rawB))
    return NextResponse.json({ error: "pole_a and pole_b must be valid UUIDs" }, { status: 400 });

  const [pole_a, pole_b] = normalisePair(rawA, rawB);

  await pool.query(
    `DELETE FROM pole_spans_v7
     WHERE pole_a = $1::uuid AND pole_b = $2::uuid`,
    [pole_a, pole_b],
  );

  return NextResponse.json({ ok: true });
}
