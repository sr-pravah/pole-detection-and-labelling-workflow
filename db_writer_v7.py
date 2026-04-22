"""
Database writer V7 for pole detection results.

Tables:
    pole_detections_raw_v7   - one row per unique pole (deduped)
    pole_sightings_v7        - one row per detection sighting
    pole_artifacts_v7        - S3 paths for all outputs
"""
from __future__ import annotations
import os, uuid
from typing import Dict, List, Optional
import psycopg2

from config import S3_ARTIFACTS_BUCKET as S3_BUCKET, S3_PREFIX, get_db_config

def get_connection(db_config: Optional[Dict] = None):
    return psycopg2.connect(**(db_config or get_db_config()))

def ensure_schema(conn):
    cur = conn.cursor()
    cur.execute("CREATE EXTENSION IF NOT EXISTS postgis")
    cur.execute("""CREATE TABLE IF NOT EXISTS pole_detections_raw_v7 (
        pole_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        lat DOUBLE PRECISION NOT NULL, lon DOUBLE PRECISION NOT NULL,
        geom geometry(Point, 4326) NOT NULL,
        confidence DOUBLE PRECISION, label TEXT, distance_m DOUBLE PRECISION,
        num_sightings INTEGER DEFAULT 0, s3_folder TEXT,
        created_at TIMESTAMPTZ DEFAULT now())""")
    cur.execute("CREATE INDEX IF NOT EXISTS pole_det_v7_geom_gix ON pole_detections_raw_v7 USING GIST (geom)")
    cur.execute("""CREATE TABLE IF NOT EXISTS pole_sightings_v7 (
        sighting_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        pole_id UUID NOT NULL REFERENCES pole_detections_raw_v7(pole_id),
        source_image_key TEXT NOT NULL, pano_idx INTEGER, clip_idx INTEGER,
        heading DOUBLE PRECISION, pitch DOUBLE PRECISION, fov DOUBLE PRECISION,
        bbox_x1 DOUBLE PRECISION, bbox_y1 DOUBLE PRECISION,
        bbox_x2 DOUBLE PRECISION, bbox_y2 DOUBLE PRECISION,
        pixel_x DOUBLE PRECISION, pixel_y DOUBLE PRECISION,
        score DOUBLE PRECISION, label TEXT, aspect_ratio DOUBLE PRECISION,
        bearing DOUBLE PRECISION, distance_m DOUBLE PRECISION,
        lat DOUBLE PRECISION, lon DOUBLE PRECISION,
        geom geometry(Point, 4326), created_at TIMESTAMPTZ DEFAULT now())""")
    cur.execute("CREATE INDEX IF NOT EXISTS pole_sight_v7_pole_idx ON pole_sightings_v7 (pole_id)")
    cur.execute("CREATE INDEX IF NOT EXISTS pole_sight_v7_src_idx ON pole_sightings_v7 (source_image_key)")
    cur.execute("""CREATE TABLE IF NOT EXISTS pole_artifacts_v7 (
        artifact_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        pole_id UUID NOT NULL REFERENCES pole_detections_raw_v7(pole_id),
        sighting_id UUID REFERENCES pole_sightings_v7(sighting_id),
        artifact_type TEXT NOT NULL, s3_bucket TEXT NOT NULL, s3_key TEXT NOT NULL,
        s3_uri TEXT GENERATED ALWAYS AS ('s3://' || s3_bucket || '/' || s3_key) STORED,
        created_at TIMESTAMPTZ DEFAULT now())""")
    cur.execute("CREATE INDEX IF NOT EXISTS pole_art_v7_pole_idx ON pole_artifacts_v7 (pole_id)")
    cur.execute("""DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pole_art_v7_unique_key')
        THEN ALTER TABLE pole_artifacts_v7
             ADD CONSTRAINT pole_art_v7_unique_key UNIQUE (pole_id, artifact_type, s3_key);
        END IF;
    END $$""")
    conn.commit()
    print("  DB schema ensured (pole_detections_raw_v7, pole_sightings_v7, pole_artifacts_v7)")

def write_poles_to_db(poles: List[Dict], conn, bucket: str = S3_BUCKET, prefix: str = S3_PREFIX) -> List[str]:
    if not poles:
        return []
    inserted, total_s, skipped = [], 0, 0
    cur = conn.cursor()
    for pole in poles:
        pid = str(pole.get("pole_id") or uuid.uuid4())
        cur.execute("""INSERT INTO pole_detections_raw_v7
            (pole_id, lat, lon, geom, confidence, label, distance_m, num_sightings, s3_folder)
            VALUES (%s,%s,%s,ST_SetSRID(ST_MakePoint(%s,%s),4326),%s,%s,%s,%s,%s)
            ON CONFLICT (pole_id) DO NOTHING
            RETURNING pole_id""",
            (pid, pole["lat"], pole["lon"], pole["lon"], pole["lat"],
             pole.get("confidence"), pole.get("label"), pole.get("distance_m"),
             pole.get("num_sightings"), f"s3://{bucket}/{prefix}{pid}/"))
        row = cur.fetchone()
        if row is None:
            skipped += 1
            continue
        inserted.append(pid)
        for s in pole.get("sightings", []):
            sid = str(uuid.uuid4())
            box = s.get("box", [0,0,0,0])
            if not isinstance(box, list) or len(box) < 4:
                box = [s.get("bbox_x1",0), s.get("bbox_y1",0), s.get("bbox_x2",0), s.get("bbox_y2",0)]
            sl, sn = s.get("lat"), s.get("lon")
            hg = sl is not None and sn is not None
            cur.execute("""INSERT INTO pole_sightings_v7
                (sighting_id,pole_id,source_image_key,pano_idx,clip_idx,heading,pitch,fov,
                 bbox_x1,bbox_y1,bbox_x2,bbox_y2,pixel_x,pixel_y,score,label,
                 aspect_ratio,bearing,distance_m,lat,lon,geom)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,
                 CASE WHEN %s THEN ST_SetSRID(ST_MakePoint(%s,%s),4326) ELSE NULL END)""",
                (sid, pid, s.get("source_image_key",""),
                 s.get("pano_idx"), s.get("clip_idx"), s.get("heading"), s.get("pitch"), s.get("fov"),
                 box[0], box[1], box[2], box[3],
                 s.get("pixel_x"), s.get("pixel_y"), s.get("score"), s.get("label"),
                 s.get("aspect_ratio"), s.get("bearing"), s.get("distance_m"),
                 sl, sn, hg, sn, sl))
            total_s += 1
    conn.commit()
    if skipped:
        print(f"  DB: wrote {len(inserted)} poles, {total_s} sightings to V7 ({skipped} duplicate poles skipped)")
    else:
        print(f"  DB: wrote {len(inserted)} poles, {total_s} sightings to V7")
    return inserted

def record_artifact(cur, pole_id, artifact_type, s3_key, bucket=S3_BUCKET, sighting_id=None):
    cur.execute("""INSERT INTO pole_artifacts_v7 (artifact_id,pole_id,sighting_id,artifact_type,s3_bucket,s3_key)
        VALUES (%s,%s,%s,%s,%s,%s)
        ON CONFLICT (pole_id, artifact_type, s3_key) DO NOTHING""",
        (str(uuid.uuid4()), pole_id, sighting_id, artifact_type, bucket, s3_key))
