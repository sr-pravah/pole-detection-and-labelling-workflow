import { NextRequest, NextResponse } from "next/server";
import pool from "@/lib/db";
import { getSessionUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

interface SaveBody {
  pole_id: string;
  status: "accepted" | "rejected";
  pole_type?: "HT" | "LT" | "Dual" | "DTC";
  pole_material?: "Concrete" | "Wooden" | "Steel" | "Aluminum" | "Steel/Aluminum";
  transformer_present?: boolean;
}

export async function POST(req: NextRequest) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.role !== "expert" && user.role !== "admin") return NextResponse.json({ error: "Expert access only" }, { status: 403 });

  const body = (await req.json()) as SaveBody;
  if (!body.pole_id || !body.status) {
    return NextResponse.json({ error: "pole_id and status are required" }, { status: 400 });
  }
  if (!["accepted", "rejected"].includes(body.status)) {
    return NextResponse.json({ error: "invalid status" }, { status: 400 });
  }
  if (body.status === "accepted") {
    if (!body.pole_type) return NextResponse.json({ error: "pole_type is required" }, { status: 400 });
    if (!body.pole_material) return NextResponse.json({ error: "pole_material is required" }, { status: 400 });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const poolCheck = await client.query(
      `SELECT assigned_to FROM expert_review_pool_v7 WHERE pole_id = $1::uuid FOR UPDATE`,
      [body.pole_id],
    );
    if (poolCheck.rows.length === 0) {
      await client.query("ROLLBACK");
      return NextResponse.json({ error: "Pole not in expert review pool" }, { status: 404 });
    }
    if (poolCheck.rows[0].assigned_to !== user.id) {
      await client.query("ROLLBACK");
      return NextResponse.json({ error: "Pole is not assigned to you" }, { status: 409 });
    }

    const txPresent = body.status === "accepted" ? body.pole_type === "DTC" : false;

    await client.query(
      `
      INSERT INTO expert_annotations_v7 (
        pole_id, expert_id, status, pole_type, pole_material, transformer_present, assigned_at
      ) VALUES (
        $1::uuid, $2, $3, $4, $5, $6,
        (SELECT assigned_at FROM expert_review_pool_v7 WHERE pole_id = $1::uuid)
      )
      ON CONFLICT (pole_id, expert_id) DO UPDATE SET
        status = EXCLUDED.status,
        pole_type = EXCLUDED.pole_type,
        pole_material = EXCLUDED.pole_material,
        transformer_present = EXCLUDED.transformer_present,
        version = expert_annotations_v7.version + 1,
        updated_at = NOW()
      `,
      [
        body.pole_id,
        user.id,
        body.status,
        body.status === "accepted" ? body.pole_type ?? null : null,
        body.status === "accepted" ? body.pole_material ?? null : null,
        txPresent,
      ],
    );

    await client.query(
      `UPDATE expert_review_pool_v7
       SET assigned_to = NULL, assigned_at = NULL
       WHERE pole_id = $1::uuid AND assigned_to = $2`,
      [body.pole_id, user.id],
    );

    await client.query("COMMIT");
    return NextResponse.json({ ok: true });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("expert save error:", e);
    return NextResponse.json({ error: "Server error" }, { status: 500 });
  } finally {
    client.release();
  }
}
