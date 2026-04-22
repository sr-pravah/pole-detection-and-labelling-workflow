#!/usr/bin/env python3
"""
Cross-scene deduplication for V7 pole detection pipeline.

Supports two modes (auto-detected):
    FULL  -- first run or --full flag. Creates deduped tables from scratch.
    INCREMENTAL -- subsequent runs. Only processes NEW raw poles, absorbs
                   them into existing deduped poles or creates new ones.
                   Existing deduped pole_ids never change. Annotations and
                   assignments are never touched.

Persistent tables (never dropped):
    poles_deduped_v7              -- one row per unique physical pole
    pole_sightings_deduped_v7     -- all sightings mapped to deduped pole_id
    pole_artifacts_deduped_v7     -- all artifacts mapped (S3 keys unchanged)
    dedup_merge_map_v7            -- tracks which raw poles have been processed

Two raw poles are duplicates if:
    1. Same label/type
    2. Within --distance-ft of each other (default 70 ft ~ 21.3 m)

Algorithm:
    Greedy absorption with scipy cKDTree, per label class.
    Poles sorted by confidence DESC.  For each unabsorbed pole, absorb all
    unabsorbed same-class neighbors within radius.  No transitive chaining.

Usage:
    python dedup_cross_scene_v7.py                        # auto-detect mode
    python dedup_cross_scene_v7.py --distance-ft 25       # custom threshold
    python dedup_cross_scene_v7.py --full                 # force full rebuild
    python dedup_cross_scene_v7.py --dry-run              # preview only
"""
from __future__ import annotations

import argparse
import math
import os
import time
from collections import Counter
from typing import Dict, List, Optional, Tuple

import numpy as np
import psycopg2
from scipy.spatial import cKDTree

from config import S3_ARTIFACTS_BUCKET as S3_BUCKET, S3_PREFIX, EXCLUDED_LABELS as _EL, get_db_config

EXCLUDED_LABELS = set(_EL)

M_PER_DEG_LAT = 111_320.0


def _label_class(label: str | None) -> str:
    """Dedup class is the normalized label itself (type-wise dedup)."""
    if not label:
        return "unknown"
    return label.strip().lower()


def _get_connection():
    return psycopg2.connect(**get_db_config())


def _greedy_absorb(class_poles: List[Dict], distance_m: float) -> Tuple[Dict[str, str], Dict[str, Dict]]:
    """Greedy spatial absorption using cKDTree. Returns (merge_map, survivor_info)."""
    if not class_poles:
        return {}, {}

    avg_lat = np.mean([p["lat"] for p in class_poles])
    avg_lon = np.mean([p["lon"] for p in class_poles])
    m_per_deg_lon = M_PER_DEG_LAT * math.cos(math.radians(avg_lat))

    coords = np.array([
        [(p["lat"] - avg_lat) * M_PER_DEG_LAT,
         (p["lon"] - avg_lon) * m_per_deg_lon]
        for p in class_poles
    ])

    tree = cKDTree(coords)
    absorbed: set[str] = set()
    merge_map: Dict[str, str] = {}
    survivor_info: Dict[str, Dict] = {}

    for i, pole in enumerate(class_poles):
        pid = pole["pole_id"]
        if pid in absorbed:
            continue

        neighbor_idxs = tree.query_ball_point(coords[i], distance_m)
        member_idxs = [j for j in neighbor_idxs if class_poles[j]["pole_id"] not in absorbed]
        if not member_idxs:
            continue

        members = [class_poles[j] for j in member_idxs]
        sid = pid

        # Representative location = most confident pole in this merged cluster.
        # Avoids artificial midpoint placement from centroid averaging.
        anchor = max(members, key=lambda m: (m.get("confidence") or 0.0))
        dists = [m["distance_m"] for m in members if m["distance_m"] is not None]
        survivor_info[sid] = {
            "centroid_lat": float(anchor["lat"]),
            "centroid_lon": float(anchor["lon"]),
            "total_sightings": sum(m["num_sightings"] or 0 for m in members),
            "confidence": max(m["confidence"] or 0 for m in members),
            "distance_m": min(dists) if dists else pole["distance_m"],
            "label": pole["label"],
            "label_class": pole["label_class"],
            "s3_folder": pole["s3_folder"],
            "merged_count": len(members),
        }

        for m in members:
            merge_map[m["pole_id"]] = sid
            if m["pole_id"] != sid:
                absorbed.add(m["pole_id"])

    return merge_map, survivor_info


