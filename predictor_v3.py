"""
Genesis Pole Predictor V3
=========================
OWL-ViT detection + Depth Anything V2 Metric Outdoor depth
+ label-aware GPS clustering + SIFT visual deduplication.

Detection only — no SAM masks, boxes only.
Output handled by output_v3.py (direct S3 upload).
"""
from __future__ import annotations

import math
import re
import uuid
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import cv2
import numpy as np
import torch
from PIL import Image
from geopy.distance import distance as geopy_distance
from geopy.point import Point


# ---------------------------------------------------------------------------
# Model container (lazy-loaded)
# ---------------------------------------------------------------------------

class _Models:
    def __init__(self, device: str):
        self.device = device
        self._det_proc = None
        self._det_model = None
        self._depth_proc = None
        self._depth_model = None

    def load_detector(self):
        if self._det_proc is not None:
            return
        from transformers import Owlv2ForObjectDetection, Owlv2Processor
        print("  Loading OWL-ViT v2 detector ...")
        self._det_proc = Owlv2Processor.from_pretrained("google/owlv2-base-patch16-ensemble")
        self._det_model = Owlv2ForObjectDetection.from_pretrained("google/owlv2-base-patch16-ensemble")
        self._det_model.eval().to(self.device)

    def load_depth(self):
        if self._depth_proc is not None:
            return
        from transformers import AutoImageProcessor, AutoModelForDepthEstimation
        ckpt = "depth-anything/Depth-Anything-V2-Metric-Outdoor-Large-hf"
        print("  Loading Depth Anything V2 Metric Outdoor ...")
        self._depth_proc = AutoImageProcessor.from_pretrained(ckpt)
        self._depth_model = AutoModelForDepthEstimation.from_pretrained(ckpt)
        self._depth_model.eval().to(self.device)

    def load_all(self):
        self.load_detector()
        self.load_depth()


# ---------------------------------------------------------------------------
# Text queries and label normalization
# ---------------------------------------------------------------------------

TEXT_QUERIES = (
    "a vertical utility pole standing on the ground",
    "a wooden electricity pole with power lines",
    "a tall concrete electric pole by the road",
    "a metal street light pole",
    "a telephone pole with wires attached",
    "a power distribution pole on the roadside",
)

_CATEGORY_MAP = {
    "lamp/light": ("lamp", "light", "street light", "lamp post"),
    "wooden":     ("wood",),
    "metal":      ("steel", "iron"),
    "concrete":   ("concrete",),
}


def _normalize_label_category(label: str) -> str:
    lower = label.lower()
    for cat, keys in _CATEGORY_MAP.items():
        for key in keys:
            if key in lower:
                return cat
    return "utility"



def _angle_diff_deg(a: float, b: float) -> float:
    """Wrap-safe absolute angular difference in [0, 180]."""
    d = (a - b) % 360.0
    return d if d <= 180.0 else 360.0 - d


def _circular_weighted_mean_deg(a: float, b: float, w_a: float, w_b: float) -> float:
    """Wrap-safe weighted mean of two angles in degrees."""
    import math
    ra, rb = math.radians(a), math.radians(b)
    total = w_a + w_b
    if total < 1e-9:
        return a
    sx = w_a * math.sin(ra) + w_b * math.sin(rb)
    cx = w_a * math.cos(ra) + w_b * math.cos(rb)
    return math.degrees(math.atan2(sx, cx)) % 360.0


# ---------------------------------------------------------------------------
# Main detector class
# ---------------------------------------------------------------------------

