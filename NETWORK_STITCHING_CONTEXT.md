# Network Stitching — Agent Context

Handoff context for working on the pole network stitching feature. Pairs with
`NETWORK_STITCHING.md` (overview). Read this when modifying any
`/network` page or `/api/network/*` route.

Workspace root: `/home/ubuntu/genesis_corrected/FINAL_ML_pipeline`
App: `pole-dashboard-3d` (Next.js 14 app-router, port 3000)
Commit that introduced this feature: `8b23dba`

---

## File map (absolute paths)

```
pole-dashboard-3d/
├── src/app/network/page.tsx
│      Single client component. DeckGL + maplibre. All UI state.
│
├── src/app/api/network/
│   ├── poles/route.ts        GET  — list accepted poles
│   ├── spans/route.ts        GET  — list active spans (with endpoint coords)
│   ├── span/route.ts         POST — create span; DELETE — remove span
│   ├── pole-pano/route.ts    GET  — presigned clip URLs for one pole
│   └── stats/route.ts        GET  — aggregate counters + pace/ETA
│
└── src/lib/
    ├── annotationsSchema.ts  ensureAnnotationSchema() — defines pole_spans_v7
    ├── db.ts                 pg Pool (shared)
    ├── auth.ts               getSessionUser() — cookie-based session
    └── s3.ts                 presignedUrl()
```

Schema initialization runs via `GET /api/annotations/init` (called by the page
on first load). It is idempotent — `CREATE TABLE IF NOT EXISTS`,
`CREATE INDEX IF NOT EXISTS`.

---

## Data flow

```
   poles_deduped_v7 ◄──────┐
        ▲                  │ FK
        │ JOIN             │
        │                  │
   pole_annotations_v7     │
   (status='accepted')     │
        │                  │
        │ filter           │
        ▼                  │
  GET /api/network/poles   │       GET /api/network/spans
        │                  │              │
        ▼                  │              ▼
   red dots on map ──── click─click ─► POST /api/network/span
        ▲                  │              │
        │                  └────── pole_spans_v7 (geom, distance_m)
        │                          │
        │                          ▼
        └──────────── GET /api/network/stats
                       (computes pace, ETA, isolated count)
```

---

## Database

### `pole_spans_v7` (created by `annotationsSchema.ts`)

| Column        | Type                          | Notes |
|---------------|-------------------------------|-------|
| `span_id`     | `UUID` PK, default `gen_random_uuid()` | |
| `pole_a`      | `UUID NOT NULL`, FK → `poles_deduped_v7(pole_id)` | always lexicographically smaller |
| `pole_b`      | `UUID NOT NULL`, FK → `poles_deduped_v7(pole_id)` | always lexicographically larger |
| `labeller_id` | `TEXT NOT NULL` | who created or last touched the row |
| `distance_m`  | `DOUBLE PRECISION` | haversine, computed server-side |
| `geom`        | `geometry(LineString, 4326)` | PostGIS, `ST_MakeLine(A, B)` |
| `created_at`  | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | |
| `deleted_at`  | `TIMESTAMPTZ DEFAULT NULL` | **declared but never set** — DELETE is hard delete today |

Constraints / indexes:

- `CHECK (pole_a < pole_b)` — guarantees normalized pair order in DB
- `UNIQUE (pole_a, pole_b)` — prevents physical duplicates
- B-tree indexes on `pole_a`, `pole_b`
- GIST index on `geom` for future spatial queries (not used yet)

### Reads from other tables

- `poles_deduped_v7` — lat/lon of every pole
- `pole_annotations_v7` — to filter on `status = 'accepted'`
- `pole_artifacts_deduped_v7` — for the pano viewer (`artifact_type = 'clip'`, S3 key pattern `…/clip_h{heading}.jpg`)

PostgreSQL `postgis` extension must be enabled.

---

## API contracts

### `GET /api/network/poles`

