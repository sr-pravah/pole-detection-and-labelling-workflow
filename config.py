"""
Shared configuration for the V7 pole detection pipeline.
All DB credentials, S3 buckets, and common constants in one place.

Usage (Python):
    from config import DB_CONFIG, S3_ARTIFACTS_BUCKET, S3_PANOS_BUCKET, S3_PREFIX

Usage (TypeScript):
    Reads from the same values via environment variables or config.json
"""
import os
import json

_CONFIG_DIR = os.path.dirname(os.path.abspath(__file__))
_CONFIG_FILE = os.path.join(_CONFIG_DIR, "config.json")

def _load_json_config():
    if os.path.exists(_CONFIG_FILE):
        with open(_CONFIG_FILE) as f:
            return json.load(f)
    return {}

_json = _load_json_config()

# ---------------------------------------------------------------------------
# Database
# ---------------------------------------------------------------------------
DB_HOST     = os.environ.get("DB_HOST")     or _json.get("db_host")     or "poles.cxom60eaapmu.ap-south-1.rds.amazonaws.com"
DB_PORT     = int(os.environ.get("DB_PORT") or _json.get("db_port")     or 5432)
DB_NAME     = os.environ.get("DB_NAME")     or _json.get("db_name")     or "postgres"
DB_USER     = os.environ.get("DB_USER")     or _json.get("db_user")     or "postgres"
DB_PASSWORD = os.environ.get("DB_PASSWORD") or _json.get("db_password") or "pravah2026"
DB_SSL_CA   = os.environ.get("DB_SSL_CA")   or _json.get("db_ssl_ca")   or "/home/ubuntu/certs/global-bundle.pem"

DB_CONFIG = dict(
    host=DB_HOST,
    port=DB_PORT,
    dbname=DB_NAME,
    user=DB_USER,
    password=DB_PASSWORD,
)

def db_ssl_opts():
    if os.path.exists(DB_SSL_CA):
        return {"sslmode": "verify-full", "sslrootcert": DB_SSL_CA}
    return {"sslmode": "require"}

def get_db_config():
    """Full psycopg2 connection kwargs including SSL."""
    cfg = dict(DB_CONFIG)
    cfg.update(db_ssl_opts())
    return cfg

# ---------------------------------------------------------------------------
# S3 Buckets
# ---------------------------------------------------------------------------
S3_ARTIFACTS_BUCKET = os.environ.get("S3_ARTIFACTS_BUCKET") or _json.get("s3_artifacts_bucket") or "pravah-mapping-model-outputs-prod-in"
S3_PANOS_BUCKET     = os.environ.get("S3_PANOS_BUCKET")     or _json.get("s3_panos_bucket")     or "pravah-measurementlabs-mapping-prod-in"
S3_PREFIX           = os.environ.get("S3_PREFIX")            or _json.get("s3_prefix")            or "POLE_Detections_V7/"
S3_TRAIN_PREFIX     = os.environ.get("S3_TRAIN_PREFIX")      or _json.get("s3_train_prefix")      or "POLE_Train_V7/"

# ---------------------------------------------------------------------------
# Pipeline defaults
# ---------------------------------------------------------------------------
CLIP_SIZE       = int(os.environ.get("CLIP_SIZE")       or _json.get("clip_size")       or 1280)
DEFAULT_FOV     = float(os.environ.get("DEFAULT_FOV")   or _json.get("default_fov")     or 50.0)
HEADING_STEP    = float(os.environ.get("HEADING_STEP")  or _json.get("heading_step")    or 30.0)
EXCLUDED_LABELS = _json.get("excluded_labels") or ["metal street light pole"]
