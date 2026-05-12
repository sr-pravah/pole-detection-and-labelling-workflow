# UPPCL Pole Detection Pipeline V7

End-to-end ML pipeline for detecting, deduplicating, labelling, and quality-checking utility poles from 360-degree street-view panoramic imagery. Built for UPPCL (Uttar Pradesh Power Corporation Limited) pilot in Varanasi.

---

## Architecture Overview

```
Street-View Panos (S3)
        |
        v
  [1] ML Detection (predictor_v3.py + run_pipeline_v7.py)
        |
        v
  [2] S3 Artifact Upload (output_v7.py)          -->  S3: clips, crops, detection JSONs
        |
        v
  [3] DB Writer (db_writer_v7.py)                 -->  PostgreSQL: raw detections
        |
        v
  [4] Cross-Scene Dedup (dedup_cross_scene_v7.py) -->  PostgreSQL: deduped poles
        |
        v
  [5] Dashboard + Labelling Tool (pole-dashboard-3d)
        |
        v
  [6] Expert QC V1 + V2 (expert review workflow)
        |
        v
  [7] Training Data Builder (train_data_preprocess_v7.py)
        |
        v
  [8] Admin KPI Dashboard (expert-kpi)
        |
        v
  [9] Network Stitching (/network)     -->  pole_spans_v7 (PostGIS LineString)
```

See **`NETWORK_STITCHING.md`** and **`NETWORK_STITCHING_CONTEXT.md`** for the
full network-stitching feature (frontend + 5 API routes + `pole_spans_v7`
table + concurrency analysis + modification recipes).

---

## Components

### 1. ML Detection Pipeline

| File | Description |
|------|-------------|
| `predictor_v3.py` | Core detection model. Extracts perspective clips from equirectangular panos using `_equirect_to_perspective()`, runs OWL-ViT object detection, computes pole GPS via geometric projection. |
| `output_v7.py` | Generates per-pole S3 artifacts: clips with bounding boxes, tight crops, pano highlights, detection metadata JSONs. Uses `_clip_px_to_equirect_px()` for pano-level bbox reprojection. |
| `run_pipeline_v7.py` | Pipeline orchestrator. Queries the street-view image index from PostgreSQL, processes consecutive pano pairs, calls predictor + output + db_writer in sequence. Supports KML/polygon/bbox area filtering. |
| `db_writer_v7.py` | Writes raw detection results to PostgreSQL (`pole_detections_raw_v7`, `pole_sightings_v7`, `pole_artifacts_v7`). |

**Run:**
```bash
python3 run_pipeline_v7.py --kml runs/run1.kml
```

### 2. Cross-Scene Deduplication

| File | Description |
|------|-------------|
| `dedup_cross_scene_v7.py` | Merges raw pole detections across multiple pano scenes into unique physical poles using spatial proximity (cKDTree). Supports FULL (first run) and INCREMENTAL (subsequent runs) modes. Existing pole IDs and annotations are never modified. |

**Run:**
```bash
python3 dedup_cross_scene_v7.py
```

### 3. Training Data Preprocessor

| File | Description |
|------|-------------|
| `train_data_preprocess_v7.py` | Builds the `train_data_v7` table from labeller-annotated evidence. Re-extracts clean perspective clips from raw panos (no baked bounding boxes), computes corrected `pano_bbox` on the equirectangular image, and stores labels (pole type, material, transformer). |

**Known issue fixed:** The predictor's XMP heading parser (`[\d.]+`) silently drops negative `PoseHeadingDegrees` values. The preprocessor replicates this bug to achieve pixel-perfect clip re-extraction from existing data.

**Run:**
```bash
python3 train_data_preprocess_v7.py              # all labelled data
python3 train_data_preprocess_v7.py --limit 10   # first 10 only
python3 train_data_preprocess_v7.py --dry-run     # no DB writes
```

### 4. Shared Configuration

| File | Description |
|------|-------------|
| `config.json` | Single source of truth for DB credentials, S3 bucket names, pipeline constants. |
| `config.py` | Python wrapper that reads `config.json` with env var overrides. All Python modules import from here. |