Auth: required.
Response 200:
```json
{ "poles": [ { "pole_id": "uuid", "lat": 25.31, "lon": 82.98 }, … ] }
```

### `GET /api/network/spans`

Auth: required.
Response 200:
```json
{ "spans": [
  {
    "span_id": "uuid",
    "pole_a": "uuid", "pole_b": "uuid",
    "distance_m": 42.3,
    "labeller_id": "alice",
    "lat_a": 25.31, "lon_a": 82.98,
    "lat_b": 25.32, "lon_b": 82.99
  },
  …
] }
```
Filters `deleted_at IS NULL`. Ordered by `created_at DESC`.

### `POST /api/network/span`

Auth: required.
Request:
```json
{ "pole_a": "uuid", "pole_b": "uuid" }
```
Validation: both UUIDs (regex), not equal, both must exist with `status='accepted'`.
Behavior: pair is normalized (`pole_a < pole_b`), distance computed via
haversine, `INSERT … ON CONFLICT (pole_a, pole_b) DO UPDATE` overwrites
`labeller_id`, `distance_m`, `geom`.
Response 200: `{ "ok": true, "distance_m": 42.3 }`
Errors: 400 (bad input / poles not accepted), 401, 500.

### `DELETE /api/network/span`

Auth: required.
Request: `{ "pole_a": "uuid", "pole_b": "uuid" }`
Behavior: hard delete on the normalized pair. Idempotent.
Response 200: `{ "ok": true }`

### `GET /api/network/pole-pano?pole_id=<uuid>`

Auth: required.
Response 200:
```json
{ "clips": [ { "heading": 0,   "url": "https://…signed…" },
             { "heading": 90,  "url": "…" }, … ] }
```
Heading parsed from S3 key with `regexp_replace(s3_key, '.*clip_h([0-9]+)\.jpg$', '\1')::int`.
Presigned URLs have a 1 hr expiry.

### `GET /api/network/stats`

Auth: required.
Response 200:
```json
{
  "total_spans": 1234,
  "my_spans": 87,
  "total_km": 42.5,
  "isolated_poles": 312,
  "total_accepted_poles": 1855,
  "spans_last_hour": 14,
  "my_spans_last_hour": 5,
  "secs_per_span": 257,
  "eta_hours": 11.1
}
```

Pace logic:
- `spans_last_hour >= 2` → `secs_per_span = 3600 / spans_last_hour`
- else if `total_spans > 0` → `secs_per_span = oldest_active_span_age / total_spans`
- else `null`

ETA logic:
- `eta_hours = ceil(isolated_poles / 2) * secs_per_span / 3600` when both available

---

## Concurrency analysis (load-bearing — read before modifying)

### Protections that exist

| Hazard | Mechanism |
|--------|-----------|
| Two labellers create same physical pair | `UNIQUE (pole_a, pole_b)` + `CHECK (pole_a < pole_b)` + frontend pair normalization in `network/page.tsx:184-231` + backend re-normalization in `span/route.ts:42`. Second POST hits `ON CONFLICT DO UPDATE`. |
| INSERT partial failure | POST wraps the validation SELECT + INSERT in `BEGIN…COMMIT` with `ROLLBACK` on exception. `client.release()` in `finally`. (`span/route.ts:46-95`) |
| Self-span | Rejected with 400 in `span/route.ts:40`. |
| Non-UUID input | Regex check in `span/route.ts:38, 110`. |
| Un-authenticated access | `getSessionUser()` guards every handler. |
| Same-labeller rapid double-click | `busy` state in `network/page.tsx:186` short-circuits before the second POST. |
| Multi-labeller visibility lag | 4 s `setInterval` poll of `/spans` + `/stats` in `network/page.tsx:157-165` (with `syncingRef` re-entrancy guard). |
| Concurrent DELETE | DB-level — `DELETE` on a missing row is a no-op. Idempotent. |

### Known gaps (read before adding multi-labeller features)

