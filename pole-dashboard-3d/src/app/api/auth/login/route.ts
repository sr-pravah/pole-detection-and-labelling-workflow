import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import pool from "@/lib/db";
import { createSessionToken } from "@/lib/auth";
export const dynamic = "force-dynamic";

async function ensureLabellersV7() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      CREATE TABLE IF NOT EXISTS labellers_v7 (
        labeller_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'labeller',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      INSERT INTO labellers_v7 (labeller_id, display_name, password_hash, role)
      SELECT labeller_id, display_name, password_hash, role
      FROM labellers_v3
      WHERE NOT EXISTS (SELECT 1 FROM labellers_v7)
      ON CONFLICT (labeller_id) DO NOTHING
    `);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

export async function POST(req: NextRequest) {
  const { username, password } = await req.json();
  if (!username || !password) {
    return NextResponse.json({ error: "Missing credentials" }, { status: 400 });
  }

  await ensureLabellersV7();

  const { rows } = await pool.query(
    "SELECT labeller_id, display_name, password_hash, role FROM labellers_v7 WHERE labeller_id = $1",
    [username],
  );
  if (rows.length === 0) {
    return NextResponse.json({ error: "Invalid credentials" }, { status: 401 });
  }

  const user = rows[0] as {
    labeller_id: string;
    display_name: string;
    password_hash: string;
    role: string;
  };
  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    return NextResponse.json({ error: "Invalid credentials" }, { status: 401 });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO labeller_sessions_v7 (labeller_id, login_at) VALUES ($1, NOW())`,
      [user.labeller_id],
    );
    await client.query("COMMIT");
  } catch {
    await client.query("ROLLBACK");
  } finally {
    client.release();
  }

  const payload = {
    id: user.labeller_id,
    name: user.display_name,
    role: user.role,
  };
  const token = createSessionToken(payload);

  const res = NextResponse.json({
    id: user.labeller_id,
    name: user.display_name,
    role: user.role,
  });
  const secureCookie =
    process.env.SESSION_COOKIE_SECURE === "true" ||
    process.env.NEXT_PUBLIC_APP_URL?.startsWith("https://") ||
    false;
  res.cookies.set("session", token, {
    httpOnly: true,
    path: "/",
    maxAge: 60 * 60 * 12,
    sameSite: "lax",
    secure: secureCookie,
  });
  return res;
}
