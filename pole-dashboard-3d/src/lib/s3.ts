import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import fs from "fs";
import path from "path";

let _cfg: Record<string, unknown> = {};
try {
  const candidates = [
    path.resolve(process.cwd(), "config.json"),
    path.resolve(process.cwd(), "../config.json"),
    path.resolve(__dirname, "../../../../config.json"),
    "/home/ubuntu/genesis_corrected/FINAL_ML_pipeline/config.json",
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      _cfg = JSON.parse(fs.readFileSync(p, "utf8"));
      break;
    }
  }
} catch { /* defaults */ }

const REGION = process.env.AWS_REGION || "ap-south-1";
const BUCKET = process.env.S3_BUCKET || (_cfg.s3_artifacts_bucket as string) || "pravah-mapping-model-outputs-prod-in";

const s3 = new S3Client({ region: REGION });

async function streamToString(stream: unknown): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream as AsyncIterable<Uint8Array>) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

export async function presignedUrl(key: string, expiresIn = 3600): Promise<string> {
  const cmd = new GetObjectCommand({ Bucket: BUCKET, Key: key });
  return getSignedUrl(s3, cmd, { expiresIn });
}

export async function readJsonObject<T>(key: string): Promise<T | null> {
  try {
    const cmd = new GetObjectCommand({ Bucket: BUCKET, Key: key });
    const out = await s3.send(cmd);
    if (!out.Body) return null;
    const txt = await streamToString(out.Body);
    return JSON.parse(txt) as T;
  } catch {
    return null;
  }
}