**Priority:** Environment variables > `config.json` > hardcoded defaults

**Key settings:**
| Setting | Value |
|---------|-------|
| DB Host | `poles.cxom60eaapmu.ap-south-1.rds.amazonaws.com` |
| DB Name | `postgres` |
| S3 Artifacts | `pravah-mapping-model-outputs-prod-in` |
| S3 Panos | `pravah-measurementlabs-mapping-prod-in` |
| S3 Detection Prefix | `POLE_Detections_V7/` |
| S3 Training Prefix | `POLE_Train_V7/` |
| Clip Size | 1280px |
| FOV | 50 degrees |

---

## Web Dashboard (`pole-dashboard-3d/`)

Next.js 15 (App Router) application with Tailwind CSS. Serves the 3D map, labelling tool, expert QC, progress tracking, and admin KPI.

### Pages

| Route | File | Description | Access |
|-------|------|-------------|--------|
| `/` | `page.tsx` | 3D pole map with GeoJSON overlay, pole scorecard on click | All |
| `/label` | `label/page.tsx` | Labeller QC tool: select evidence photos, label pole type + material, submit/reject/skip | Labeller |
| `/expert` | `expert/page.tsx` | Expert QC V1: re-label poles from the expert review pool | Expert |
| `/expert-v2` | `expert-v2/page.tsx` | Expert QC V2: re-label same poles for self-consistency measurement | Expert |
| `/progress` | `progress/page.tsx` | Labelling ops dashboard: KPIs, per-labeller stats, ETA, charts | All |
| `/admin/expert-kpi` | `admin/expert-kpi/page.tsx` | Expert KPI dashboard: V1-vs-labeller agreement, V1-vs-V2 self-consistency, confusion matrices, daily trends | Admin |
| `/network` | `network/page.tsx` | Network Stitching: satellite map of accepted poles; click-click to create spans, click to delete. See `NETWORK_STITCHING.md`. | Labeller |

### API Routes

#### Authentication (`/api/auth/`)
| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/auth/login` | POST | Login with username/password (bcrypt). Returns session cookie. Role-based (admin/labeller/expert). |
| `/api/auth/logout` | POST | Clears session, records logout time, releases pole assignments. |
| `/api/auth/logout-beacon` | POST | Lightweight logout via `sendBeacon` on tab close. |
| `/api/auth/me` | GET | Returns current session user. |

#### Labeller Annotations (`/api/annotations/`)
| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/annotations/next` | GET | Assigns next unlabelled pole (`FOR UPDATE SKIP LOCKED`). Returns pole + S3 artifacts + presigned URLs. |
| `/api/annotations/save` | POST | Saves annotation (type, material, transformer) + evidence pairs (crop+clip with bbox metadata). |
| `/api/annotations/skip` | POST | Temporarily skips a pole (returns to queue after cooldown). |
| `/api/annotations/stats` | GET | Summary stats: total/accepted/rejected + per-labeller personal stats. |
| `/api/annotations/analytics` | GET | Detailed analytics: per-labeller breakdown, handling time, recent activity, session tracking. |
| `/api/annotations/init` | GET | Initializes DB schema (`ensureAnnotationSchema`). Called once per session. |
| `/api/annotations/export` | GET | Exports all annotations as JSON. |

#### Expert QC V1 (`/api/expert/`)
| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/expert/next` | GET | Assigns next pole from `expert_review_pool_v7`. Shows only the evidence images the original labeller selected. |
| `/api/expert/save` | POST | Saves expert label to `expert_annotations_v7`. |
| `/api/expert/skip` | POST | Releases assignment without saving. |
| `/api/expert/accuracy` | GET | Computes labeller-vs-expert agreement (type, material, transformer) + personal stats. |
| `/api/expert/kpi` | GET | Full KPI: V1/V2 pool stats, per-expert volumes, agreement metrics, confusion matrices, daily trends. |

#### Expert QC V2 (`/api/expert-v2/`)
| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/expert-v2/next` | GET | Assigns next pole from `expert_review_pool_v2_v7` (500 stratified poles). Any expert can label any pole. |
| `/api/expert-v2/save` | POST | Saves V2 label to `expert_annotations_v2_v7`. |
| `/api/expert-v2/skip` | POST | Releases V2 assignment. |