# ======================================================================
#  Schema helpers
# ======================================================================

def _table_exists(cur, name: str) -> bool:
    cur.execute("SELECT 1 FROM information_schema.tables WHERE table_name = %s", (name,))
    return cur.fetchone() is not None


def _table_row_count(cur, name: str) -> int:
    if not _table_exists(cur, name):
        return 0
    cur.execute(f"SELECT COUNT(*) FROM {name}")  # noqa: S608 -- trusted name
    return cur.fetchone()[0]


def ensure_schema(cur):
    """Create all persistent tables IF NOT EXISTS. Safe to call every run."""
    cur.execute("CREATE EXTENSION IF NOT EXISTS postgis")

    cur.execute("""
        CREATE TABLE IF NOT EXISTS dedup_merge_map_v7 (
            raw_pole_id    UUID PRIMARY KEY,
            deduped_pole_id UUID NOT NULL,
            processed_at   TIMESTAMPTZ DEFAULT NOW()
        )
    """)

    cur.execute("""
        CREATE TABLE IF NOT EXISTS poles_deduped_v7 (
            pole_id        UUID PRIMARY KEY,
            lat            DOUBLE PRECISION NOT NULL,
            lon            DOUBLE PRECISION NOT NULL,
            geom           geometry(Point, 4326) NOT NULL,
            confidence     DOUBLE PRECISION,
            label          TEXT,
            label_class    TEXT,
            distance_m     DOUBLE PRECISION,
            num_sightings  INTEGER DEFAULT 0,
            merged_count   INTEGER DEFAULT 1,
            s3_folder      TEXT,
            assigned_to    TEXT,
            assigned_at    TIMESTAMPTZ,
            created_at     TIMESTAMPTZ DEFAULT now()
        )
    """)
    cur.execute("""
        CREATE INDEX IF NOT EXISTS poles_deduped_v7_geom_gix
        ON poles_deduped_v7 USING GIST (geom)
    """)
    cur.execute("""
        CREATE INDEX IF NOT EXISTS poles_deduped_v7_label_class_idx
        ON poles_deduped_v7 (label_class)
    """)

    cur.execute("""
        CREATE TABLE IF NOT EXISTS pole_sightings_deduped_v7 (
            sighting_id      UUID PRIMARY KEY,
            pole_id          UUID NOT NULL REFERENCES poles_deduped_v7(pole_id),
            source_image_key TEXT NOT NULL,
            pano_idx         INTEGER,
            clip_idx         INTEGER,
            heading          DOUBLE PRECISION,
            pitch            DOUBLE PRECISION,
            fov              DOUBLE PRECISION,
            bbox_x1          DOUBLE PRECISION,
            bbox_y1          DOUBLE PRECISION,
            bbox_x2          DOUBLE PRECISION,
            bbox_y2          DOUBLE PRECISION,
            pixel_x          DOUBLE PRECISION,
            pixel_y          DOUBLE PRECISION,
            score            DOUBLE PRECISION,
            label            TEXT,
            aspect_ratio     DOUBLE PRECISION,
            bearing          DOUBLE PRECISION,
            distance_m       DOUBLE PRECISION,
            lat              DOUBLE PRECISION,
            lon              DOUBLE PRECISION,
            geom             geometry(Point, 4326),
            created_at       TIMESTAMPTZ DEFAULT now()
        )
    """)
    cur.execute("""
        CREATE INDEX IF NOT EXISTS sightings_deduped_v7_pole_idx
        ON pole_sightings_deduped_v7 (pole_id)
    """)
    cur.execute("""
        CREATE INDEX IF NOT EXISTS sightings_deduped_v7_src_idx
        ON pole_sightings_deduped_v7 (source_image_key)
    """)

    cur.execute("""
        CREATE TABLE IF NOT EXISTS pole_artifacts_deduped_v7 (
            artifact_id   UUID PRIMARY KEY,
            pole_id       UUID NOT NULL REFERENCES poles_deduped_v7(pole_id),
            sighting_id   UUID,
            artifact_type TEXT NOT NULL,
            s3_bucket     TEXT NOT NULL,
            s3_key        TEXT NOT NULL,
            s3_uri        TEXT GENERATED ALWAYS AS (
                's3://' || s3_bucket || '/' || s3_key
            ) STORED,
            created_at    TIMESTAMPTZ DEFAULT now()
        )
    """)
    cur.execute("""
        CREATE INDEX IF NOT EXISTS artifacts_deduped_v7_pole_idx
        ON pole_artifacts_deduped_v7 (pole_id)
    """)
    cur.execute("""DO $$ BEGIN
        IF NOT EXISTS (
            SELECT 1 FROM pg_class WHERE relname = 'artifacts_deduped_v7_unique'
        ) THEN
            CREATE UNIQUE INDEX artifacts_deduped_v7_unique
            ON pole_artifacts_deduped_v7 (pole_id, artifact_type, s3_key);
        END IF;
    END $$""")


