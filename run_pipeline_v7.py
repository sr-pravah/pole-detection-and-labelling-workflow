#!/usr/bin/env python3
"""
Pole Detection Pipeline V7
===========================
Production-grade pipeline.

Input:  --kml FILE or --polygon WKT or --bbox MIN_LON MIN_LAT MAX_LON MAX_LAT
Flow:   Fetch images from S3 inside polygon -> detect on image 1 only,
        use image 2 for heading offset -> triangulate GPS -> dedup -> write DB + S3
Output: pole_detections_raw_v7, pole_sightings_v7, pole_artifacts_v7
        S3: POLE_Detections_V7/{pole_id}/ (pole-wise folders)

Usage:
    python run_pipeline_v7.py --kml area.kml --limit 5
    python run_pipeline_v7.py --bbox 82.977 25.319 82.980 25.321 --limit 5
"""
from __future__ import annotations
import argparse, sys, time, traceback
from pathlib import Path
from typing import Dict, List, Tuple
import boto3

sys.path.insert(0, str(Path(__file__).resolve().parent))
from predictor_v3 import GenesisPoleDetectorV3
import db_writer_v7 as db
import output_v7 as out
from config import S3_PANOS_BUCKET as SOURCE_BUCKET


def list_jpg_keys_from_polygon(polygon_wkt: str) -> List[str]:
    import psycopg2
    conn = psycopg2.connect(**db._db_config_from_env())
    cur = conn.cursor()
    cur.execute("""
        SELECT s3_key FROM s3_image_index
        WHERE geom IS NOT NULL
          AND ST_Within(geom, ST_GeomFromText(%s, 4326))
        ORDER BY s3_key
    """, (polygon_wkt,))
    rows = cur.fetchall()
    conn.close()
    return [r[0] for r in rows if r[0] and r[0].lower().endswith((".jpg", ".jpeg"))]


def bbox_to_wkt(min_lon, min_lat, max_lon, max_lat) -> str:
    return (f"POLYGON(({min_lon} {min_lat},{max_lon} {min_lat},"
            f"{max_lon} {max_lat},{min_lon} {max_lat},{min_lon} {min_lat}))")


def kml_to_wkt(kml_path: str) -> str:
    """Extract the first polygon/linestring from a KML file and return as WKT polygon."""
    import xml.etree.ElementTree as ET

    tree = ET.parse(kml_path)
    root = tree.getroot()

    ns = ""
    if root.tag.startswith("{"):
        ns = root.tag.split("}")[0] + "}"

    for coords_el in root.iter(f"{ns}coordinates"):
        raw = coords_el.text.strip()
        points = []
        for pt in raw.split():
            parts = pt.strip().split(",")
            if len(parts) >= 2:
                lon, lat = float(parts[0]), float(parts[1])
                points.append((lon, lat))
        if len(points) < 3:
            continue
        if points[0] != points[-1]:
            points.append(points[0])
        ring = ",".join(f"{lon} {lat}" for lon, lat in points)
        return f"POLYGON(({ring}))"

    for coords_el in root.iter(f"{ns}coordinates"):
        raw = coords_el.text.strip()
        lons, lats = [], []
        for pt in raw.split():
            parts = pt.strip().split(",")
            if len(parts) >= 2:
                lons.append(float(parts[0]))
                lats.append(float(parts[1]))
        if lons:
            return bbox_to_wkt(min(lons), min(lats), max(lons), max(lats))

    raise ValueError(f"No coordinates found in KML: {kml_path}")


def download(s3, bucket, key, local):
    from PIL import Image
    try:
        s3.download_file(bucket, key, local)
        Image.open(local).verify()
        return True
    except Exception as e:
        print(f"    Download failed {key}: {e}")
        return False


