import { NextResponse } from "next/server";
import pool from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const { rows } = await pool.query(
    `SELECT pole_id, lat, lon, confidence, label, label_class,
            num_sightings, merged_count, distance_m, created_at
     FROM poles_deduped_v7
     WHERE NOT EXISTS (
       SELECT 1
       FROM pole_annotations_v7 a
       WHERE a.pole_id = poles_deduped_v7.pole_id
         AND a.status = 'rejected'
     )
     ORDER BY confidence DESC`,
  );

  const geojson = {
    type: "FeatureCollection" as const,
    features: rows.map((r: Record<string, unknown>) => ({
      type: "Feature" as const,
      geometry: { type: "Point" as const, coordinates: [r.lon, r.lat] },
      properties: {
        pole_id: r.pole_id,
        confidence: r.confidence,
        label: r.label,
        label_class: r.label_class,
        num_sightings: r.num_sightings,
        merged_count: r.merged_count,
        distance_m: r.distance_m,
      },
    })),
  };

  return NextResponse.json(geojson);
}
