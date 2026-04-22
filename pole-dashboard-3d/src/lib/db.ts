import { Pool } from "pg";
import fs from "fs";
import path from "path";

let cfg: Record<string, unknown> = {};
try {
  const cfgPath = path.resolve(__dirname, "../../../../config.json");
  if (fs.existsSync(cfgPath)) {
    cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  }
} catch { /* fall through to defaults */ }

const sslCaPath = process.env.DB_SSL_CA || (cfg.db_ssl_ca as string) || "/home/ubuntu/certs/global-bundle.pem";
const poolMax = Number(process.env.DB_POOL_MAX) || 60;

const pool = new Pool({
  host: process.env.DB_HOST || (cfg.db_host as string),
  port: Number(process.env.DB_PORT || cfg.db_port) || 5432,
  database: process.env.DB_NAME || (cfg.db_name as string),
  user: process.env.DB_USER || (cfg.db_user as string),
  password: process.env.DB_PASSWORD || (cfg.db_password as string),
  max: poolMax,
  idleTimeoutMillis: 30_000,
  ssl: fs.existsSync(sslCaPath)
    ? { rejectUnauthorized: true, ca: fs.readFileSync(sslCaPath, "utf8") }
    : { rejectUnauthorized: false },
});

export const EXCLUDED_LABELS = (cfg.excluded_labels as string[]) || ["metal street light pole"];

export default pool;
