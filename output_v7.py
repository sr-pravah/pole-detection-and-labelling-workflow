"""
Output module V7 - pole-wise S3 uploads.

S3 structure per pole:
    POLE_Detections_V7/{pole_id}/
        pano_all_boxes_{pano_name}.jpg     - spherical pano with ALL detected poles boxed
        pano_highlight_{pano_name}.jpg     - spherical pano with THIS pole in red, others in green
        crop_{NN}.jpg                      - tight crop of this pole per sighting
        clip_{heading}.jpg                 - perspective clip with boxes
"""
from __future__ import annotations
import io, json, re
import numpy as np
from typing import Dict, List, Tuple
from PIL import Image, ImageDraw, ImageFont

from config import S3_ARTIFACTS_BUCKET as S3_BUCKET, S3_PREFIX


def _font(size=14):
    for fp in ["/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"]:
        try: return ImageFont.truetype(fp, size)
        except: pass
    return ImageFont.load_default()

def _to_bytes(img, fmt="JPEG", quality=90):
    buf = io.BytesIO()
    img.save(buf, format=fmt, quality=quality)
    return buf.getvalue()


def _get_pano_meta(jpg_path: str) -> Dict:
    """Extract pose heading, pitch, roll from a pano for box mapping."""
    img = Image.open(jpg_path)
    xmp = img.info.get("xmp", b"")
    if isinstance(xmp, bytes): xmp = xmp.decode("utf-8", errors="ignore")
    mh = re.search(r"GPano:PoseHeadingDegrees>([\d.\-]+)<", xmp)
    mp = re.search(r"GPano:PosePitchDegrees>([\d.\-]+)<", xmp)
    mr = re.search(r"GPano:PoseRollDegrees>([\d.\-]+)<", xmp)
    return {
        "width": img.size[0], "height": img.size[1],
        "pose_heading": float(mh.group(1)) if mh else 0.0,
        "pose_pitch": float(mp.group(1)) if mp else 0.0,
        "pose_roll": float(mr.group(1)) if mr else 0.0,
    }


def _clip_px_to_equirect_px(
    u: float, v: float, clip_size: int, fov: float,
    target_heading: float, target_pitch: float,
    pose_heading: float, pose_pitch: float, pose_roll: float,
    pano_w: int, pano_h: int,
) -> Tuple[float, float]:
    """Reproject a single clip pixel (u, v) back onto equirectangular (px, py)."""
    f = clip_size / (2.0 * np.tan(np.radians(fov / 2.0)))
    x_cam = (u - clip_size / 2.0) / f
    y_cam = -(v - clip_size / 2.0) / f
    z_cam = 1.0
    norm = np.sqrt(x_cam**2 + y_cam**2 + z_cam**2)
    x_cam /= norm; y_cam /= norm; z_cam /= norm

    th = np.radians(target_heading)
    ph = np.radians(target_pitch)
    ct, st = np.cos(th), np.sin(th)
    cp, sp = np.cos(ph), np.sin(ph)
    fwd = np.array([st*cp, ct*cp, sp])
    right = np.cross(fwd, [0.0, 0.0, 1.0])
    rn = np.linalg.norm(right)
    if rn > 1e-9:
        right /= rn
    else:
        right = np.array([ct, -st, 0.0])
        right /= np.linalg.norm(right)
    up = np.cross(right, fwd)
    up /= np.linalg.norm(up)

    xw = x_cam * right[0] + y_cam * up[0] + z_cam * fwd[0]
    yw = x_cam * right[1] + y_cam * up[1] + z_cam * fwd[1]
    zw = x_cam * right[2] + y_cam * up[2] + z_cam * fwd[2]

    yaw_r, pit_r, rol_r = np.radians(pose_heading), np.radians(pose_pitch), np.radians(pose_roll)
    cy, sy = np.cos(yaw_r), np.sin(yaw_r)
    cpz, spz = np.cos(pit_r), np.sin(pit_r)
    cr, sr = np.cos(rol_r), np.sin(rol_r)
    Rz = np.array([[cy,-sy,0],[sy,cy,0],[0,0,1]])
    Rx = np.array([[1,0,0],[0,cpz,-spz],[0,spz,cpz]])
    Ry = np.array([[cr,0,sr],[0,1,0],[-sr,0,cr]])
    R = Rz @ Rx @ Ry
    R_inv = R.T
    ray = R_inv @ np.array([xw, yw, zw])

    az = np.degrees(np.arctan2(ray[0], ray[1]))
    el = np.degrees(np.arcsin(np.clip(ray[2], -1.0, 1.0)))

    px = (az / 360.0 + 0.5) * pano_w
    py = (0.5 - el / 180.0) * pano_h
    return float(px % pano_w), float(np.clip(py, 0, pano_h - 1))