1. **Silent attribution overwrite.** When two labellers stitch the same pair,
   `ON CONFLICT DO UPDATE` sets `labeller_id = EXCLUDED.labeller_id` — the
   second labeller silently overwrites the first one's credit. UI shows
   success to both. (`span/route.ts:80-83`) If you want first-writer-wins,
   change to `ON CONFLICT DO NOTHING RETURNING span_id` and inspect the
   `rowCount` to tell the second caller "already exists".

2. **Hard delete with no audit trail.** Schema declares `deleted_at` and reads
   filter `WHERE deleted_at IS NULL`, but DELETE is `DELETE FROM …`, not
   `UPDATE … SET deleted_at = NOW()`. (`span/route.ts:115-119` vs
   `annotationsSchema.ts:187`) Two labellers can flap delete/recreate with
   no history. **One-line fix:** switch to `UPDATE pole_spans_v7 SET
   deleted_at = NOW() WHERE pole_a=$1 AND pole_b=$2 AND deleted_at IS NULL`.
   Consider also adding a `deleted_by TEXT` column.

3. **No row locks during validation.** The `SELECT … WHERE status='accepted'`
   runs at READ COMMITTED with no `FOR UPDATE`. A pole's annotation status can
   change between SELECT and INSERT. No FK from `pole_spans_v7` to
   `pole_annotations_v7`, so spans persist when poles are un-accepted later.

4. **No optimistic concurrency token / etag** on DELETE. If labeller A renders
   a span at T=0, labeller B replaces it at T=2, and A clicks delete at T=4,
   A's DELETE removes B's (logically different) span without knowing.
   Mitigation if it matters: include `span_id` in the DELETE request and key
   the delete on `span_id`, not the pair.

5. **No real-time push.** 4 s polling is the only sync. For high-traffic
   sessions, consider SSE or a Postgres `LISTEN/NOTIFY` bridge.

6. **No rate limit / idempotency key.** POST is idempotent under
   `ON CONFLICT`, so retries are safe. DELETE retries after a recreate would
   delete the new span.

---

## State machine — page

```
        ┌────────────────────────────────────────────────────┐
        │                                                    │
        ▼                                                    │
  [idle]  ── click pole A ──►  [pendingA]                    │
   │  ▲                          │  │                        │
   │  │                          │  └─ click same pole ──────┘
   │  │                          │
   │  │  click empty/Esc ────────┘
   │  │                          │
   │  │      click pole B ───────▼
   │  │                       POST /span ── ok ──► refresh ──┐
   │  │                          │                            │
   │  │                          └── err ─► error toast ──────┤
   │  │                                                       │
   │  └─────────────────────────────────────────────────────  │
   │                                                          │
   └─ click green span ─► DELETE /span ── ok ──► refresh ─────┘
```

State variables that matter (`network/page.tsx`):

- `pendingA: Pole | null` — selected first pole
- `pendingAAt: ref<number | null>` — wall-clock ms for click-timing pace
- `spanTimings: ref<number[]>` — rolling last-10 click-to-click samples
- `busy: boolean` — gate against double-fire on the same machine
- `syncingRef: ref<boolean>` — gate against overlapping 4 s polls
- `hoveredSpan`, `hoveredPole` — for hover colors and the live preview line

---

## Common modification recipes

### Add a "span already exists" warning

In `span/route.ts`, change the upsert to:

```ts
const result = await client.query(
  `INSERT INTO pole_spans_v7 (pole_a, pole_b, labeller_id, distance_m, geom)
   VALUES ($1::uuid, $2::uuid, $3, $4,
           ST_SetSRID(ST_MakeLine(ST_MakePoint($5,$6), ST_MakePoint($7,$8)), 4326))
   ON CONFLICT (pole_a, pole_b) DO NOTHING
   RETURNING span_id`,
  […]
);
const created = result.rowCount > 0;
// fetch existing labeller_id if !created and return it
```