# ======================================================================
#  Sighting / artifact insertion helpers
# ======================================================================

def _insert_sightings(cur, raw_pole_ids: List[str], merge_map: Dict[str, str]) -> int:
    """Copy sightings from raw tables, remapping pole_id via merge_map."""
    count = 0
    batch_size = 500
    for i in range(0, len(raw_pole_ids), batch_size):
        batch = raw_pole_ids[i:i + batch_size]
        cur.execute("""
            SELECT sighting_id, pole_id, source_image_key,
                   pano_idx, clip_idx, heading, pitch, fov,
                   bbox_x1, bbox_y1, bbox_x2, bbox_y2,
                   pixel_x, pixel_y, score, label,
                   aspect_ratio, bearing, distance_m,
                   lat, lon, geom, created_at
            FROM pole_sightings_v7
            WHERE pole_id = ANY(%s::uuid[])
        """, (batch,))
        for sr in cur.fetchall():
            mapped = merge_map.get(str(sr[1]), str(sr[1]))
            cur.execute("""
                INSERT INTO pole_sightings_deduped_v7
                    (sighting_id, pole_id, source_image_key,
                     pano_idx, clip_idx, heading, pitch, fov,
                     bbox_x1, bbox_y1, bbox_x2, bbox_y2,
                     pixel_x, pixel_y, score, label,
                     aspect_ratio, bearing, distance_m,
                     lat, lon, geom, created_at)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                ON CONFLICT (sighting_id) DO NOTHING
            """, (sr[0], mapped, *sr[2:]))
            count += 1
    return count


def _insert_artifacts(cur, raw_pole_ids: List[str], merge_map: Dict[str, str]) -> int:
    """Copy artifacts from raw tables, remapping pole_id via merge_map."""
    count = 0
    batch_size = 500
    for i in range(0, len(raw_pole_ids), batch_size):
        batch = raw_pole_ids[i:i + batch_size]
        cur.execute("""
            SELECT artifact_id, pole_id, sighting_id,
                   artifact_type, s3_bucket, s3_key, created_at
            FROM pole_artifacts_v7
            WHERE pole_id = ANY(%s::uuid[])
        """, (batch,))
        for ar in cur.fetchall():
            mapped = merge_map.get(str(ar[1]), str(ar[1]))
            cur.execute("""
                INSERT INTO pole_artifacts_deduped_v7
                    (artifact_id, pole_id, sighting_id,
                     artifact_type, s3_bucket, s3_key, created_at)
                VALUES (%s,%s,%s,%s,%s,%s,%s)
                ON CONFLICT (artifact_id) DO NOTHING
            """, (ar[0], mapped, *ar[2:]))
            count += 1
    return count


def _insert_merge_map(cur, merge_map: Dict[str, str]):
    """Persist the raw_pole_id -> deduped_pole_id mapping."""
    for raw_id, deduped_id in merge_map.items():
        cur.execute("""
            INSERT INTO dedup_merge_map_v7 (raw_pole_id, deduped_pole_id)
            VALUES (%s, %s)
            ON CONFLICT (raw_pole_id) DO NOTHING
        """, (raw_id, deduped_id))


# ======================================================================
#  FULL mode
# ======================================================================

