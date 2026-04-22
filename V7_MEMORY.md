# V7 Pipeline Memory (Latest Decisions + Fix Log)

This file captures decisions and fixes that must be remembered for future sessions.

## Finalized Decisions

### Dedup decisions (authoritative)

- Dedup distance default: `50 ft`
- Raw pre-filter for dedup: `distance_m <= 35`
- Exclude light poles from dedup merge
- Merge condition is label-aware (same type/class only)
- Survivor location uses most confident pole location (not centroid)
- Incremental dedup is default for new batches
- Full dedup only when explicit reset is required

### Persistence decisions

- Dedup IDs must remain stable after labelling starts
- Incremental dedup must not invalidate existing annotations
- `labellers_v7` is the active auth table (not v3)
- Annotation lineage must be DB-persistent and training-usable

### UI/UX decisions for labelling

- Focus mode by default for high-image poles
- Show-all toggle remains available
- Hover on evidence thumbnail updates left large preview
- Evidence selection should be pair-based (crop + clip), not clip-only

## Security/Auth Fixes

### Session token signing

- Session token is HMAC-signed and verified
- Token validation uses timing-safe compare

### Session stability fixes

- Removed random per-process session secret behavior
- Session cookie no longer forced `Secure` in HTTP-only deployment
- Avoid running multiple app instances with conflicting session config

## Queue and Assignment Fixes

- `/api/annotations/next` uses lock-safe assignment
- stale assignment cleanup used operationally when needed
- save/skip enforce assignment ownership (`409` on mismatch)

## Lineage/Evidence Fixes (Critical)

`/api/annotations/save` now enforces pair evidence for accepted labels:

- `pole_type_references`: requires `crop_key` + `clip_key`
- `material_references`: requires `crop_key` + `clip_key`
- if transformer present, `transformer_references` also requires pair

The API persists pair metadata in `pole_annotation_evidence_v7` for all three evidence types:

- `crop_key`
- `clip_key`
- `clip_bbox`
- `pano_bbox`
- `score`
- `clip_size`

### What lineage now guarantees

- For selected QC evidence, we can reproduce exactly what labeller used:
  - selected crop (`crop_key`)
  - selected clip (`clip_key`)
  - clip-space bbox (`clip_bbox`)
  - pano-space bbox (`pano_bbox`)
- Reconstruction is possible even when clip images are baked with red/green boxes, because bbox metadata is stored separately.

## Recent Validation (5x scan requirement)

Performed repeated checks after final fixes:

- Build/type checks passed
- Lint checks passed on touched files
- 5 deterministic save-lineage scans passed:
  - clip-only bad payload rejected (`400`)
  - proper pair payload accepted (`200`)
  - evidence rows present for `material`, `pole_type`, `transformer`
  - metadata preserved with pair keys and bbox field
  - second save without assignment rejected (`409`)
  - assignment released post-save
- 5 queue scans (`next` + `skip`) passed with `200`

## New Workflow/Logic Decisions (Latest)

### Label steps simplified

- Removed pattern requirements from active QC flow
- Required labels now only:
  1. Pole Type
  2. Crossarm
  3. Transformer
  4. Material
  5. Finalize

### Evidence interaction

- Multi-select evidence is enabled for pole type / transformer / material
- Explicit Next buttons enforce stage progression with validation

### Ignore vs Reject split

- Ignore = temporary skip (returns later)
- Reject = wrong detection final state (`status='rejected'`)
- Added per-labeller skip cooldown in `/api/annotations/next` (prevents immediate same-pole reassignment)
- Dashboard pole APIs now hide rejected poles

## Box Color Meaning (must remember)

- Red/green boxes seen inside some clip images are baked by pipeline export in `output_v7.py`:
  - red = current pole in that clip
  - green = other detections
- Cyan/blue boxes are UI overlays drawn by dashboard.
- Current pipeline code remains with baked red/green (user explicitly requested revert).

## Reports Generated (Proof/Traceability)

These artifacts were generated and should be reused by next agent:

- `label_workflow_audit_report.json`
- `label_workflow_audit_report.pdf` (DB consistency checks)
- `qc_photo_proof_report.pdf` (selected transformer + rejected examples)
- `qc_pano_clip_box_proof_report.pdf` + `qc_pano_clip_box_proof_samples.json`
- `qc_clean_pano_lineage_report.pdf` + `qc_clean_pano_lineage_samples.json` (clean pano-focused proof)
- `qc_dotted_box_all_labelled/index.json` (bulk dotted-box generation index)

## Fast Reproduction Recipe (for next agent)

1. Query accepted evidence rows from:
   - `pole_annotations_v7` + `pole_annotation_evidence_v7`
2. Pull `clip_key`, `crop_key`, `clip_bbox`, `pano_bbox`
3. Resolve original pano from `pole_sightings_deduped_v7.source_image_key`
4. Draw boxes from stored metadata (not from baked visuals)
5. Export proofs as PDF/JSON for training audit trail

## Important Files Changed Recently

Within `pole-dashboard-3d`:

- `src/lib/auth.ts`
- `src/app/api/auth/login/route.ts`
- `src/app/api/annotations/save/route.ts`
- `src/app/label/page.tsx`

Documentation:

- `FINAL_ML_pipeline/V7_CONTEXT.md`
- `FINAL_ML_pipeline/V7_MEMORY.md`

## Current Credentials State

All users in `labellers_v7` were reset to:

- password: `pwd1234`

Known users:

- `admin`
- `labeller1`
- `labeller2`
- `labeller3`

## Tomorrow Resume Checklist

1. Ensure only one dashboard server is running on port `3000`
2. Login and test `/label` quickly with one annotation save
3. Keep dedup runs incremental unless explicit full reset is needed
4. If queue appears empty unexpectedly, check stale assignments first
5. If latency spikes on `/api/annotations/next`, it is usually heavy artifact/presign load, not logic corruption