def _draw_box_on_pano(
    draw: ImageDraw.Draw, pano_w: int, pano_h: int,
    heading: float, pitch: float, fov: float, box: list, clip_size: int,
    pose_heading: float, pose_pitch: float, pose_roll: float,
    color: Tuple, width: int = 3, label: str = "", font=None,
):
    """Map a clip-space bounding box onto equirectangular pano coordinates via reprojection."""
    if not box or len(box) < 4:
        return
    bx1, by1, bx2, by2 = box

    tl = _clip_px_to_equirect_px(bx1, by1, clip_size, fov, heading, pitch,
                                  pose_heading, pose_pitch, pose_roll, pano_w, pano_h)
    tr = _clip_px_to_equirect_px(bx2, by1, clip_size, fov, heading, pitch,
                                  pose_heading, pose_pitch, pose_roll, pano_w, pano_h)
    bl = _clip_px_to_equirect_px(bx1, by2, clip_size, fov, heading, pitch,
                                  pose_heading, pose_pitch, pose_roll, pano_w, pano_h)
    br = _clip_px_to_equirect_px(bx2, by2, clip_size, fov, heading, pitch,
                                  pose_heading, pose_pitch, pose_roll, pano_w, pano_h)

    xs = [tl[0], tr[0], bl[0], br[0]]
    ys = [tl[1], tr[1], bl[1], br[1]]

    if max(xs) - min(xs) > pano_w * 0.5:
        return

    px1, px2 = min(xs), max(xs)
    py1, py2 = min(ys), max(ys)

    draw.rectangle([px1, py1, px2, py2], outline=color, width=width)
    if label and font:
        draw.text((px1 + 2, max(0, py1 - 16)), label, fill=color, font=font)