def _run_full(cur, poles: List[Dict], distance_m: float):
    """Full dedup: drop existing tables, rebuild from scratch."""
    sep = "=" * 70

    # Wipe previous dedup state
    cur.execute("DROP TABLE IF EXISTS pole_artifacts_deduped_v7 CASCADE")
    cur.execute("DROP TABLE IF EXISTS pole_sightings_deduped_v7 CASCADE")
    cur.execute("DROP TABLE IF EXISTS poles_deduped_v7 CASCADE")
    cur.execute("DROP TABLE IF EXISTS dedup_merge_map_v7 CASCADE")

    ensure_schema(cur)

    # Cluster
    by_class: Dict[str, List[Dict]] = {}
    for p in poles:
        by_class.setdefault(p["label_class"], []).append(p)

    merge_map: Dict[str, str] = {}
    all_survivor_info: Dict[str, Dict] = {}

    print(f"\n  CLUSTERING (greedy KDTree, radius={distance_m:.2f}m)...", flush=True)
    for lc, class_poles in by_class.items():
        mm, si = _greedy_absorb(class_poles, distance_m)
        merge_map.update(mm)
        all_survivor_info.update(si)
        print(f"    {lc:20s}  {len(class_poles):6,} raw -> {len(si):6,} unique")

    survivor_ids = list(all_survivor_info.keys())
    total_absorbed = sum(1 for k, v in merge_map.items() if k != v)

    _print_cluster_summary(poles, survivor_ids, total_absorbed, all_survivor_info)

    # Insert deduped poles
    print(f"\n  CREATING DEDUPED TABLES...", flush=True)
    for sid, info in all_survivor_info.items():
        cur.execute("""
            INSERT INTO poles_deduped_v7
                (pole_id, lat, lon, geom, confidence, label, label_class,
                 distance_m, num_sightings, merged_count, s3_folder)
            VALUES (%s, %s, %s, ST_SetSRID(ST_MakePoint(%s, %s), 4326),
                    %s, %s, %s, %s, %s, %s, %s)
        """, (sid, info["centroid_lat"], info["centroid_lon"],
              info["centroid_lon"], info["centroid_lat"],
              info["confidence"], info["label"], info["label_class"],
              info["distance_m"], info["total_sightings"], info["merged_count"],
              info["s3_folder"]))
    print(f"    poles_deduped_v7             {len(survivor_ids):,} rows")

    # Insert sightings and artifacts
    all_raw_ids = [p["pole_id"] for p in poles]
    sc = _insert_sightings(cur, all_raw_ids, merge_map)
    print(f"    pole_sightings_deduped_v7    {sc:,} rows")
    ac = _insert_artifacts(cur, all_raw_ids, merge_map)
    print(f"    pole_artifacts_deduped_v7    {ac:,} rows")

    # Persist merge map
    _insert_merge_map(cur, merge_map)
    print(f"    dedup_merge_map_v7           {len(merge_map):,} rows")

    return len(survivor_ids), total_absorbed, sc, ac


# ======================================================================
#  INCREMENTAL mode
# ======================================================================

