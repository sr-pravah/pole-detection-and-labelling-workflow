import { NextResponse } from "next/server";
import pool from "@/lib/db";
import { getSessionUser } from "@/lib/auth";
import { ensureAnnotationSchema } from "@/lib/annotationsSchema";

export const dynamic = "force-dynamic";

export async function POST() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await ensureAnnotationSchema(client);
    await client.query("COMMIT");
    return NextResponse.json({ ok: true });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error("annotations init error:", e);
    return NextResponse.json({ error: "Failed to initialize schema" }, { status: 500 });
  } finally {
    client.release();
  }
}
