# Pole Network Stitching

Map-based UI for labellers to manually connect accepted poles into the
distribution network. Sits downstream of the V7 detection + dedup + expert-QC
pipeline: once a pole is `status = 'accepted'` in `pole_annotations_v7`, it
appears as a clickable dot on the stitching map. Two clicks create a span.

Live route: `/network` (in `pole-dashboard-3d`, port 3000).

---

## Architecture

```
poles_deduped_v7  ──┐
                    │
pole_annotations_v7 ┼─► /api/network/poles ──► red dots on map
   (status =        │
    'accepted')     │
                    │
pole_spans_v7  ─────┴─► /api/network/spans ──► green lines on map
                        /api/network/stats ──► top-bar pills (pace, ETA)

User click (pole A) ──► pendingA
User click (pole B) ──► POST /api/network/span  ──► INSERT pole_spans_v7
                                                    (haversine distance,
                                                     PostGIS LineString)

User click (green line)
              ──► DELETE /api/network/span   ──► hard DELETE row
```

Every 4 s the page re-fetches `/spans` + `/stats` so multiple labellers see
each other's work in near-real-time.

---

## Components

### Frontend

| File | Description |
|------|-------------|
| `pole-dashboard-3d/src/app/network/page.tsx` | Single-page DeckGL + maplibre satellite map. Renders accepted poles (red dots), existing spans (green lines), pending-A highlight (yellow), live preview line on hover. Handles two-click span creation, span deletion, login, escape-to-cancel, rolling 10-click pace tracker, ETA calculation, 4 s polling. |

### Backend APIs (all session-auth gated)

| Route | Method | Purpose |
|-------|--------|---------|
| `pole-dashboard-3d/src/app/api/network/poles/route.ts`     | GET            | Lists every accepted pole (`pole_id`, `lat`, `lon`). |
| `pole-dashboard-3d/src/app/api/network/spans/route.ts`     | GET            | Lists every active span with both endpoints' lat/lon. |
| `pole-dashboard-3d/src/app/api/network/span/route.ts`      | POST + DELETE  | Create / delete a single span. Validates both poles accepted, normalizes pair order, computes haversine distance, stores PostGIS `LineString`. |
| `pole-dashboard-3d/src/app/api/network/pole-pano/route.ts` | GET            | Returns presigned S3 URLs for the clip images of a pole (heading parsed from `clip_h{N}.jpg` filename). Used by the pano viewer state on the page. |
| `pole-dashboard-3d/src/app/api/network/stats/route.ts`     | GET            | Aggregate counters: `total_spans`, `my_spans`, `total_km`, `isolated_poles`, `total_accepted_poles`, `spans_last_hour`, `secs_per_span`, `eta_hours`. |

### Database

| File | Description |
|------|-------------|
| `pole-dashboard-3d/src/lib/annotationsSchema.ts` | Idempotent `ensureAnnotationSchema()` that creates `pole_spans_v7` (PostGIS `LineString`, unique pair, normalized order check, soft-delete column, GIST geom index). Invoked by `/api/annotations/init`, which the page calls once on login. |

---

## Database table

```sql
CREATE TABLE pole_spans_v7 (
  span_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pole_a      UUID NOT NULL REFERENCES poles_deduped_v7(pole_id),
  pole_b      UUID NOT NULL REFERENCES poles_deduped_v7(pole_id),
  labeller_id TEXT NOT NULL,
  distance_m  DOUBLE PRECISION,
  geom        geometry(LineString, 4326),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at  TIMESTAMPTZ DEFAULT NULL,
  CHECK (pole_a < pole_b),
  UNIQUE (pole_a, pole_b)
);
CREATE INDEX pole_spans_v7_a_idx    ON pole_spans_v7 (pole_a);
CREATE INDEX pole_spans_v7_b_idx    ON pole_spans_v7 (pole_b);
CREATE INDEX pole_spans_v7_geom_idx ON pole_spans_v7 USING GIST (geom);
```