def _run_incremental(cur, distance_m: float, distance_ft: float, max_raw_distance_m: float):
    """Incremental dedup: only process new raw poles."""
    sep = "=" * 70

    # Find new raw poles not yet in merge map (excluding light poles and far poles)
    cur.execute("""
        SELECT r.pole_id, r.lat, r.lon, r.confidence, r.label,
               r.distance_m, r.num_sightings, r.s3_folder
        FROM pole_detections_raw_v7 r
        LEFT JOIN dedup_merge_map_v7 m ON r.pole_id = m.raw_pole_id
        WHERE m.raw_pole_id IS NULL
          AND r.label NOT IN (SELECT unnest(%s::text[]))
          AND r.distance_m IS NOT NULL
          AND r.distance_m <= %s
        ORDER BY r.confidence DESC
    """, (list(EXCLUDED_LABELS), max_raw_distance_m))
    col_names = [d[0] for d in cur.description]
    new_poles = [dict(zip(col_names, r)) for r in cur.fetchall()]
    for p in new_poles:
        p["pole_id"] = str(p["pole_id"])
        p["label_class"] = _label_class(p["label"])

    if not new_poles:
        print(f"\n  No new raw poles to process. Already up to date.")
        return 0, 0, 0, 0

    print(f"\n  NEW RAW POLES: {len(new_poles):,}")
    new_class_counts = Counter(p["label_class"] for p in new_poles)
    for cls, cnt in new_class_counts.most_common():
        print(f"    {cls:20s} {cnt:6,}")

    # Step 1: Cluster new poles among themselves
    print(f"\n  CLUSTERING NEW POLES (greedy KDTree, radius={distance_m:.2f}m)...", flush=True)
    by_class: Dict[str, List[Dict]] = {}
    for p in new_poles:
        by_class.setdefault(p["label_class"], []).append(p)

    new_merge_map: Dict[str, str] = {}
    new_survivor_info: Dict[str, Dict] = {}

    for lc, class_poles in by_class.items():
        mm, si = _greedy_absorb(class_poles, distance_m)
        new_merge_map.update(mm)
        new_survivor_info.update(si)
        print(f"    {lc:20s}  {len(class_poles):6,} new raw -> {len(si):6,} new clusters")

    # Step 2: Match each new cluster against existing deduped poles
    print(f"\n  MATCHING AGAINST EXISTING DEDUPED POLES...", flush=True)
    absorbed_into_existing = 0
    created_new = 0

    for new_sid, info in new_survivor_info.items():
        cur.execute("""
            SELECT pole_id,
                   ST_Distance(
                       geom::geography,
                       ST_SetSRID(ST_MakePoint(%s, %s), 4326)::geography
                   ) AS dist_m
            FROM poles_deduped_v7
            WHERE label_class = %s
              AND ST_DWithin(
                  geom::geography,
                  ST_SetSRID(ST_MakePoint(%s, %s), 4326)::geography,
                  %s
              )
            ORDER BY dist_m
            LIMIT 1
        """, (info["centroid_lon"], info["centroid_lat"],
              info["label_class"],
              info["centroid_lon"], info["centroid_lat"],
              distance_m))

        match = cur.fetchone()

        if match:
            # ABSORB into existing deduped pole
            existing_pole_id = str(match[0])

            # Remap all raw poles in this new cluster to the existing deduped pole
            for raw_id, surv_id in new_merge_map.items():
                if surv_id == new_sid:
                    new_merge_map[raw_id] = existing_pole_id

            # Update existing deduped pole stats
            cur.execute("""
                UPDATE poles_deduped_v7
                SET num_sightings = num_sightings + %s,
                    merged_count  = merged_count + %s
                WHERE pole_id = %s
            """, (info["total_sightings"], info["merged_count"], existing_pole_id))

            absorbed_into_existing += 1
        else:
            # CREATE new deduped pole
            cur.execute("""
                INSERT INTO poles_deduped_v7
                    (pole_id, lat, lon, geom, confidence, label, label_class,
                     distance_m, num_sightings, merged_count, s3_folder)
                VALUES (%s, %s, %s, ST_SetSRID(ST_MakePoint(%s, %s), 4326),
                        %s, %s, %s, %s, %s, %s, %s)
            """, (new_sid, info["centroid_lat"], info["centroid_lon"],
                  info["centroid_lon"], info["centroid_lat"],
                  info["confidence"], info["label"], info["label_class"],
                  info["distance_m"], info["total_sightings"], info["merged_count"],
                  info["s3_folder"]))
            created_new += 1

    print(f"    Absorbed into existing: {absorbed_into_existing:,}")
    print(f"    Created new:            {created_new:,}")

    # Step 3: Insert sightings and artifacts for all new raw poles
    new_raw_ids = [p["pole_id"] for p in new_poles]
    print(f"\n  INSERTING SIGHTINGS AND ARTIFACTS...", flush=True)
    sc = _insert_sightings(cur, new_raw_ids, new_merge_map)
    print(f"    New sightings:  {sc:,}")
    ac = _insert_artifacts(cur, new_raw_ids, new_merge_map)
    print(f"    New artifacts:  {ac:,}")

    # Step 4: Persist merge map
    _insert_merge_map(cur, new_merge_map)
    print(f"    Merge map entries added: {len(new_merge_map):,}")

    return created_new, absorbed_into_existing, sc, ac


# ======================================================================
#  Summary printer
# ======================================================================

def _print_cluster_summary(poles, survivor_ids, total_absorbed, all_survivor_info):
    cluster_sizes = Counter(v["merged_count"] for v in all_survivor_info.values())
    deduped_class = Counter(v["label_class"] for v in all_survivor_info.values())

    print(f"\n  DEDUP RESULTS:")
    print(f"    Original poles:  {len(poles):,}")
    print(f"    Unique poles:    {len(survivor_ids):,}")
    print(f"    Absorbed:        {total_absorbed:,}")
    if poles:
        print(f"    Reduction:       {total_absorbed * 100 / len(poles):.1f}%")
    print(f"\n  CLUSTER SIZE DISTRIBUTION:")
    for size in sorted(cluster_sizes.keys()):
        print(f"    {size:3d} poles/cluster: {cluster_sizes[size]:6,} clusters")
    print(f"\n  DEDUPED BY CLASS:")
    for cls, cnt in deduped_class.most_common():
        print(f"    {cls:20s} {cnt:6,}")