Then surface `{ created: false, existing_labeller }` in the page toast.

### Switch DELETE to soft-delete

In `span/route.ts`:

```ts
await pool.query(
  `UPDATE pole_spans_v7
   SET deleted_at = NOW()
   WHERE pole_a = $1::uuid AND pole_b = $2::uuid AND deleted_at IS NULL`,
  [pole_a, pole_b],
);
```

Reads already filter `deleted_at IS NULL`, so no other changes are needed.
For attribution, add a `deleted_by TEXT` column via `annotationsSchema.ts`
(`ALTER TABLE pole_spans_v7 ADD COLUMN IF NOT EXISTS deleted_by TEXT`).

### Add a new top-bar stat pill

1. Add the SQL aggregate in `stats/route.ts`.
2. Extend the `Stats` interface in `network/page.tsx`.
3. Add a `<StatPill … />` in the top bar.

### Render spans differently per labeller

Currently `getColor` in `spanLayer` is uniform. Switch to a hashed colour by
`labeller_id` if you need per-labeller visualization — the `labeller_id` is
already returned from `/api/network/spans`.

---

## Dependencies introduced

- `@deck.gl/react`, `@deck.gl/layers` — already in package.json prior to this
  feature (used by main 3D map). The stitching page only adds usage; no new
  install needed.
- `react-map-gl/maplibre` — already present.
- PostGIS — must be enabled in the target Postgres. Most existing tables
  (`poles_deduped_v7` etc.) do not strictly require it; this feature does.
- **`NEXT_PUBLIC_MAPBOX_TOKEN` env var** — required. A Mapbox public token
  (`pk.*` prefix) used as the satellite raster tile source in
  `network/page.tsx`. Set in `pole-dashboard-3d/.env.local`. Secret (`sk.*`)
  tokens must never be placed here — `NEXT_PUBLIC_*` vars are inlined into
  the client bundle.

---

## Not in scope (deliberately)

- Auto-stitching by nearest-neighbour (would be a separate batch job; this
  tool is the manual ground-truth UI).
- Span types (overhead vs. underground, voltage class, phase count) — none
  modelled today. Add columns to `pole_spans_v7` if needed.
- Linking spans to images / artifacts. The `pole_artifacts_deduped_v7` table
  is only consulted for the per-pole pano viewer, not per-span evidence.
- Cycle / topology validation (e.g. preventing closed loops in a radial feed).
- Export to GeoJSON / shapefile for downstream GIS tools (would be a
  read-only endpoint over `pole_spans_v7.geom`).

---

## Quick sanity checks

```sql
-- All spans in the network
SELECT count(*) FROM pole_spans_v7 WHERE deleted_at IS NULL;

-- Per-labeller leaderboard
SELECT labeller_id, count(*) AS spans, round(sum(distance_m)/1000.0, 1) AS km
FROM pole_spans_v7 WHERE deleted_at IS NULL
GROUP BY labeller_id ORDER BY spans DESC;

-- Isolated accepted poles (not on any active span)
SELECT count(*) FROM poles_deduped_v7 p
WHERE EXISTS (SELECT 1 FROM pole_annotations_v7 a
              WHERE a.pole_id = p.pole_id AND a.status = 'accepted')
  AND NOT EXISTS (SELECT 1 FROM pole_spans_v7 s
                  WHERE (s.pole_a = p.pole_id OR s.pole_b = p.pole_id)
                    AND s.deleted_at IS NULL);

-- Export network as GeoJSON
SELECT json_build_object(
  'type', 'FeatureCollection',
  'features', json_agg(json_build_object(
    'type', 'Feature',
    'geometry', ST_AsGeoJSON(geom)::json,
    'properties', json_build_object('span_id', span_id,
                                    'distance_m', distance_m,
                                    'labeller_id', labeller_id)
  ))
)
FROM pole_spans_v7 WHERE deleted_at IS NULL;
```
