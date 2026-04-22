# V7 Pole Pipeline Context (Current Snapshot)

## Scope

This file is the current handoff context for:

- V7 detection + dedup pipeline
- `pole-dashboard-3d` dashboard
- labelling workflow with lineage-preserving evidence

Workspace root:

`/home/ubuntu/genesis_corrected/FINAL_ML_pipeline`

## Active App

Primary app used now:

`/home/ubuntu/genesis_corrected/FINAL_ML_pipeline/pole-dashboard-3d`

Runs on port `3000`.

## Current Dedup Logic (V7)

Script:

`/home/ubuntu/genesis_corrected/FINAL_ML_pipeline/dedup_cross_scene_v7.py`

Current behavior:

- Greedy KDTree absorption (no transitive DBSCAN chaining)
- Merge only when same normalized label class
- Exclude light poles from merge logic
- Raw pole noise filter before clustering: `distance_m <= 35.0`
- Default merge distance: `50 ft`
- Deduped pole location is **most confident member location** (not centroid)
- Incremental mode preserves existing dedup IDs and downstream annotations

Recommended commands:

```bash
cd /home/ubuntu/genesis_corrected/FINAL_ML_pipeline

# first run or full reset of deduped tables only
python3 dedup_cross_scene_v7.py --full --distance-ft 50 --max-raw-distance-m 35

# daily/subsequent batches
python3 dedup_cross_scene_v7.py --distance-ft 50 --max-raw-distance-m 35
```

## Core V7 Tables In Use

Raw:

- `pole_detections_raw_v7`
- `pole_sightings_v7`
- `pole_artifacts_v7`

Deduped:

- `poles_deduped_v7`
- `pole_sightings_deduped_v7`
- `pole_artifacts_deduped_v7`
- `dedup_merge_map_v7`

Labelling/auth:

- `labellers_v7`
- `pole_annotations_v7`
- `pole_annotation_evidence_v7`
- `pole_annotation_events_v7`

## Dashboard + Labelling (Current State)

Main features currently live:

- 3D pole map + scorecard UI in `pole-dashboard-3d`
- Label page: `/label`
- Auth with signed cookie session
- Concurrency-safe assignment queue via `FOR UPDATE SKIP LOCKED`
- Assign timeout logic in `next` route
- Lineage export/stats APIs

Important recent behavior updates:

- Session cookie is now compatible with HTTP deployment (no forced secure flag)
- Session signing secret is stable (prevents random session invalidation)
- Multiple app servers issue addressed; use only one active server on `3000`

## Evidence/Lineage Contract (Important)

For accepted annotations:

- `pole_type` requires pair evidence
- `pole_material` requires pair evidence
- if `transformer_present = true`, transformer also requires pair evidence

Pair evidence means:

- `crop_key` + `clip_key` must both exist
- metadata includes `clip_bbox`, `pano_bbox`, `score`, `clip_size` when available

Persisted in `pole_annotation_evidence_v7` under:

- `evidence_for = 'pole_type'`
- `evidence_for = 'material'`
- `evidence_for = 'transformer'`

UI now shows pair cards (crop + clip with bbox overlay) for all three categories.

## QC Lineage Reconstruction (Authoritative)

This is the key training handshake between labeller choices and model geometry:

- Labeller selects evidence pairs in UI (`crop + clip`) for:
  - `pole_type`
  - `transformer` (when present)
  - `material`
- Backend stores the exact lineage in `pole_annotation_evidence_v7.evidence_metadata`:
  - `crop_key`
  - `clip_key`
  - `clip_bbox`
  - `pano_bbox`
  - `clip_size`
  - `score`

This allows downstream reconstruction of the same object region the labeller used:

- On selected clip: draw box from `clip_bbox`
- On original pano: draw box from `pano_bbox`

Important nuance:

- Existing clip artifacts can contain baked red/green boxes from pipeline export.
- Even if clips are baked, lineage is still reconstructable from metadata and can be re-rendered cleanly on raw pano.

## Current Label Workflow (Simplified)

Live workflow now is strictly:

1. Pole Type (with evidence selection)
2. Crossarm
3. Transformer (with evidence if present)
4. Material (with evidence)
5. Finalize

Pattern labeling (HT/LT/Dual pattern buttons) has been removed from UI flow/requirements.

Additional behavior:

- Multi-select evidence is enabled
- Explicit Next-stage buttons gate progression
- Ignore and Reject are separate actions
- Ignore has cooldown in queue assignment (same labeller does not immediately get same pole again)

## Reject vs Ignore Semantics

- Ignore (`skip`): releases assignment; pole returns later
- Reject (`status='rejected'`): marks wrong detection final for QC flow
- Dashboard pole APIs now exclude poles with rejected status

## Generated Proof Artifacts (Current Session)

These files were generated to prove lineage capture and reconstruction:

- `FINAL_ML_pipeline/label_workflow_audit_report.json`
- `FINAL_ML_pipeline/label_workflow_audit_report.pdf`
- `FINAL_ML_pipeline/qc_photo_proof_report.pdf`
- `FINAL_ML_pipeline/qc_pano_clip_box_proof_report.pdf`
- `FINAL_ML_pipeline/qc_pano_clip_box_proof_samples.json`
- `FINAL_ML_pipeline/qc_clean_pano_lineage_report.pdf`
- `FINAL_ML_pipeline/qc_clean_pano_lineage_samples.json`

Asset folders:

- `FINAL_ML_pipeline/qc_report_assets`
- `FINAL_ML_pipeline/qc_pano_clip_assets`
- `FINAL_ML_pipeline/qc_clean_pano_proof_assets`
- `FINAL_ML_pipeline/qc_dotted_box_all_labelled` (bulk dotted-box exports + `index.json`)

## Label UI UX Improvements Added

- Focus mode for clips (smart shortlist, default ~12)
- Show-all toggle to access complete set
- Hovering thumbnail can drive left large preview
- Evidence selections visually highlighted on clip strip

## Known Operational Note

`/api/annotations/next` can be slower for poles with many artifacts/options because it resolves many presigned URLs and reads JSON objects. Logic is valid; latency can spike for heavy poles.

## Restart Commands

```bash
cd /home/ubuntu/genesis_corrected/FINAL_ML_pipeline/pole-dashboard-3d
npm run build
npm run start -- -H 0.0.0.0 -p 3000
```

## Login (current reset)

Users exist in `labellers_v7`:

- `admin`
- `labeller1`
- `labeller2`
- `labeller3`

Current password reset applied: `pwd1234`.

## Fast Health Checks

```bash
curl -s -X POST http://127.0.0.1:3000/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"username":"admin","password":"pwd1234"}'
```

Then verify:

- `GET /api/auth/me`
- `GET /api/annotations/next`

Both should return `200` with valid user/pole payload.