# ======================================================================
#  Main entry point
# ======================================================================

def run_dedup(
    distance_ft: float = 20.0,
    dry_run: bool = False,
    force_full: bool = False,
    max_raw_distance_m: float = 35.0,
):
    conn = _get_connection()
    conn.autocommit = False
    cur = conn.cursor()
    sep = "=" * 70
    t0 = time.time()

    distance_m = distance_ft * 0.3048

    # Detect mode
    existing_count = _table_row_count(cur, "poles_deduped_v7")
    merge_map_count = _table_row_count(cur, "dedup_merge_map_v7")
    is_incremental = existing_count > 0 and merge_map_count > 0 and not force_full

    # Load raw data stats (excluding light poles and far poles)
    cur.execute("""
        SELECT COUNT(*)
        FROM pole_detections_raw_v7
        WHERE label NOT IN (SELECT unnest(%s::text[]))
          AND distance_m IS NOT NULL
          AND distance_m <= %s
    """, (list(EXCLUDED_LABELS), max_raw_distance_m))
    total_raw = cur.fetchone()[0]
    cur.execute("SELECT COUNT(*) FROM pole_sightings_v7")
    raw_sighting_count = cur.fetchone()[0]
    cur.execute("SELECT COUNT(*) FROM pole_artifacts_v7")
    raw_artifact_count = cur.fetchone()[0]

    mode_label = "INCREMENTAL" if is_incremental else "FULL"
    print(f"\n{sep}")
    print(f"  CROSS-SCENE DEDUPLICATION  V7  [{mode_label}]")
    print(f"  Distance threshold: {distance_ft} ft  ({distance_m:.2f} m)")
    print(f"  Raw pole distance filter: <= {max_raw_distance_m:.1f} m")
    print(f"  Algorithm: greedy cKDTree absorption (no chaining)")
    print(f"  Excluded labels: {EXCLUDED_LABELS}")
    print(f"  Dedup category: same-type poles only (label-wise)")
    if is_incremental:
        print(f"  Existing deduped poles: {existing_count:,}")
        print(f"  Existing merge map:     {merge_map_count:,}")
    print(f"{sep}")
    print(f"\n  RAW DATA:")
    print(f"    Total raw poles: {total_raw:,}")
    print(f"    Sightings:       {raw_sighting_count:,}")
    print(f"    Artifacts:       {raw_artifact_count:,}")

    if dry_run and not is_incremental:
        cur.execute("""
            SELECT pole_id, lat, lon, confidence, label, distance_m,
                   num_sightings, s3_folder
            FROM pole_detections_raw_v7
            WHERE label NOT IN (SELECT unnest(%s::text[]))
              AND distance_m IS NOT NULL
              AND distance_m <= %s
            ORDER BY confidence DESC
        """, (list(EXCLUDED_LABELS), max_raw_distance_m))
        col_names = [d[0] for d in cur.description]
        poles = [dict(zip(col_names, r)) for r in cur.fetchall()]
        for p in poles:
            p["pole_id"] = str(p["pole_id"])
            p["label_class"] = _label_class(p["label"])

        by_class: Dict[str, List[Dict]] = {}
        for p in poles:
            by_class.setdefault(p["label_class"], []).append(p)
        merge_map: Dict[str, str] = {}
        all_si: Dict[str, Dict] = {}
        print(f"\n  CLUSTERING (greedy KDTree, radius={distance_m:.2f}m)...", flush=True)
        for lc, cp in by_class.items():
            mm, si = _greedy_absorb(cp, distance_m)
            merge_map.update(mm)
            all_si.update(si)
            print(f"    {lc:20s}  {len(cp):6,} raw -> {len(si):6,} unique")
        total_absorbed = sum(1 for k, v in merge_map.items() if k != v)
        _print_cluster_summary(poles, list(all_si.keys()), total_absorbed, all_si)
        elapsed = time.time() - t0
        print(f"\n  DRY RUN -- no tables created.  ({elapsed:.1f}s)\n")
        conn.close()
        return

    if dry_run and is_incremental:
        cur.execute("""
            SELECT COUNT(*) FROM pole_detections_raw_v7 r
            LEFT JOIN dedup_merge_map_v7 m ON r.pole_id = m.raw_pole_id
            WHERE m.raw_pole_id IS NULL
              AND r.label NOT IN (SELECT unnest(%s::text[]))
              AND r.distance_m IS NOT NULL
              AND r.distance_m <= %s
        """, (list(EXCLUDED_LABELS), max_raw_distance_m))
        new_count = cur.fetchone()[0]
        elapsed = time.time() - t0
        print(f"\n  New raw poles to process: {new_count:,}")
        print(f"  DRY RUN -- no changes made.  ({elapsed:.1f}s)\n")
        conn.close()
        return

    # ---- Execute ----
    if is_incremental:
        ensure_schema(cur)
        created, absorbed, sc, ac = _run_incremental(cur, distance_m, distance_ft, max_raw_distance_m)
        conn.commit()

        cur.execute("SELECT COUNT(*) FROM poles_deduped_v7")
        total_deduped = cur.fetchone()[0]

        elapsed = time.time() - t0
        print(f"\n{sep}")
        print(f"  INCREMENTAL DEDUP COMPLETE")
        print(f"    New deduped poles created:      {created:,}")
        print(f"    Absorbed into existing poles:    {absorbed:,}")
        print(f"    New sightings added:             {sc:,}")
        print(f"    New artifacts added:              {ac:,}")
        print(f"    Total deduped poles now:          {total_deduped:,}")
        print(f"    Existing poles/annotations:       UNTOUCHED")
        print(f"    Time: {elapsed:.1f}s")
        print(f"{sep}\n")

    else:
        cur.execute("""
            SELECT pole_id, lat, lon, confidence, label, distance_m,
                   num_sightings, s3_folder
            FROM pole_detections_raw_v7
            WHERE label NOT IN (SELECT unnest(%s::text[]))
              AND distance_m IS NOT NULL
              AND distance_m <= %s
            ORDER BY confidence DESC
        """, (list(EXCLUDED_LABELS), max_raw_distance_m))
        col_names = [d[0] for d in cur.description]
        poles = [dict(zip(col_names, r)) for r in cur.fetchall()]
        for p in poles:
            p["pole_id"] = str(p["pole_id"])
            p["label_class"] = _label_class(p["label"])

        label_counts = Counter(p["label"] for p in poles)
        class_counts = Counter(p["label_class"] for p in poles)
        print(f"\n  LABELS:")
        for label, cnt in label_counts.most_common():
            print(f"    {label:50s} {cnt:6,}")
        print(f"\n  LABEL CLASSES:")
        for cls, cnt in class_counts.most_common():
            print(f"    {cls:20s} {cnt:6,}")

        survivors, absorbed, sc, ac = _run_full(cur, poles, distance_m)
        conn.commit()

        elapsed = time.time() - t0
        print(f"\n{sep}")
        print(f"  FULL DEDUP COMPLETE")
        print(f"    Raw poles:       {len(poles):10,}")
        print(f"    Deduped poles:   {survivors:10,}   (-{absorbed:,})")
        print(f"    Sightings:       {sc:10,}   (mapped)")
        print(f"    Artifacts:       {ac:10,}   (mapped)")
        print(f"    Distance:        {distance_ft} ft ({distance_m:.2f} m)")
        print(f"    Time:            {elapsed:.1f}s")
        print(f"{sep}\n")

    conn.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description="Cross-scene deduplication for V7 pole detections"
    )
    parser.add_argument(
        "--distance-ft", type=float, default=70.0,
        help="Max distance in feet to merge same-category poles (default: 70)",
    )
    parser.add_argument(
        "--max-raw-distance-m", type=float, default=35.0,
        help="Ignore raw poles farther than this camera distance in meters (default: 35)",
    )
    parser.add_argument(
        "--full", action="store_true",
        help="Force full rebuild (drop and recreate all deduped tables)",
    )
    parser.add_argument(
        "--dry-run", action="store_true",
        help="Show what would happen without making changes",
    )
    args = parser.parse_args()
    run_dedup(
        distance_ft=args.distance_ft,
        dry_run=args.dry_run,
        force_full=args.full,
        max_raw_distance_m=args.max_raw_distance_m,
    )