def upload_pole_outputs(
    s3_client,
    poles: List[Dict],
    all_projected: List[Dict],
    clips: List[Dict],
    pano_path: str,
    pano_name: str,
    heading_offset: float = 0.0,
    bucket: str = S3_BUCKET,
    prefix: str = S3_PREFIX,
    clip_size: int = 1280,
):
    """Upload per-pole artifacts to S3. Pole-wise folder structure."""
    if not poles:
        return

    pano_meta = _get_pano_meta(pano_path)
    pano_w, pano_h = pano_meta["width"], pano_meta["height"]
    corrected_h = pano_meta["pose_heading"] + heading_offset
    pose_pitch = pano_meta.get("pose_pitch", 0.0)
    pose_roll = pano_meta.get("pose_roll", 0.0)
    fnt = _font(14)
    fnt_sm = _font(11)

    pano_img = Image.open(pano_path).convert("RGB")
    pano_small = pano_img.resize((pano_w // 4, pano_h // 4), Image.LANCZOS)
    sw, sh = pano_small.size
    scale = sw / pano_w

    dets_by_clip = {}
    for d in all_projected:
        dets_by_clip.setdefault(d["clip_idx"], []).append(d)

    uploaded = 0
    for pole in poles:
        pid = pole["pole_id"]
        pole_pfx = f"{prefix}{pid}/"

        # --- 1. Pano with ALL boxes (green) ---
        pano_all = pano_small.copy()
        draw_all = ImageDraw.Draw(pano_all)
        for d in all_projected:
            _draw_box_on_pano(draw_all, sw, sh,
                              d["heading"], d.get("pitch", 0.0), d.get("fov", 50),
                              d.get("box"), clip_size,
                              corrected_h, pose_pitch, pose_roll,
                              (0, 255, 0), 2,
                              f"{d['score']:.0%}", fnt_sm)
        all_key = f"{pole_pfx}pano_all_boxes_{pano_name}.jpg"
        s3_client.put_object(Bucket=bucket, Key=all_key,
                             Body=_to_bytes(pano_all), ContentType="image/jpeg")

        # --- 2. Pano with THIS pole highlighted (red), others (green) ---
        pano_hl = pano_small.copy()
        draw_hl = ImageDraw.Draw(pano_hl)
        pole_sightings = pole.get("sightings", [])

        def _is_this_pole(d):
            for s in pole_sightings:
                if (d.get("clip_idx") == s.get("clip_idx")
                    and abs(d.get("pixel_x", 0) - s.get("pixel_x", -99)) < 10
                    and abs(d.get("pixel_y", 0) - s.get("pixel_y", -99)) < 10):
                    return True
            return False

        for d in all_projected:
            is_this = _is_this_pole(d)
            color = (255, 0, 0) if is_this else (0, 255, 0)
            w = 3 if is_this else 1
            lbl = f"THIS {d['score']:.0%}" if is_this else ""
            _draw_box_on_pano(draw_hl, sw, sh,
                              d["heading"], d.get("pitch", 0.0), d.get("fov", 50),
                              d.get("box"), clip_size,
                              corrected_h, pose_pitch, pose_roll,
                              color, w, lbl, fnt_sm)
        hl_key = f"{pole_pfx}pano_highlight_{pano_name}.jpg"
        s3_client.put_object(Bucket=bucket, Key=hl_key,
                             Body=_to_bytes(pano_hl), ContentType="image/jpeg")

        # --- 3. Detection metadata JSON ---
        pano_boxes_json = []
        for d in all_projected:
            box = d.get("box")
            if not box or len(box) < 4:
                continue
            tl = _clip_px_to_equirect_px(
                box[0], box[1], clip_size, d.get("fov", 50),
                d["heading"], d.get("pitch", 0.0),
                corrected_h, pose_pitch, pose_roll, pano_w, pano_h)
            br = _clip_px_to_equirect_px(
                box[2], box[3], clip_size, d.get("fov", 50),
                d["heading"], d.get("pitch", 0.0),
                corrected_h, pose_pitch, pose_roll, pano_w, pano_h)
            is_this = _is_this_pole(d)
            pano_boxes_json.append({
                "pano_bbox": [round(tl[0], 1), round(tl[1], 1),
                              round(br[0], 1), round(br[1], 1)],
                "clip_bbox": [round(box[0], 1), round(box[1], 1),
                              round(box[2], 1), round(box[3], 1)],
                "clip_heading": d["heading"],
                "clip_pitch": d.get("pitch", 0.0),
                "clip_fov": d.get("fov", 50),
                "clip_idx": d.get("clip_idx"),
                "score": round(d.get("score", 0), 4),
                "label": d.get("label", ""),
                "bearing": round(d.get("bearing", 0.0), 2),
                "distance_m": round(d.get("distance_m", 0.0), 1),
                "lat": d.get("lat"),
                "lon": d.get("lon"),
                "is_this_pole": is_this,
            })
        det_json = {
            "pole_id": pid,
            "pole_lat": pole.get("lat"),
            "pole_lon": pole.get("lon"),
            "pole_confidence": round(pole.get("confidence", 0), 4),
            "pole_label": pole.get("label", ""),
            "pole_bearing": round(pole.get("bearing", 0.0), 2),
            "pole_distance_m": round(pole.get("distance_m", 0.0), 1),
            "num_sightings": pole.get("num_sightings", 0),
            "source_pano": pano_name,
            "pano_width": pano_w,
            "pano_height": pano_h,
            "clip_size": clip_size,
            "pose_heading": round(corrected_h, 4),
            "pose_pitch": round(pose_pitch, 4),
            "pose_roll": round(pose_roll, 4),
            "heading_offset": round(corrected_h - pano_meta["pose_heading"], 4),
            "detections": pano_boxes_json,
        }
        json_key = f"{pole_pfx}detections_{pano_name}.json"
        s3_client.put_object(Bucket=bucket, Key=json_key,
                             Body=json.dumps(det_json, indent=2).encode("utf-8"),
                             ContentType="application/json")

        # --- 4. Crops ---
        crop_num = 0
        for crop in pole.get("crop_images", []):
            if crop is None:
                continue
            crop_num += 1
            crop_key = f"{pole_pfx}crop_{crop_num:02d}.jpg"
            s3_client.put_object(Bucket=bucket, Key=crop_key,
                                 Body=_to_bytes(crop), ContentType="image/jpeg")

        # --- 4. Clips with boxes (this pole red, others green) ---
        seen_clips = set()
        clip_num = 0
        for det_ref in pole.get("_det_refs", []):
            cidx = det_ref.get("clip_idx")
            if cidx is None or cidx in seen_clips:
                continue
            seen_clips.add(cidx)
            clip_img_src = det_ref.get("source_clip")
            if clip_img_src is None:
                continue

            clip_vis = clip_img_src.copy().convert("RGB")
            draw_c = ImageDraw.Draw(clip_vis)
            all_in_clip = dets_by_clip.get(cidx, [])

            for d in all_in_clip:
                box = d.get("box")
                if not box:
                    continue
                is_this = any(
                    abs(d.get("pixel_x", 0) - s.get("pixel_x", -1)) < 5
                    and abs(d.get("pixel_y", 0) - s.get("pixel_y", -1)) < 5
                    for s in pole_sightings
                )
                color = (255, 0, 0) if is_this else (0, 255, 0)
                w = 4 if is_this else 2
                draw_c.rectangle([box[0], box[1], box[2], box[3]], outline=color, width=w)
                sc = d.get("score", 0)
                lbl = d.get("label", "")[:20]
                tag = f"[THIS] {sc:.0%} {lbl}" if is_this else f"{sc:.0%} {lbl}"
                draw_c.text((box[0]+2, max(0, box[1]-18)), tag, fill=color, font=fnt)

            clip_num += 1
            clip_key = f"{pole_pfx}clip_h{clips[cidx]['heading']:.0f}.jpg"
            s3_client.put_object(Bucket=bucket, Key=clip_key,
                                 Body=_to_bytes(clip_vis), ContentType="image/jpeg")

        uploaded += 1
        if uploaded <= 5:
            print(f"    S3: {pid[:8]}... pano_all + highlight + json + {crop_num} crops + {clip_num} clips")

    print(f"  Uploaded {uploaded} poles to s3://{bucket}/{prefix}")