Created automatically the first time anyone visits `/network` (the page calls
`/api/annotations/init` which runs `ensureAnnotationSchema()`).

**Requires** the PostgreSQL `postgis` extension to be enabled in the target
database.

---

## How a labeller uses it

1. Visit `http://<dashboard-host>:3000/network`.
2. Sign in (same `labellers_v7` credentials as the rest of the dashboard).
3. Map opens centered on Varanasi (lon `82.9831`, lat `25.3138`, zoom 16) with
   accepted poles drawn as red dots.
4. Click a red pole → it turns yellow ("pendingA"). A status bar appears.
5. Click any other red pole → a green line is drawn, distance is computed,
   row is inserted into `pole_spans_v7`. Toast shows `+ {N}m span created`.
6. Esc, the **Cancel** button, or clicking empty map clears the pending pole.
7. Hover an existing green span → it turns red. Click → hard delete.
8. Top bar shows: total/my spans, network km, % stitched, isolated poles,
   live pace (rolling 10 click-to-click samples), ETA.

---

## Run / deploy

The stitching UI is part of `pole-dashboard-3d`. Standard Next.js dev:

```bash
cd /home/ubuntu/genesis_corrected/FINAL_ML_pipeline/pole-dashboard-3d
npm run dev          # localhost:3000  → /network
# or for prod
npm run build && npm start
```

**Required env var:** `NEXT_PUBLIC_MAPBOX_TOKEN` must be set to a Mapbox
public token (starts with `pk.`) in `pole-dashboard-3d/.env.local`. It is
read at build/runtime by `network/page.tsx` and used purely as the
satellite raster tile source. The page falls back to an empty string and
satellite tiles will fail to load if it is unset.

Get a token at https://account.mapbox.com/access-tokens/ — the default
public token issued by Mapbox is sufficient. Do **not** use a secret
(`sk.*`) token; only `pk.*` tokens are safe to ship in client JS.

---

## Pace / ETA logic (top bar + bottom-right progress card)

- **Local pace** (preferred): rolling average of last ≤ 10 click-to-click
  intervals on the current labeller's machine. Samples < 500 ms are dropped as
  accidental double-clicks.
- **Server pace** (fallback, from `/api/network/stats`):
  1. If ≥ 2 spans were created in the last 60 minutes → `3600 / spans_last_hour`.
  2. Else → `oldest_active_span_age_seconds / total_spans`.
- **ETA** = `ceil(isolated_poles / 2) * secs_per_span / 3600`. The `/2` assumes
  each span removes two poles from the "isolated" set (typical in a tree
  network; an over-estimate near loops or dead-end taps).

---

## Concurrency model (multi-labeller)

Brief — see `NETWORK_STITCHING_CONTEXT.md` for the full picture.

**Safe:** Physical duplicates (UNIQUE constraint + `CHECK (pole_a < pole_b)`
+ frontend pair-normalization), atomic POST (`BEGIN/COMMIT`, `ROLLBACK` on
error), authentication on every endpoint, same-labeller double-click guard
(`busy` flag).

**Not handled:**
- Two labellers stitching the same pair: second one's
  `ON CONFLICT DO UPDATE` silently overwrites the first one's `labeller_id`,
  no UI feedback.
- DELETE is a **hard delete** despite `deleted_at` column existing — no audit
  trail, no undo.
- No row locks on `pole_annotations_v7.status` during span creation; the
  status can change between SELECT and INSERT.
- No `FOR UPDATE` / no version token / no etag.

---

## Related docs

- `README.md` — overall V7 pipeline (detection → dedup → label → expert QC → training).
- `V7_CONTEXT.md` — current handoff context for the broader V7 pipeline.
- `NETWORK_STITCHING_CONTEXT.md` — full agent-onboarding context for this feature (file paths, API contracts, concurrency analysis, known gaps).