def process_pair(
    detector: GenesisPoleDetectorV3,
    s3_client,
    key1: str, key2: str,
    pair_idx: int,
    temp_dir: str,
    db_conn,
) -> List[Dict]:
    """Detect on image 1, use image 2 for heading. Returns list of pole dicts."""
    local1 = str(Path(temp_dir) / f"img1_{Path(key1).name}")
    local2 = str(Path(temp_dir) / f"img2_{Path(key2).name}")

    if not download(s3_client, SOURCE_BUCKET, key1, local1):
        return []
    if not download(s3_client, SOURCE_BUCKET, key2, local2):
        return []

    try:
        result = detector.predict(
            local1, local2,
            source_image_keys={0: key1, 1: key2},
        )
        poles = result["poles"]
        if not poles:
            return []

        out.upload_pole_outputs(
            s3_client, poles,
            result["all_projected"], result["clips"],
            pano_path=local1,
            pano_name=Path(key1).stem,
            heading_offset=result["heading_offset"],
        )

        db.write_poles_to_db(poles, conn=db_conn)

        cur = db_conn.cursor()
        for pole in poles:
            pid = pole["pole_id"]
            ppfx = f"{out.S3_PREFIX}{pid}/"
            pano_name = Path(key1).stem
            db.record_artifact(cur, pid, "pano_all_boxes",
                               f"{ppfx}pano_all_boxes_{pano_name}.jpg")
            db.record_artifact(cur, pid, "pano_highlight",
                               f"{ppfx}pano_highlight_{pano_name}.jpg")
            db.record_artifact(cur, pid, "detections_json",
                               f"{ppfx}detections_{pano_name}.json")
            for ci, crop in enumerate(pole.get("crop_images", [])):
                if crop:
                    db.record_artifact(cur, pid, "crop", f"{ppfx}crop_{ci+1:02d}.jpg")
            seen = set()
            for dr in pole.get("_det_refs", []):
                cidx = dr.get("clip_idx")
                if cidx is not None and cidx not in seen:
                    seen.add(cidx)
                    h = result["clips"][cidx]["heading"]
                    db.record_artifact(cur, pid, "clip", f"{ppfx}clip_h{h:.0f}.jpg")
        db_conn.commit()

        detector.cleanup_internal_refs(poles)
        return poles

    except Exception:
        traceback.print_exc()
        try: db_conn.rollback()
        except: pass
        return []
    finally:
        Path(local1).unlink(missing_ok=True)
        Path(local2).unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description="Pole Detection Pipeline V7")
    parser.add_argument("--kml", type=str, default=None,
                        help="Path to KML file defining the area")
    parser.add_argument("--polygon", type=str, default=None)
    parser.add_argument("--bbox", nargs=4, type=float,
                        metavar=("MIN_LON", "MIN_LAT", "MAX_LON", "MAX_LAT"))
    parser.add_argument("--limit", type=int, default=None,
                        help="Max number of pairs to process")
    args = parser.parse_args()

    wkt = None
    if args.kml:
        kml_path = Path(args.kml)
        if not kml_path.exists():
            print(f"ERROR: KML file not found: {args.kml}"); return
        wkt = kml_to_wkt(str(kml_path))
        print(f"  KML: {kml_path.name} -> {wkt[:80]}...")
    elif args.polygon:
        wkt = args.polygon.strip()
    elif args.bbox:
        wkt = bbox_to_wkt(*args.bbox)
    if not wkt:
        print("ERROR: Provide --kml, --polygon, or --bbox"); return

    print(f"\n{'='*70}")
    print(f"  POLE DETECTION PIPELINE V7")
    print(f"  DB tables: pole_detections_raw_v7, pole_sightings_v7, pole_artifacts_v7")
    print(f"  S3 output: s3://{out.S3_BUCKET}/{out.S3_PREFIX}")
    print(f"{'='*70}\n")

    temp_dir = "/tmp/pole_detection_v7"
    Path(temp_dir).mkdir(parents=True, exist_ok=True)

    print("  Connecting to DB...", flush=True)
    db_conn = db.get_connection()
    try:
        db.ensure_schema(db_conn)

        print("  Loading models...", flush=True)
        detector = GenesisPoleDetectorV3()
        s3_client = boto3.client("s3")

        print("  Querying image index...", flush=True)
        jpg_keys = list_jpg_keys_from_polygon(wkt)
        print(f"  Found {len(jpg_keys)} images inside polygon", flush=True)

        if len(jpg_keys) < 2:
            print(f"  Need >= 2 images, found {len(jpg_keys)}"); return

        pairs = [(jpg_keys[i], jpg_keys[i+1]) for i in range(len(jpg_keys) - 1)]
        if args.limit:
            pairs = pairs[:args.limit]
        print(f"  {len(pairs)} overlapping pairs\n", flush=True)

        total_poles = 0
        start = time.time()

        for idx, (k1, k2) in enumerate(pairs):
            t0 = time.time()
            print(f"  Pair {idx+1}/{len(pairs)}: {Path(k1).name}...", end=" ", flush=True)
            poles = process_pair(detector, s3_client, k1, k2, idx, temp_dir, db_conn)
            np_count = len(poles)
            total_poles += np_count

            elapsed = time.time() - start
            avg = elapsed / (idx + 1)
            eta = avg * (len(pairs) - idx - 1)
            print(f"{np_count} poles ({time.time()-t0:.0f}s) | ETA {eta/60:.1f}min", flush=True)

        elapsed = time.time() - start
        print(f"\n{'='*70}")
        print(f"  PIPELINE V7 COMPLETE")
        print(f"  Pairs processed: {len(pairs)}")
        print(f"  Total poles:     {total_poles}")
        print(f"  Time:            {elapsed/60:.1f} min")
        print(f"  S3:              s3://{out.S3_BUCKET}/{out.S3_PREFIX}")
        print(f"  DB:              pole_detections_raw_v7")
        print(f"{'='*70}\n")

    finally:
        db_conn.close()


if __name__ == "__main__":
    main()
