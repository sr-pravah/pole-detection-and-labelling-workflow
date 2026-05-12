import type { PoolClient } from "pg";

export const POLE_TYPES = ["HT", "LT", "Dual", "DTC"] as const;
export const POLE_MATERIALS = ["Concrete", "Wooden", "Steel", "Aluminum", "Steel/Aluminum"] as const;
export const HT_PATTERNS = ["ht_3_phase", "ht_double_circuit_3_phase"] as const;
export const LT_PATTERNS = ["lt_bundle_no_crossarm"] as const;
export const DUAL_PATTERNS = ["dual_ht_lt_3_phase"] as const;
export const EVIDENCE_FOR = ["transformer", "pole_type", "material", "other"] as const;

export async function ensureAnnotationSchema(client: PoolClient) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS pole_annotations_v7 (
      pole_id UUID NOT NULL REFERENCES poles_deduped_v7(pole_id) ON DELETE CASCADE,
      labeller_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('accepted', 'rejected')),
      pole_type TEXT CHECK (pole_type IN ('HT', 'LT', 'Dual', 'DTC')),
      pole_material TEXT CHECK (pole_material IN ('Concrete', 'Wooden', 'Steel', 'Aluminum', 'Steel/Aluminum')),
      crossarm_present BOOLEAN,
      ht_pattern TEXT CHECK (ht_pattern IN ('ht_3_phase', 'ht_double_circuit_3_phase')),
      lt_pattern TEXT CHECK (lt_pattern IN ('lt_bundle_no_crossarm')),
      dual_pattern TEXT CHECK (dual_pattern IN ('dual_ht_lt_3_phase')),
      transformer_present BOOLEAN NOT NULL DEFAULT false,
      transformer_reference_images TEXT[] NOT NULL DEFAULT '{}',
      notes TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      assigned_at TIMESTAMPTZ,
      PRIMARY KEY (pole_id, labeller_id),
      CHECK (
        transformer_present = false
        OR cardinality(transformer_reference_images) > 0
      )
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS pole_annotation_evidence_v7 (
      evidence_id BIGSERIAL PRIMARY KEY,
      pole_id UUID NOT NULL,
      labeller_id TEXT NOT NULL,
      annotation_version INTEGER NOT NULL,
      artifact_key TEXT NOT NULL,
      evidence_for TEXT NOT NULL CHECK (evidence_for IN ('transformer', 'pole_type', 'material', 'other')),
      evidence_metadata JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      FOREIGN KEY (pole_id, labeller_id)
        REFERENCES pole_annotations_v7(pole_id, labeller_id)
        ON DELETE CASCADE,
      UNIQUE (pole_id, labeller_id, annotation_version, artifact_key, evidence_for)
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS pole_annotation_events_v7 (
      event_id BIGSERIAL PRIMARY KEY,
      pole_id UUID NOT NULL,
      labeller_id TEXT NOT NULL,
      event_type TEXT NOT NULL CHECK (event_type IN ('assigned', 'saved', 'rejected', 'skipped', 'released')),
      metadata JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS pa_v7_labeller_status_idx
    ON pole_annotations_v7 (labeller_id, status, updated_at DESC);
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS pa_v7_status_idx
    ON pole_annotations_v7 (status, updated_at DESC);
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS paev_v7_pole_labeller_idx
    ON pole_annotation_evidence_v7 (pole_id, labeller_id, annotation_version);
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS paevents_v7_labeller_time_idx
    ON pole_annotation_events_v7 (labeller_id, created_at DESC);
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS poles_deduped_v7_assign_idx
    ON poles_deduped_v7 (assigned_to, assigned_at);
  `);


  await client.query(`
    CREATE TABLE IF NOT EXISTS labeller_sessions_v7 (
      session_id BIGSERIAL PRIMARY KEY,
      labeller_id TEXT NOT NULL,
      login_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      logout_at TIMESTAMPTZ,
      duration_minutes DOUBLE PRECISION GENERATED ALWAYS AS (
        CASE WHEN logout_at IS NOT NULL
          THEN EXTRACT(EPOCH FROM (logout_at - login_at)) / 60.0
          ELSE NULL
        END
      ) STORED
    );
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS labeller_sessions_v7_labeller_idx
    ON labeller_sessions_v7 (labeller_id, login_at DESC);
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS expert_review_pool_v7 (
      pole_id UUID PRIMARY KEY REFERENCES poles_deduped_v7(pole_id) ON DELETE CASCADE,
      original_labeller_id TEXT NOT NULL,
      original_pole_type TEXT,
      original_pole_material TEXT,
      assigned_to TEXT,
      assigned_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS expert_pool_v7_assign_idx
    ON expert_review_pool_v7 (assigned_to, assigned_at);
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS expert_annotations_v7 (
      pole_id UUID NOT NULL REFERENCES poles_deduped_v7(pole_id) ON DELETE CASCADE,
      expert_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('accepted', 'rejected')),
      pole_type TEXT CHECK (pole_type IN ('HT', 'LT', 'Dual', 'DTC')),
      pole_material TEXT CHECK (pole_material IN ('Concrete', 'Wooden', 'Steel', 'Aluminum', 'Steel/Aluminum')),
      transformer_present BOOLEAN NOT NULL DEFAULT false,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      assigned_at TIMESTAMPTZ,
      PRIMARY KEY (pole_id, expert_id)
    );
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS expert_ann_v7_expert_idx
    ON expert_annotations_v7 (expert_id, status);
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS expert_review_pool_v2_v7 (
      pole_id UUID PRIMARY KEY REFERENCES poles_deduped_v7(pole_id) ON DELETE CASCADE,
      expert_id_v1 TEXT NOT NULL,
      v1_pole_type TEXT,
      v1_pole_material TEXT,
      v1_transformer BOOLEAN DEFAULT false,
      assigned_to TEXT,
      assigned_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS expert_pool_v2_v7_assign_idx
    ON expert_review_pool_v2_v7 (assigned_to, assigned_at);
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS expert_annotations_v2_v7 (
      pole_id UUID NOT NULL REFERENCES poles_deduped_v7(pole_id) ON DELETE CASCADE,
      expert_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('accepted', 'rejected')),
      pole_type TEXT CHECK (pole_type IN ('HT', 'LT', 'Dual', 'DTC')),
      pole_material TEXT CHECK (pole_material IN ('Concrete', 'Wooden', 'Steel')),
      transformer_present BOOLEAN NOT NULL DEFAULT false,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      assigned_at TIMESTAMPTZ,
      PRIMARY KEY (pole_id, expert_id)
    );
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS expert_ann_v2_v7_expert_idx
    ON expert_annotations_v2_v7 (expert_id, status);
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS pole_spans_v7 (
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
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS pole_spans_v7_a_idx    ON pole_spans_v7 (pole_a);`);
  await client.query(`CREATE INDEX IF NOT EXISTS pole_spans_v7_b_idx    ON pole_spans_v7 (pole_b);`);
  await client.query(`CREATE INDEX IF NOT EXISTS pole_spans_v7_geom_idx ON pole_spans_v7 USING GIST (geom);`);
}