class GenesisPoleDetectorV3:

    def __init__(
        self,
        device: Optional[str] = None,
        fov: float = 50.0,
        heading_step: float = 30.0,
        clip_size: int = 1280,
        pitches: Optional[List[float]] = None,
        confidence: float = 0.10,
        min_conf: float = 0.30,
        min_distance: float = 2.0,
        max_distance: float = 50.0,
        cluster_distance: float = 5.0,
        bearing_merge_tolerance: float = 45.0,
        distance_delta_tolerance: float = 15.0,
        sift_merge_distance: float = 5.0,
        sift_match_ratio: float = 0.5,
        sift_min_good_matches: int = 8,
    ):
        self.device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        self.fov = fov
        self.heading_step = heading_step
        self.clip_size = clip_size
        self.pitches = pitches or [0.0]
        self.confidence = confidence
        self.min_conf = min_conf
        self.min_distance = min_distance
        self.max_distance = max_distance
        self.cluster_distance = cluster_distance
        self.bearing_merge_tolerance = bearing_merge_tolerance
        self.distance_delta_tolerance = distance_delta_tolerance
        self.sift_merge_distance = sift_merge_distance
        self.sift_match_ratio = sift_match_ratio
        self.sift_min_good_matches = sift_min_good_matches

        print("\n" + "=" * 50)
        print("  GenesisPoleDetectorV3 — loading models ...")
        self._models = _Models(self.device)
        self._models.load_all()
        print(f"  All models ready on {self.device.upper()}")

    # -----------------------------------------------------------------------
    # Public API
    # -----------------------------------------------------------------------

    def predict(
        self,
        image_path_1: str,
        image_path_2: str,
        heading_offset: Optional[float] = None,
        source_image_keys: Optional[Dict[int, str]] = None,
    ) -> Dict:
        image_path_1 = str(Path(image_path_1).resolve())
        image_path_2 = str(Path(image_path_2).resolve())

        _sik = source_image_keys or {}
        src_key_1 = _sik.get(0, Path(image_path_1).name)
        src_key_2 = _sik.get(1, Path(image_path_2).name)

        print(f"\n{'=' * 55}")
        print(f"  PREDICT: {Path(image_path_1).name} + {Path(image_path_2).name}")

        meta1 = self._extract_metadata(image_path_1)
        meta2 = self._extract_metadata(image_path_2)

        if heading_offset is None:
            heading_offset = self._compute_heading_offset(meta1, meta2)
        print(f"  Heading offset: {heading_offset:+.2f}")

        proj1, clips1 = self._process_one(
            image_path_1, meta1, pano_idx=0,
            heading_offset=heading_offset,
            source_image_key=src_key_1,
        )

        all_projected = proj1
        all_clips = clips1

        print(f"\n  Raw: {len(proj1)} detections from image1")
        if len(all_projected) == 0:
            print("  0 detections after projection")

        poles = self._deduplicate(all_projected)
        for pole in poles:
            pole["pole_id"] = str(uuid.uuid4())
        poles.sort(key=lambda p: p["confidence"], reverse=True)

        print(f"\n  {len(poles)} unique poles after dedup")
        return {
            "poles": poles,
            "num_poles": len(poles),
            "heading_offset": heading_offset,
            "all_projected": all_projected,
            "clips": all_clips,
        }

    def predict_single_image(
        self,
        image_path: str,
        source_image_key: Optional[str] = None,
    ) -> Dict:
        image_path = str(Path(image_path).resolve())
        src_key = source_image_key or Path(image_path).name
        print(f"\n{'=' * 55}")
        print(f"  PREDICT (single): {Path(image_path).name}")

        meta = self._extract_metadata(image_path)
        heading_offset = 0.0

        proj, clips = self._process_one(
            image_path, meta, pano_idx=0,
            heading_offset=heading_offset,
            source_image_key=src_key,
        )

        poles = self._deduplicate(proj)
        for pole in poles:
            pole["pole_id"] = str(uuid.uuid4())
        poles.sort(key=lambda p: p["confidence"], reverse=True)

        return {
            "poles": poles,
            "num_poles": len(poles),
            "heading_offset": heading_offset,
            "all_projected": proj,
            "clips": clips,
        }

    # -----------------------------------------------------------------------
    # Metadata extraction
    # -----------------------------------------------------------------------

    def _extract_metadata(self, jpg_path: str) -> Dict:
        from PIL.ExifTags import TAGS, IFD
        img = Image.open(jpg_path)
        meta: Dict = {
            "image_width": img.size[0],
            "image_height": img.size[1],
            "source_file": jpg_path,
        }
        exif = img.getexif()
        tag_map = {TAGS.get(k, k): v for k, v in exif.items()}

        meta["camera_make"] = tag_map.get(271, tag_map.get("Make", "Unknown"))
        meta["camera_model"] = tag_map.get(272, tag_map.get("Model", "Unknown"))

        gps_ifd = exif.get_ifd(IFD.GPSInfo)
        if gps_ifd:
            lat_ref = gps_ifd.get(1, "N")
            lat_dms = gps_ifd.get(2, (0, 0, 0))
            lon_ref = gps_ifd.get(3, "E")
            lon_dms = gps_ifd.get(4, (0, 0, 0))
            meta["lat"] = self._dms_to_decimal(lat_dms, lat_ref)
            meta["lon"] = self._dms_to_decimal(lon_dms, lon_ref)
            alt = gps_ifd.get(6, 0.0)
            meta["altitude"] = float(alt) if isinstance(alt, (int, float)) else 0.0
            img_dir = gps_ifd.get(17, None)
            if img_dir is not None:
                meta["gps_img_direction"] = float(img_dir)

        xmp_data = img.info.get("xmp", b"")
        if isinstance(xmp_data, bytes):
            xmp_data = xmp_data.decode("utf-8", errors="ignore")
        if xmp_data:
            meta.update(self._parse_xmp(xmp_data))

        meta.setdefault("pose_heading", 0.0)
        meta.setdefault("pose_pitch", 0.0)
        meta.setdefault("pose_roll", 0.0)

        if "lat" in meta:
            print(f"  {Path(jpg_path).name}: ({meta['lat']:.8f}, {meta['lon']:.8f}) h={meta['pose_heading']:.1f}")
        return meta

    @staticmethod
    def _dms_to_decimal(dms, ref: str) -> float:
        try:
            d, m, s = float(dms[0]), float(dms[1]), float(dms[2])
        except (TypeError, IndexError):
            return 0.0
        dec = d + m / 60 + s / 3600
        if ref in ("S", "W"):
            dec = -dec
        return dec

    @staticmethod
    def _parse_xmp(xmp_str: str) -> Dict:
        result: Dict = {}
        patterns = {
            "projection_type":  r"GPano:ProjectionType>(\w+)<",
            "pose_heading":     r"GPano:PoseHeadingDegrees>([\d.]+)<",
            "pose_pitch":       r"GPano:PosePitchDegrees>([-\d.]+)<",
            "pose_roll":        r"GPano:PoseRollDegrees>([-\d.]+)<",
            "full_pano_width":  r"GPano:FullPanoWidthPixels>(\d+)<",
            "full_pano_height": r"GPano:FullPanoHeightPixels>(\d+)<",
        }
        for key, pattern in patterns.items():
            m = re.search(pattern, xmp_str)
            if m:
                val = m.group(1)
                if key != "projection_type":
                    val = float(val)
                result[key] = val
        return result

    # -----------------------------------------------------------------------
    # Heading offset
    # -----------------------------------------------------------------------

    def _compute_heading_offset(self, meta1: Dict, meta2: Dict) -> float:
        for label, meta in [("Image 1", meta1), ("Image 2", meta2)]:
            if "lat" not in meta or "lon" not in meta:
                raise ValueError(f"{label} has no GPS!")

        lat1, lon1 = meta1["lat"], meta1["lon"]
        lat2, lon2 = meta2["lat"], meta2["lon"]
        dist_m = geopy_distance((lat1, lon1), (lat2, lon2)).meters

        if dist_m < 0.5:
            raise ValueError(f"Images only {dist_m:.2f}m apart (need >= 0.5m)")

        lat1r = math.radians(lat1)
        lat2r = math.radians(lat2)
        dlonr = math.radians(lon2 - lon1)
        x = math.sin(dlonr) * math.cos(lat2r)
        y = math.cos(lat1r) * math.sin(lat2r) - math.sin(lat1r) * math.cos(lat2r) * math.cos(dlonr)
        gps_heading = (math.degrees(math.atan2(x, y)) + 360.0) % 360.0

        xmp_heading = meta1.get("pose_heading")
        if xmp_heading is None:
            raise ValueError("Image 1 has no PoseHeadingDegrees!")

        offset = gps_heading - xmp_heading
        if offset > 180:
            offset -= 360.0
        if offset < -180:
            offset += 360.0

        print(f"  XMP={xmp_heading:.1f} GPS={gps_heading:.1f} offset={offset:+.1f} dist={dist_m:.1f}m")
        return offset

    # -----------------------------------------------------------------------
    # Perspective clipping
    # -----------------------------------------------------------------------

    def _clip_perspectives(
        self, jpg_path: str, metadata: Dict, heading_offset: float,
    ) -> List[Dict]:
        img = Image.open(jpg_path)
        equirect = np.array(img)

        raw_h = metadata.get("pose_heading", 0.0)
        corrected_h = raw_h + heading_offset
        pose_pitch = metadata.get("pose_pitch", 0.0)
        pose_roll = metadata.get("pose_roll", 0.0)

        clips: List[Dict] = []
        for h in np.arange(0, 360, self.heading_step):
            for pitch in self.pitches:
                persp = self._equirect_to_perspective(
                    equirect,
                    target_heading=float(h),
                    target_pitch=float(pitch),
                    fov=self.fov,
                    out_w=self.clip_size,
                    out_h=self.clip_size,
                    pose_heading=float(corrected_h),
                    pose_pitch=float(pose_pitch),
                    pose_roll=float(pose_roll),
                )
                clips.append({
                    "heading": float(h),
                    "pitch": float(pitch),
                    "fov": self.fov,
                    "image": Image.fromarray(persp),
                })
        return clips

    @staticmethod
    def _rotation_matrix(yaw_deg, pitch_deg, roll_deg):
        y, p, r = np.radians(yaw_deg), np.radians(pitch_deg), np.radians(roll_deg)
        cy, sy = np.cos(y), np.sin(y)
        cp, sp = np.cos(p), np.sin(p)
        cr, sr = np.cos(r), np.sin(r)
        Rz = np.array([[cy,-sy,0],[sy,cy,0],[0,0,1]])
        Rx = np.array([[1,0,0],[0,cp,-sp],[0,sp,cp]])
        Ry = np.array([[cr,0,sr],[0,1,0],[-sr,0,cr]])
        return Rz @ Rx @ Ry

    @staticmethod
    def _equirect_to_perspective(
        equirect: np.ndarray,
        target_heading: float,
        target_pitch: float,
        fov: float,
        out_w: int,
        out_h: int,
        pose_heading: float,
        pose_pitch: float,
        pose_roll: float = 0.0,
    ) -> np.ndarray:
        H_eq, W_eq = equirect.shape[:2]
        f = out_w / (2.0 * np.tan(np.radians(fov / 2.0)))
        u, v = np.meshgrid(np.arange(out_w, dtype=np.float64), np.arange(out_h, dtype=np.float64))
        x_cam = (u - out_w / 2.0) / f
        y_cam = -(v - out_h / 2.0) / f
        z_cam = np.ones_like(x_cam)
        norm = np.sqrt(x_cam**2 + y_cam**2 + z_cam**2)
        x_cam /= norm; y_cam /= norm; z_cam /= norm

        th = np.radians(target_heading)
        ph = np.radians(target_pitch)
        ct, st = np.cos(th), np.sin(th)
        cp, sp = np.cos(ph), np.sin(ph)
        fwd = np.array([st*cp, ct*cp, sp])
        right = np.cross(fwd, [0.0, 0.0, 1.0])
        rn = np.linalg.norm(right)
        if rn > 1e-9: right /= rn
        else: right = np.array([ct, -st, 0.0]); right /= np.linalg.norm(right)
        up = np.cross(right, fwd); up /= np.linalg.norm(up)

        xw = x_cam*right[0] + y_cam*up[0] + z_cam*fwd[0]
        yw = x_cam*right[1] + y_cam*up[1] + z_cam*fwd[1]
        zw = x_cam*right[2] + y_cam*up[2] + z_cam*fwd[2]

        R_inv = GenesisPoleDetectorV3._rotation_matrix(pose_heading, pose_pitch, pose_roll).T
        rays = np.stack([xw, yw, zw], axis=-1) @ R_inv.T

        az = np.degrees(np.arctan2(rays[...,0], rays[...,1]))
        el = np.degrees(np.arcsin(np.clip(rays[...,2], -1.0, 1.0)))

        x_eq = (az / 360.0 + 0.5) * W_eq
        y_eq = (0.5 - el / 180.0) * H_eq
        x_eq = x_eq % W_eq
        y_eq = np.clip(y_eq, 0, H_eq - 1.001)

        x0 = np.floor(x_eq).astype(np.int32) % W_eq
        x1 = (x0 + 1) % W_eq
        y0 = np.floor(y_eq).astype(np.int32)
        y1 = np.minimum(y0 + 1, H_eq - 1)
        dx = (x_eq - np.floor(x_eq))[..., np.newaxis]
        dy = (y_eq - np.floor(y_eq))[..., np.newaxis]

        out = (equirect[y0,x0].astype(np.float64)*(1-dx)*(1-dy) +
               equirect[y0,x1].astype(np.float64)*dx*(1-dy) +
               equirect[y1,x0].astype(np.float64)*(1-dx)*dy +
               equirect[y1,x1].astype(np.float64)*dx*dy)
        return np.clip(out, 0, 255).astype(np.uint8)

    # -----------------------------------------------------------------------
    # Detection
    # -----------------------------------------------------------------------

    def _detect_in_clips(
        self, clips: List[Dict], pano_idx: int, pano_name: str,
    ) -> List[Dict]:
        self._models.load_detector()
        det_proc = self._models._det_proc
        det_model = self._models._det_model

        all_dets: List[Dict] = []
        for clip_idx, clip in enumerate(clips):
            img = clip["image"]
            img_w, img_h = img.size
            raw_dets = self._detect_poles_owlvit(img, det_proc, det_model)

            clip_dets: List[Dict] = []
            for det in raw_dets:
                if det["score"] < self.min_conf:
                    continue
                x1, y1, x2, y2 = det["box"]
                box_w = float(x2 - x1)
                box_h = float(y2 - y1)
                aspect = box_h / box_w if box_w > 0 else 0
                if aspect < 1.5:
                    continue

                base_x = (x1 + x2) / 2.0
                base_y = (y1 + y2) / 2.0
                pad = max(box_w, box_h) * 0.8 / 2.0
                cx1 = max(0, int(base_x - pad - 10))
                cy1 = max(0, int(base_y - pad - 10))
                cx2 = min(img_w, int(base_x + pad + 10))
                cy2 = min(img_h, int(base_y + pad + 10))
                crop = img.crop((cx1, cy1, cx2, cy2))

                det_dict: Dict = {
                    "clip_idx": clip_idx,
                    "pano_idx": pano_idx,
                    "pano_name": pano_name,
                    "heading": clip["heading"],
                    "pitch": clip["pitch"],
                    "fov": clip["fov"],
                    "pixel_x": round(float(base_x), 2),
                    "pixel_y": round(float(base_y), 2),
                    "score": det["score"],
                    "label": det["label"],
                    "aspect_ratio": round(aspect, 2),
                    "box": det["box"],
                    "image_width": img_w,
                    "image_height": img_h,
                    "crop_image": crop,
                    "source_clip": img,
                }
                clip_dets.append(det_dict)

            all_dets.extend(clip_dets)
            if clip_dets:
                print(f"    h={clip['heading']:3.0f}: {len(clip_dets)} pole(s)")

        print(f"  {len(all_dets)} detections")
        return all_dets

    def _detect_poles_owlvit(
        self, image: Image.Image, det_proc, det_model,
    ) -> List[Dict]:
        inputs = {
            k: v.to(self._models.device)
            for k, v in det_proc(text=[list(TEXT_QUERIES)], images=image, return_tensors="pt").items()
        }
        with torch.no_grad():
            outputs = det_model(**inputs)

        target_sizes = torch.tensor([image.size[::-1]], device=self._models.device)
        results = det_proc.post_process_grounded_object_detection(
            outputs, target_sizes=target_sizes, threshold=self.confidence,
        )[0]

        dets: List[Dict] = []
        seen: List = []
        for score, label_idx, box in zip(results["scores"], results["labels"], results["boxes"]):
            coords = [round(c.item(), 1) for c in box]
            if any(self._box_iou(coords, s) > 0.5 for s in seen):
                continue
            seen.append(coords)

            raw_label = TEXT_QUERIES[label_idx]
            raw_label = raw_label.removeprefix("a ").removeprefix("an ")
            label = _normalize_label_category(raw_label)

            dets.append({"label": raw_label, "score": round(score.item(), 3), "box": coords})

        dets.sort(key=lambda d: d["score"], reverse=True)
        return dets

    @staticmethod
    def _box_iou(b1, b2) -> float:
        x1 = max(b1[0], b2[0])
        y1 = max(b1[1], b2[1])
        x2 = min(b1[2], b2[2])
        y2 = min(b1[3], b2[3])
        inter = max(0, x2 - x1) * max(0, y2 - y1)
        a1 = (b1[2] - b1[0]) * (b1[3] - b1[1])
        a2 = (b2[2] - b2[0]) * (b2[3] - b2[1])
        union = a1 + a2 - inter
        return inter / union if union > 0 else 0.0

    # -----------------------------------------------------------------------
    # Depth estimation + GPS projection
    # -----------------------------------------------------------------------

    def _project_to_gps(
        self, detections: List[Dict], clips: List[Dict], metadata: Dict,
    ) -> List[Dict]:
        self._models.load_depth()
        depth_proc = self._models._depth_proc
        depth_model = self._models._depth_model

        cam_lat = metadata.get("lat")
        cam_lon = metadata.get("lon")
        if cam_lat is None or cam_lon is None:
            return []

        depth_cache: Dict = {}
        projected: List[Dict] = []

        for det in detections:
            clip_idx = det["clip_idx"]
            clip_img = clips[clip_idx]["image"]

            if clip_idx not in depth_cache:
                depth_cache[clip_idx] = self._estimate_depth(clip_img, depth_proc, depth_model)

            depth_map = depth_cache[clip_idx]
            px = int(max(0, min(det["pixel_x"], depth_map.shape[1] - 1)))
            py = int(max(0, min(det["pixel_y"], depth_map.shape[0] - 1)))
            half = 5
            y0d, y1d = max(0, py-half), min(depth_map.shape[0], py+half+1)
            x0d, x1d = max(0, px-half), min(depth_map.shape[1], px+half+1)
            patch = depth_map[y0d:y1d, x0d:x1d]
            valid = patch[patch > 0]
            distance_m = round(float(np.median(valid)), 1) if len(valid) > 0 else 0.0

            if distance_m < self.min_distance or distance_m > self.max_distance:
                continue

            fov = det.get("fov", self.fov)
            heading = det.get("heading", 0.0)
            pitch = det.get("pitch", 0.0)
            img_w = det.get("image_width", self.clip_size)
            img_h = det.get("image_height", self.clip_size)

            focal = (img_w / 2.0) / np.tan(np.radians(fov / 2.0))
            x_n = (det["pixel_x"] - img_w / 2.0) / focal
            y_n = -(det["pixel_y"] - img_h / 2.0) / focal

            ray_cam = np.array([x_n, y_n, 1.0])
            ray_cam = ray_cam / np.linalg.norm(ray_cam)

            theta = np.radians(heading)
            phi = np.radians(pitch)
            cos_t, sin_t = np.cos(theta), np.sin(theta)
            cos_p, sin_p = np.cos(phi), np.sin(phi)

            fwd = np.array([sin_t * cos_p, cos_t * cos_p, sin_p])
            up_w = np.array([0.0, 0.0, 1.0])
            right = np.cross(fwd, up_w)
            rn = np.linalg.norm(right)
            if rn > 1e-9:
                right = right / rn
            else:
                right = np.array([cos_t, -sin_t, 0.0])
                right = right / np.linalg.norm(right)
            up = np.cross(right, fwd)
            un = np.linalg.norm(up)
            if un > 1e-9:
                up = up / un

            ray_world = right * ray_cam[0] + up * ray_cam[1] + fwd * ray_cam[2]
            ray_world = ray_world / np.linalg.norm(ray_world)
            h_dist = np.sqrt(ray_world[0] ** 2 + ray_world[1] ** 2)
            if h_dist < 1e-6:
                continue

            bearing = (np.degrees(np.arctan2(ray_world[0], ray_world[1])) + 360.0) % 360.0
            horiz_distance = distance_m * h_dist

            dest = geopy_distance(meters=horiz_distance).destination(
                Point(cam_lat, cam_lon), bearing=bearing,
            )

            projected.append({
                "lat": dest.latitude,
                "lon": dest.longitude,
                "distance_m": distance_m,
                "bearing": bearing,
                "score": det["score"],
                "label": det["label"],
                "pano_idx": det["pano_idx"],
                "pano_name": det.get("pano_name", ""),
                "clip_idx": det["clip_idx"],
                "heading": det["heading"],
                "pitch": det["pitch"],
                "fov": det.get("fov", self.fov),
                "pixel_x": det["pixel_x"],
                "pixel_y": det["pixel_y"],
                "crop_image": det.get("crop_image"),
                "source_clip": det.get("source_clip"),
                "aspect_ratio": det.get("aspect_ratio", 0),
                "box": det.get("box"),
                "source_image_key": det.get("source_image_key", ""),
            })
        return projected

    def _estimate_depth(self, image: Image.Image, proc, model) -> np.ndarray:
        inputs = proc(images=image, return_tensors="pt").to(self.device)
        with torch.no_grad():
            outputs = model(**inputs)
        prediction = outputs.predicted_depth.squeeze(1).cpu().numpy()
        h, w = image.size[1], image.size[0]
        depth = cv2.resize(prediction[0], (w, h), interpolation=cv2.INTER_LINEAR)
        return depth

    # -----------------------------------------------------------------------
    # Processing pipeline
    # -----------------------------------------------------------------------

    def _process_one(
        self,
        jpg_path: str,
        metadata: Dict,
        pano_idx: int,
        heading_offset: float,
        source_image_key: str,
    ) -> Tuple[List[Dict], List[Dict]]:
        pano_name = Path(jpg_path).stem
        print(f"\n  --- {pano_name} (pano #{pano_idx}) ---")

        if "lat" not in metadata or "lon" not in metadata:
            raise ValueError(f"No GPS in {pano_name}!")

        clips = self._clip_perspectives(jpg_path, metadata, heading_offset)
        print(f"  {len(clips)} clips")

        detections = self._detect_in_clips(clips, pano_idx, pano_name)

        for p in detections:
            p["source_image_key"] = source_image_key

        projected = self._project_to_gps(detections, clips, metadata)
        print(f"  {len(projected)} projected to GPS")
        return projected, clips

    @staticmethod
    def _make_sighting(det: Dict) -> Dict:
        def _f(v):
            if hasattr(v, "item"):
                return float(v.item())
            return v

        box = det.get("box")
        box = [_f(c) for c in box] if box else [0, 0, 0, 0]

        return {
            "source_image_key": det.get("source_image_key", ""),
            "pano_idx": det.get("pano_idx", 0),
            "clip_idx": det.get("clip_idx", 0),
            "heading": _f(det.get("heading", 0.0)),
            "pitch": _f(det.get("pitch", 0.0)),
            "fov": _f(det.get("fov", 0.0)),
            "bbox_x1": box[0], "bbox_y1": box[1],
            "bbox_x2": box[2], "bbox_y2": box[3],
            "pixel_x": _f(det.get("pixel_x", 0.0)),
            "pixel_y": _f(det.get("pixel_y", 0.0)),
            "score": _f(det.get("score", 0)),
            "label": det.get("label", ""),
            "aspect_ratio": _f(det.get("aspect_ratio", 0)),
            "bearing": _f(det.get("bearing", 0.0)),
            "distance_m": _f(det.get("distance_m", 0)),
            "lat": det.get("lat"),
            "lon": det.get("lon"),
        }

    # -----------------------------------------------------------------------
    # Deduplication
    # -----------------------------------------------------------------------

    def _deduplicate(self, projected: List[Dict]) -> List[Dict]:
        sorted_dets = sorted(projected, key=lambda d: d["score"], reverse=True)
        poles: List[Dict] = []

        for det in sorted_dets:
            det_lat = det["lat"]
            det_lon = det["lon"]
            det_cat = _normalize_label_category(det["label"])
            det_bearing = det.get("bearing", 0.0)
            det_dist = det.get("distance_m", 0.0)
            det_src = det.get("source_image_key", "")

            best_dist = float("inf")
            best_idx = -1
            for i, pole in enumerate(poles):
                if pole["_cat"] != det_cat:
                    continue
                d = geopy_distance((det_lat, det_lon), (pole["lat"], pole["lon"])).meters
                if d >= self.cluster_distance:
                    continue

                if det_src and det_src in pole.get("_source_keys", set()):
                    if _angle_diff_deg(det_bearing, pole.get("bearing", 0.0)) > self.bearing_merge_tolerance:
                        continue
                    if abs(det_dist - pole.get("distance_m", 0.0)) > self.distance_delta_tolerance:
                        continue

                if d < best_dist:
                    best_dist = d
                    best_idx = i

            if best_idx >= 0:
                pole = poles[best_idx]
                total_conf = pole["confidence"] + det["score"]
                w_new = det["score"] / max(total_conf, 1e-6)
                w_old = pole["confidence"] / max(total_conf, 1e-6)
                pole["lat"] = pole["lat"] * w_old + det_lat * w_new
                pole["lon"] = pole["lon"] * w_old + det_lon * w_new
                pole["bearing"] = _circular_weighted_mean_deg(
                    pole.get("bearing", 0.0), det_bearing, w_old, w_new)
                pole["distance_m"] = pole["distance_m"] * w_old + det_dist * w_new
                pole["confidence"] = max(pole["confidence"], det["score"])
                pole["num_sightings"] += 1
                pole["sightings"].append(self._make_sighting(det))
                if det.get("crop_image"):
                    pole["crop_images"].append(det["crop_image"])
                if det.get("source_clip"):
                    pole["source_clips"].append(det["source_clip"])
                pole["_det_refs"].append({
                    "source_clip": det.get("source_clip"),
                    "clip_idx": det.get("clip_idx"),
                })
                if det_src:
                    pole["_source_keys"].add(det_src)
            else:
                poles.append({
                    "pole_id": None,
                    "lat": det_lat,
                    "lon": det_lon,
                    "confidence": det["score"],
                    "label": det["label"],
                    "distance_m": det_dist,
                    "bearing": det_bearing,
                    "num_sightings": 1,
                    "sightings": [self._make_sighting(det)],
                    "crop_images": [det["crop_image"]] if det.get("crop_image") else [],
                    "source_clips": [det["source_clip"]] if det.get("source_clip") else [],
                    "_tc": det["score"],
                    "_cat": det_cat,
                    "_source_keys": {det_src} if det_src else set(),
                    "_det_refs": [{
                        "source_clip": det.get("source_clip"),
                        "clip_idx": det.get("clip_idx"),
                    }],
                })

        before = len(sorted_dets)
        poles = self._sift_merge(poles)
        for p in poles:
            p.pop("_tc", None)
            p.pop("_cat", None)
            p.pop("_source_keys", None)
        print(f"  Dedup: {before} -> {len(poles)} poles")
        return poles

    def _sift_merge(self, poles: List[Dict]) -> List[Dict]:
        if len(poles) < 2:
            return poles

        sift = cv2.SIFT_create()
        flann = cv2.FlannBasedMatcher(
            dict(algorithm=1, trees=5), dict(checks=50),
        )

        descriptors = []
        for pole in poles:
            crops = pole.get("crop_images", [])
            if crops:
                crop = crops[0]
                arr = cv2.cvtColor(np.array(crop), cv2.COLOR_RGB2GRAY)
                _, desc = sift.detectAndCompute(arr, None)
                descriptors.append(desc)
            else:
                descriptors.append(None)

        merged = set()
        for i in range(len(poles)):
            if i in merged:
                continue
            for j in range(i + 1, len(poles)):
                if j in merged:
                    continue
                if poles[i].get("_cat") != poles[j].get("_cat"):
                    continue

                d = geopy_distance(
                    (poles[i]["lat"], poles[i]["lon"]),
                    (poles[j]["lat"], poles[j]["lon"]),
                ).meters
                if d > self.sift_merge_distance:
                    continue

                di, dj = descriptors[i], descriptors[j]
                if di is None or dj is None:
                    continue

                try:
                    matches = flann.knnMatch(di, dj, k=2)
                except cv2.error:
                    continue

                good = sum(
                    1 for m in matches
                    if len(m) == 2 and m[0].distance < 0.7 * m[1].distance
                )
                if good < self.sift_min_good_matches:
                    continue
                ratio = good / max(len(matches), 1)
                if ratio < self.sift_match_ratio:
                    continue

                merged.add(j)
                poles[i]["sightings"].extend(poles[j]["sightings"])
                poles[i]["crop_images"].extend(poles[j].get("crop_images", []))
                poles[i]["source_clips"].extend(poles[j].get("source_clips", []))
                poles[i]["_det_refs"].extend(poles[j].get("_det_refs", []))
                poles[i]["num_sightings"] += poles[j]["num_sightings"]
                poles[i]["confidence"] = max(poles[i]["confidence"], poles[j]["confidence"])
                pi_b = poles[i].get("bearing", 0.0)
                pj_b = poles[j].get("bearing", 0.0)
                poles[i]["bearing"] = _circular_weighted_mean_deg(
                    pi_b, pj_b, poles[i]["confidence"], poles[j]["confidence"])

        return [p for i, p in enumerate(poles) if i not in merged]

    # -----------------------------------------------------------------------
    # Cleanup
    # -----------------------------------------------------------------------

    @staticmethod
    def cleanup_internal_refs(poles: List[Dict]):
        """Remove heavy refs after S3 upload to free memory."""
        for pole in poles:
            pole.pop("_det_refs", None)
            pole.pop("crop_images", None)
            pole.pop("source_clips", None)
