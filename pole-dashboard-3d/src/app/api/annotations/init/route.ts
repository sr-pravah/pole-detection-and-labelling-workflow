import { NextResponse } from "next/server";
import pool from "@/lib/db";
import { getSessionUser } from "@/lib/auth";
import { ensureAnnotationSchema } from "@/lib/annotationsSchema";

export const dynamic = "force-dynamic";

let schemaReady = false;

export async function POST() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  if (schemaReady) return NextResponse.json({ ok: true });

  const client = await pool.connect();
  try {
    const check = await client.query(
      `SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'pole_annotations_v7')`
    );
    if (check.rows[0].exists) {
      schemaReady = true;
      return NextResponse.json({ ok: true });
    }

    await client.query("BEGIN");
    await ensureAnnotationSchema(client);
    await client.query("COMMIT");
    schemaReady = true;
    return NextResponse.json({ ok: true });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("annotations init error:", e);
    return NextResponse.json({ error: "Failed to initialize schema" }, { status: 500 });
  } finally {
    client.release();
  }
}
