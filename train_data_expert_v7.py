"""
Training Data Builder V7 — Expert Labels Edition

Builds train_data_expert_v7 table using EXPERT annotations (not labeller annotations).
For each expert-accepted pole:
  1. Gets evidence images from the original labeller's selection
  2. Re-extracts clean clips from raw panos (no baked boxes)
  3. Computes corrected pano_bbox
  4. Stores expert labels (pole type, material, transformer)

Usage:
    python3 train_data_expert_v7.py              # all expert-accepted data
    python3 train_data_expert_v7.py --limit 10   # first 10 only
    python3 train_data_expert_v7.py --dry-run     # no DB writes
"""
from __future__ import annotations
import argparse, io, json, os, re, sys, time
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import boto3
import numpy as np
import psycopg2
from PIL import Image, ImageDraw

from config import (
    S3_ARTIFACTS_BUCKET as BUCKET_ARTIFACTS,
    S3_PANOS_BUCKET as BUCKET_PANOS,
    S3_TRAIN_PREFIX,
    get_db_config,
)

TRAIN_PREFIX = "POLE_Train_Expert_V7/"

CREATE_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS train_data_expert_v7 (
    row_id          BIGSERIAL PRIMARY KEY,
    pole_id         UUID NOT NULL,
    expert_id       TEXT NOT NULL,
    original_labeller_id TEXT NOT NULL,
    pano_s3_uri     TEXT NOT NULL,
    clean_clip_s3_uri TEXT NOT NULL,
    crop_s3_uri     TEXT NOT NULL,
    clip_bbox_x1    DOUBLE PRECISION,
    clip_bbox_y1    DOUBLE PRECISION,
    clip_bbox_x2    DOUBLE PRECISION,
    clip_bbox_y2    DOUBLE PRECISION,
    clip_size       INT DEFAULT 1280,
    pano_bbox_x1    DOUBLE PRECISION,
    pano_bbox_y1    DOUBLE PRECISION,
    pano_bbox_x2    DOUBLE PRECISION,
    pano_bbox_y2    DOUBLE PRECISION,
    pano_width      INT,
    pano_height     INT,
    pole_type       TEXT NOT NULL,
    pole_material   TEXT NOT NULL,
    transformer_present BOOLEAN NOT NULL,
    detection_score DOUBLE PRECISION,
    clip_heading    DOUBLE PRECISION,
    quality_score   DOUBLE PRECISION,
    created_at      TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (pole_id, clean_clip_s3_uri)
);
"""

EVIDENCE_QUERY = """
SELECT ea.pole_id, ea.expert_id, ea.pole_type, ea.pole_material, ea.transformer_present,
       p.original_labeller_id,
       ev.evidence_metadata->>'clip_key'  AS clip_key,
       ev.evidence_metadata->>'crop_key'  AS crop_key,
       (ev.evidence_metadata->>'score')::double precision AS score
FROM expert_annotations_v7 ea
JOIN expert_review_pool_v7 p ON p.pole_id = ea.pole_id
JOIN pole_annotation_evidence_v7 ev
  ON ev.pole_id = ea.pole_id AND ev.labeller_id = p.original_labeller_id
WHERE ea.status = 'accepted'
  AND ev.evidence_metadata->>'crop_key' IS NOT NULL
  AND ev.evidence_metadata->>'clip_key' IS NOT NULL
  AND ev.evidence_for = 'pole_type'
