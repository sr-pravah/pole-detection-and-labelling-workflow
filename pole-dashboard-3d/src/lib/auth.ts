import { cookies } from "next/headers";
import crypto from "crypto";

export interface SessionUser {
  id: string;
  name: string;
  role: string;
}

// Must be stable across requests/workers, otherwise signed cookies become invalid.
const SESSION_SECRET =
  process.env.SESSION_SECRET ||
  process.env.DB_PASSWORD ||
  "local-dev-insecure-session-secret-change-me";

function sign(payloadB64: string): string {
  return crypto.createHmac("sha256", SESSION_SECRET).update(payloadB64).digest("hex");
}

export function createSessionToken(user: SessionUser): string {
  const payloadB64 = Buffer.from(JSON.stringify(user)).toString("base64url");
  const sig = sign(payloadB64);
  return `${payloadB64}.${sig}`;
}

export async function getSessionUser(): Promise<SessionUser | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get("session")?.value;
  if (!token) return null;
  try {
    const [payloadB64, sig] = token.split(".");
    if (!payloadB64 || !sig) return null;
    const expected = sign(payloadB64);
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString()) as SessionUser;
    if (!parsed?.id || !parsed?.name || !parsed?.role) return null;
    return parsed;
  } catch {
    return null;
  }
}