#### Network Stitching (`/api/network/`)
See `NETWORK_STITCHING.md` for the full feature overview and `NETWORK_STITCHING_CONTEXT.md` for the agent handoff (file map, API contracts, concurrency model, known gaps).

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/network/poles` | GET | All accepted poles (`pole_id`, `lat`, `lon`). |
| `/api/network/spans` | GET | All active spans with endpoint coordinates. |
| `/api/network/span` | POST | Create a span between two accepted poles. Pair is normalized (`pole_a < pole_b`), distance is haversine, PostGIS LineString stored. Upserts on conflict. |
| `/api/network/span` | DELETE | Hard-delete a span by pole pair. |
| `/api/network/pole-pano` | GET | Presigned S3 URLs for clip images of a pole (headings parsed from filename). |
| `/api/network/stats` | GET | Counters + pace/ETA: total/my spans, total km, isolated poles, spans-last-hour, secs-per-span, eta-hours. |

#### Dashboard Data (`/api/poles/`)
| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/poles` | GET | Returns all non-rejected deduped poles as GeoJSON for the 3D map. |
| `/api/poles/[id]` | GET | Returns single pole details for the scorecard. |
| `/api/guide-image/[name]` | GET | Serves static labelling guide images. |

### Core Libraries (`src/lib/`)

| File | Description |
|------|-------------|
| `db.ts` | PostgreSQL connection pool. Reads credentials from `config.json` or env vars. |
| `s3.ts` | S3 presigned URL generation and JSON object reading. |
| `auth.ts` | Session management with HMAC-SHA256 signed cookies. Role-based access (admin/labeller/expert). |
| `annotationsSchema.ts` | Idempotent DB schema creation for all annotation, session, and expert tables. |

### Components (`src/components/`)

| File | Description |
|------|-------------|
| `PoleMap3D.tsx` | 3D map visualization using deck.gl with pole markers colored by confidence. |
| `Scorecard.tsx` | Pole detail card showing metadata, sightings, and S3 image thumbnails. |
| `ImageGallery.tsx` | Image gallery component for pole artifacts. |

---

## Database Schema

### Detection Pipeline Tables

| Table | Rows | Description |
|-------|-----:|-------------|
| `pole_detections_raw_v7` | 1,007,072 | One row per unique raw pole detection |
| `pole_sightings_v7` | 1,394,181 | One row per detection sighting (same pole seen from multiple panos) |
| `pole_artifacts_v7` | 5,682,367 | S3 paths for all raw detection outputs |

### Deduplication Tables

| Table | Rows | Description |
|-------|-----:|-------------|
| `poles_deduped_v7` | 56,602 | Unique physical poles after spatial dedup |
| `pole_sightings_deduped_v7` | 525,910 | Sightings mapped to deduped poles |
| `pole_artifacts_deduped_v7` | 2,060,145 | Artifacts mapped to deduped poles |
| `dedup_merge_map_v7` | 356,533 | Raw-to-deduped pole ID mapping |

### Labelling Tables

| Table | Rows | Description |
|-------|-----:|-------------|
| `labellers_v7` | 70 | User accounts (admin/labeller/expert roles) |
| `labeller_sessions_v7` | 764 | Login/logout session tracking |
| `pole_annotations_v7` | 46,098 | Labeller annotations (type, material, transformer, status) |
| `pole_annotation_evidence_v7` | 118,160 | Evidence pairs: crop+clip S3 keys with bbox metadata |
| `pole_annotation_events_v7` | 118,703 | Audit trail of all labelling events |

### Expert QC Tables

| Table | Rows | Description |
|-------|-----:|-------------|
| `expert_review_pool_v7` | 24,861 | Poles assigned for expert review (V1) |
| `expert_annotations_v7` | 4,846 | Expert V1 labels |
| `expert_review_pool_v2_v7` | 500 | Stratified subset for V2 consistency check |
| `expert_annotations_v2_v7` | 0 | Expert V2 labels (for intra-rater reliability) |