ORDER BY ea.pole_id
"""

# ---------------------------------------------------------------------------
# Geometry helpers (same as train_data_preprocess_v7.py)
# ---------------------------------------------------------------------------

def _rotation_matrix(yaw_deg, pitch_deg, roll_deg):
    y, p, r = np.radians(yaw_deg), np.radians(pitch_deg), np.radians(roll_deg)
    cy, sy = np.cos(y), np.sin(y); cp, sp = np.cos(p), np.sin(p); cr, sr = np.cos(r), np.sin(r)
    Rz = np.array([[cy,-sy,0],[sy,cy,0],[0,0,1]])
    Rx = np.array([[1,0,0],[0,cp,-sp],[0,sp,cp]])
    Ry = np.array([[cr,0,sr],[0,1,0],[-sr,0,cr]])
    return Rz @ Rx @ Ry

def _equirect_to_perspective(equirect, target_heading, target_pitch, fov, out_size, pose_heading, pose_pitch, pose_roll):
    H, W = equirect.shape[:2]
    f = out_size / (2.0 * np.tan(np.radians(fov / 2.0)))
    u, v = np.meshgrid(np.arange(out_size, dtype=np.float64), np.arange(out_size, dtype=np.float64))
    xc = (u - out_size/2) / f; yc = -(v - out_size/2) / f; zc = np.ones_like(xc)
    n = np.sqrt(xc**2 + yc**2 + zc**2); xc /= n; yc /= n; zc /= n
    th = np.radians(target_heading); ph = np.radians(target_pitch)
    ct, st = np.cos(th), np.sin(th); cp, sp = np.cos(ph), np.sin(ph)
    fwd = np.array([st*cp, ct*cp, sp])
    right = np.cross(fwd, [0,0,1]); rn = np.linalg.norm(right)
    if rn > 1e-9: right /= rn
    else: right = np.array([ct,-st,0]); right /= np.linalg.norm(right)
    up = np.cross(right, fwd); up /= np.linalg.norm(up)
    xw = xc*right[0]+yc*up[0]+zc*fwd[0]; yw = xc*right[1]+yc*up[1]+zc*fwd[1]; zw = xc*right[2]+yc*up[2]+zc*fwd[2]
    R_inv = _rotation_matrix(pose_heading, pose_pitch, pose_roll).T
    rays = np.stack([xw, yw, zw], axis=-1) @ R_inv.T
    az = np.degrees(np.arctan2(rays[...,0], rays[...,1])); el = np.degrees(np.arcsin(np.clip(rays[...,2],-1,1)))
    x_eq = (az/360+0.5)*W; y_eq = (0.5-el/180)*H; x_eq = x_eq % W; y_eq = np.clip(y_eq,0,H-1.001)
    x0 = np.floor(x_eq).astype(np.int32)%W; x1 = (x0+1)%W; y0 = np.floor(y_eq).astype(np.int32); y1 = np.minimum(y0+1,H-1)
    dx = (x_eq-np.floor(x_eq))[...,np.newaxis]; dy = (y_eq-np.floor(y_eq))[...,np.newaxis]
    return np.clip(equirect[y0,x0].astype(np.float64)*(1-dx)*(1-dy)+equirect[y0,x1].astype(np.float64)*dx*(1-dy)+equirect[y1,x0].astype(np.float64)*(1-dx)*dy+equirect[y1,x1].astype(np.float64)*dx*dy,0,255).astype(np.uint8)

def _clip_px_to_equirect_px(u, v, clip_size, fov, th, tp, ph, pp, pr, pw, pht):
    f = clip_size / (2.0 * np.tan(np.radians(fov / 2.0)))
    x_cam = (u - clip_size/2) / f; y_cam = -(v - clip_size/2) / f; z_cam = 1.0
    norm = np.sqrt(x_cam**2 + y_cam**2 + z_cam**2); x_cam/=norm; y_cam/=norm; z_cam/=norm
    t = np.radians(th); p2 = np.radians(tp); ct,st = np.cos(t),np.sin(t); cp,sp = np.cos(p2),np.sin(p2)
    fwd = np.array([st*cp,ct*cp,sp])
    right = np.cross(fwd,[0,0,1]); rn = np.linalg.norm(right)
    if rn>1e-9: right/=rn
    else: right = np.array([ct,-st,0]); right/=np.linalg.norm(right)
    up = np.cross(right,fwd); up/=np.linalg.norm(up)
    xw = x_cam*right[0]+y_cam*up[0]+z_cam*fwd[0]; yw = x_cam*right[1]+y_cam*up[1]+z_cam*fwd[1]; zw = x_cam*right[2]+y_cam*up[2]+z_cam*fwd[2]
    R_inv = _rotation_matrix(ph,pp,pr).T; ray = R_inv @ np.array([xw,yw,zw])
    az = np.degrees(np.arctan2(ray[0],ray[1])); el = np.degrees(np.arcsin(np.clip(ray[2],-1,1)))
    px = (az/360+0.5)*pw; py = (0.5-el/180)*pht
    return float(px%pw), float(np.clip(py,0,pht-1))

def compute_pano_bbox(clip_bbox, clip_size, clip_fov, clip_heading, clip_pitch, pose_heading, pose_pitch, pose_roll, pano_w, pano_h):
    cx1, cy1, cx2, cy2 = clip_bbox; cy1 = max(0, cy1)
    corners = [
        _clip_px_to_equirect_px(cx1,cy1,clip_size,clip_fov,clip_heading,clip_pitch,pose_heading,pose_pitch,pose_roll,pano_w,pano_h),
        _clip_px_to_equirect_px(cx2,cy1,clip_size,clip_fov,clip_heading,clip_pitch,pose_heading,pose_pitch,pose_roll,pano_w,pano_h),
        _clip_px_to_equirect_px(cx1,cy2,clip_size,clip_fov,clip_heading,clip_pitch,pose_heading,pose_pitch,pose_roll,pano_w,pano_h),
        _clip_px_to_equirect_px(cx2,cy2,clip_size,clip_fov,clip_heading,clip_pitch,pose_heading,pose_pitch,pose_roll,pano_w,pano_h),
    ]
    xs = [c[0] for c in corners]; ys = [c[1] for c in corners]
    if max(xs)-min(xs) > pano_w*0.5: return None
    return (min(xs),min(ys),max(xs),max(ys))

def read_xmp_pose(pano_img):
    xmp = pano_img.info.get("xmp", b"")
    if isinstance(xmp, bytes): xmp = xmp.decode("utf-8", errors="ignore")
    def _f(pat):
        m = re.search(pat, xmp)
        return float(m.group(1)) if m else 0.0
    return (_f(r"GPano:PoseHeadingDegrees[>\"]([-\d.]+)[<\"]"),
            _f(r"GPano:PosePitchDegrees[>\"]([-\d.]+)[<\"]"),
            _f(r"GPano:PoseRollDegrees[>\"]([-\d.]+)[<\"]"))

def predictor_corrected_heading(raw_xmp_h, json_heading_offset):
    return (0.0 if raw_xmp_h < 0 else raw_xmp_h) + json_heading_offset

def _to_bytes(img, quality=92):
    buf = io.BytesIO(); img.save(buf, format="JPEG", quality=quality); return buf.getvalue()

def _f(v):
    if v is None: return None
    return float(v)

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main():
    parser = argparse.ArgumentParser(description="Build train_data_expert_v7 from expert annotations")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    conn = psycopg2.connect(**get_db_config())
    conn.autocommit = False
    cur = conn.cursor()

    print("Creating table if needed...")
    cur.execute(CREATE_TABLE_SQL)
    conn.commit()

    print("Querying expert evidence...")
    q = EVIDENCE_QUERY
    if args.limit > 0: q += f" LIMIT {args.limit}"
    cur.execute(q)
    rows = cur.fetchall()
    print(f"  {len(rows)} evidence rows")

    s3 = boto3.client("s3")
    pano_cache: Dict[str, tuple] = {}
    det_json_cache: Dict[str, dict] = {}
    inserted = 0; skipped = 0; errors = 0
    stats = {"types": {}, "materials": {}, "diffs": []}
    t0 = time.time()

    for i, row in enumerate(rows):
        pole_id, expert_id, ptype, pmat, trans, orig_labeller, clip_key, crop_key, score = row
        folder = clip_key.rsplit("/", 1)[0]

        try:
            # Detection JSON
            if folder not in det_json_cache:
                cur.execute(
                    "SELECT s3_key FROM pole_artifacts_deduped_v7 "
                    "WHERE pole_id=%s AND artifact_type='detections_json' AND s3_key LIKE %s LIMIT 1",
                    (str(pole_id), folder + "/%"))
                jrow = cur.fetchone()
                if not jrow: skipped += 1; continue
                obj = s3.get_object(Bucket=BUCKET_ARTIFACTS, Key=jrow[0])
                det_json_cache[folder] = json.loads(obj["Body"].read())
            det_json = det_json_cache[folder]

            clip_filename = clip_key.rsplit("/", 1)[1]
            m = re.search(r"clip_h(-?\d+)", clip_filename)
            if not m: skipped += 1; continue
            clip_heading = float(m.group(1))

            matched = None
            for d in det_json["detections"]:
                if d.get("is_this_pole") and abs(d.get("clip_heading", -999) - clip_heading) < 1:
                    matched = d; break
            if not matched: skipped += 1; continue

            json_h_off = det_json["heading_offset"]
            json_pose_p = det_json["pose_pitch"]
            json_pose_r = det_json["pose_roll"]
            clip_fov = matched["clip_fov"]
            clip_pitch = matched.get("clip_pitch", 0.0)
            clip_bbox = matched["clip_bbox"]
            clip_size = det_json["clip_size"]
            det_score = matched.get("score", 0)
            source_pano = det_json["source_pano"]
            pano_w = det_json["pano_width"]
            pano_h = det_json["pano_height"]

            # Resolve pano key
            cur.execute(
                "SELECT DISTINCT source_image_key FROM pole_sightings_deduped_v7 "
                "WHERE pole_id=%s AND source_image_key LIKE %s LIMIT 1",
                (str(pole_id), f"%{source_pano}%"))
            prow = cur.fetchone()
            if not prow: skipped += 1; continue
            pano_key = prow[0]

            # Download pano + XMP
            if pano_key not in pano_cache:
                pano_obj = s3.get_object(Bucket=BUCKET_PANOS, Key=pano_key)
                pano_img = Image.open(io.BytesIO(pano_obj["Body"].read())).convert("RGB")
                raw_h, raw_p, raw_r = read_xmp_pose(pano_img)
                pano_cache[pano_key] = (np.array(pano_img), raw_h)
                if len(pano_cache) > 20:
                    del pano_cache[next(iter(pano_cache))]
            equirect, raw_xmp_h = pano_cache[pano_key]

            pred_ch = predictor_corrected_heading(raw_xmp_h, json_h_off)

            # Re-extract clean clip
            clean_arr = _equirect_to_perspective(equirect, clip_heading, clip_pitch, clip_fov, clip_size, pred_ch, json_pose_p, json_pose_r)

            # Quality check
            try:
                orig_obj = s3.get_object(Bucket=BUCKET_ARTIFACTS, Key=clip_key)
                orig_arr = np.array(Image.open(io.BytesIO(orig_obj["Body"].read())).convert("RGB")).astype(float)
                diff = np.abs(orig_arr - clean_arr.astype(float)).mean()
            except: diff = -1.0
            quality = round(1.0 - diff / 255.0, 4) if diff >= 0 else 0.0

            # Pano bbox
            pano_bbox = compute_pano_bbox(clip_bbox, clip_size, clip_fov, clip_heading, clip_pitch, pred_ch, json_pose_p, json_pose_r, pano_w, pano_h)

            # Upload clean clip
            clean_img = Image.fromarray(clean_arr)
            clean_key = f"{TRAIN_PREFIX}{pole_id}/clean_clip_h{clip_heading:.0f}.jpg"
            s3.put_object(Bucket=BUCKET_ARTIFACTS, Key=clean_key, Body=_to_bytes(clean_img), ContentType="image/jpeg")

            # Insert
            if not args.dry_run:
                pb = pano_bbox
                cur.execute("""
                    INSERT INTO train_data_expert_v7
                        (pole_id, expert_id, original_labeller_id, pano_s3_uri, clean_clip_s3_uri, crop_s3_uri,
                         clip_bbox_x1, clip_bbox_y1, clip_bbox_x2, clip_bbox_y2, clip_size,
                         pano_bbox_x1, pano_bbox_y1, pano_bbox_x2, pano_bbox_y2,
                         pano_width, pano_height,
                         pole_type, pole_material, transformer_present,
                         detection_score, clip_heading, quality_score)
                    VALUES (%s,%s,%s,%s,%s,%s, %s,%s,%s,%s,%s, %s,%s,%s,%s, %s,%s, %s,%s,%s, %s,%s,%s)
                    ON CONFLICT (pole_id, clean_clip_s3_uri) DO NOTHING
                """, (
                    str(pole_id), expert_id, orig_labeller, pano_key, clean_key, crop_key,
                    _f(clip_bbox[0]), _f(clip_bbox[1]), _f(clip_bbox[2]), _f(clip_bbox[3]), int(clip_size),
                    _f(pb[0]) if pb else None, _f(pb[1]) if pb else None,
                    _f(pb[2]) if pb else None, _f(pb[3]) if pb else None,
                    int(pano_w), int(pano_h),
                    ptype, pmat, bool(trans),
                    _f(det_score), _f(clip_heading), _f(quality),
                ))
                if (inserted + 1) % 50 == 0: conn.commit()

            inserted += 1
            stats["types"][ptype] = stats["types"].get(ptype, 0) + 1
            stats["materials"][pmat] = stats["materials"].get(pmat, 0) + 1
            stats["diffs"].append(diff)

            elapsed = time.time() - t0
            if (i+1) % 10 == 0 or i < 5:
                print(f"  [{i+1}/{len(rows)}] {ptype:5s}/{pmat:10s} expert={expert_id} diff={diff:5.1f} q={quality:.3f} ({elapsed:.0f}s)")

        except Exception as e:
            errors += 1
            print(f"  [{i+1}] ERROR: {e}")
            conn.rollback()

    if not args.dry_run: conn.commit()

    elapsed = time.time() - t0
    diffs = stats["diffs"]
    print(f"\n{'='*50}")
    print(f"Done in {elapsed:.0f}s")
    print(f"Inserted: {inserted}, Skipped: {skipped}, Errors: {errors}")
    print(f"By type:     {stats['types']}")
    print(f"By material: {stats['materials']}")
    if diffs:
        darr = np.array(diffs)
        perfect = (darr < 5).sum()
        good = ((darr >= 5) & (darr < 20)).sum()
        poor = (darr >= 20).sum()
        print(f"Quality: PERFECT(<5)={perfect}, GOOD(5-20)={good}, POOR(>20)={poor}")
        print(f"  mean diff={darr.mean():.2f}, median={np.median(darr):.2f}, max={darr.max():.2f}")

    cur.close(); conn.close()

if __name__ == "__main__":
    main()
