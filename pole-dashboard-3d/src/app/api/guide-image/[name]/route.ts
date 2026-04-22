import { NextResponse } from "next/server";
import fs from "fs/promises";
import path from "path";

export const dynamic = "force-dynamic";

const GUIDE_DIR = "/home/ubuntu/poles-guide";

const GUIDE_MAP: Record<string, string> = {
  ht: "HT-poles.png",
  lt: "LT-poles.png",
  dual: "dual-poles.png",
  dtc: "DTC.png",
  material: "pole-material.png",
};

export async function GET(
  _req: Request,
  context: { params: Promise<{ name: string }> },
) {
  try {
    const { name } = await context.params;
    const key = (name || "").toLowerCase();
    const filename = GUIDE_MAP[key];
    if (!filename) {
      return NextResponse.json({ error: "Guide image not found" }, { status: 404 });
    }
    const filePath = path.join(GUIDE_DIR, filename);
    const content = await fs.readFile(filePath);
    return new NextResponse(content, {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=3600",
      },
    });
  } catch (e) {
    console.error("guide-image error:", e);
    return NextResponse.json({ error: "Unable to read guide image" }, { status: 500 });
  }
}