### Training Data Table

| Table | Rows | Description |
|-------|-----:|-------------|
| `train_data_v7` | 6,450 | Clean clips + pano_bbox + labels for model training |

### Network Stitching Table

| Table | Description |
|-------|-------------|
| `pole_spans_v7` | One row per stitched span. `pole_a UUID < pole_b UUID` (CHECK + UNIQUE pair), `distance_m` haversine, `geom geometry(LineString,4326)` PostGIS, `labeller_id`, `created_at`, `deleted_at` (currently unused — DELETE is hard). Created by `ensureAnnotationSchema()` in `pole-dashboard-3d/src/lib/annotationsSchema.ts`. Requires PostGIS. |

---

## User Accounts

### Labellers
Standard labeller accounts (e.g., `user1`..`user5`, `labeller_resource_101`..`120`, `pravah-internal`). Login at `/label`.

### Experts
| Account | Login Page |
|---------|-----------|
| `expert1`..`expert5` | `/expert` (V1) or `/expert-v2` (V2) |

### Admin
| Account | Access |
|---------|--------|
| `admin` | All pages + `/admin/expert-kpi` |

---

## S3 Structure

### Detection Artifacts (`pravah-mapping-model-outputs-prod-in`)
```
POLE_Detections_V7/{pole_id}/
    pano_all_boxes_{pano_name}.jpg      # Pano with all detected poles boxed
    pano_highlight_{pano_name}.jpg      # Pano with THIS pole in red
    crop_01.jpg                         # Tight crop of pole
    clip_h270.jpg                       # Perspective clip with baked boxes
    detections_{pano_name}.json         # Detection metadata (bboxes, scores, pose)
```

### Training Data (`pravah-mapping-model-outputs-prod-in`)
```
POLE_Train_V7/{pole_id}/
    clean_clip_h270.jpg                 # Re-extracted clip WITHOUT baked boxes
```

### Raw Panoramas (`pravah-measurementlabs-mapping-prod-in`)
```
uppcl_pilot_varanasi/.../0000000069.jpg  # Original 11000x5500 equirectangular pano
```

---

## Running the Pipeline

### Prerequisites
- Python 3.10+ with `psycopg2`, `boto3`, `numpy`, `scipy`, `Pillow`
- Node.js 18+ with npm
- AWS credentials configured (for S3 access)
- PostgreSQL RDS instance (credentials in `config.json`)
- SSL certificate at path specified in `config.json`

### Step 1: Detect poles
```bash
python3 run_pipeline_v7.py --kml runs/run1.kml
```

### Step 2: Deduplicate
```bash
python3 dedup_cross_scene_v7.py
```

### Step 3: Start dashboard
```bash
cd pole-dashboard-3d
npm install
npm run build
SESSION_SECRET="your-secret" npx next start -H 0.0.0.0 -p 3000
```

### Step 4: Build training data (after labelling)
```bash
python3 train_data_preprocess_v7.py
```

---

## Key Design Decisions

1. **Baked boxes in clips**: The detection pipeline draws red/green bounding boxes directly on clip images before uploading to S3. Training data uses re-extracted clean clips from raw panos.

2. **Predictor regex bug**: `predictor_v3.py` line 306 uses `[\d.]+` which silently drops negative `PoseHeadingDegrees`. The training data preprocessor replicates this bug for pixel-perfect re-extraction. Fix: change to `[-\d.]+`.

3. **Concurrency**: All pole assignment queries use `FOR UPDATE SKIP LOCKED` to support 30+ simultaneous labellers without conflicts.

4. **Evidence lineage**: Every annotation stores explicit crop+clip pairs with bbox metadata in `pole_annotation_evidence_v7`, enabling full traceability from label to source image.

5. **Incremental processing**: Both dedup and training data scripts are idempotent and incremental (`ON CONFLICT DO NOTHING`).
