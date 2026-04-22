"use client";

import { useEffect, useState } from "react";
import ImageGallery from "./ImageGallery";
import { LABEL_COLORS_HEX, LABEL_SHORT } from "./PoleMap3D";

interface PoleDetail {
  pole_id: string;
  lat: number;
  lon: number;
  confidence: number;
  label: string;
  label_class: string;
  distance_m: number;
  num_sightings: number;
  merged_count: number;
  s3_folder: string;
  created_at: string;
}

interface Sighting {
  sighting_id: string;
  source_image_key: string;
  heading: number;
  score: number;
  label: string;
  distance_m: number;
  bbox_x1: number;
  bbox_y1: number;
  bbox_x2: number;
  bbox_y2: number;
}

interface Artifact {
  artifact_id: string;
  type: string;
  key: string;
  url: string;
}

interface Props {
  poleId: string;
  onClose: () => void;
}

function Stat({ label, value, color, large }: { label: string; value: React.ReactNode; color?: string; large?: boolean }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-[10px] text-zinc-600 uppercase tracking-wider">{label}</span>
      <span className={`${large ? "text-lg" : "text-sm"} font-semibold tabular-nums`} style={color ? { color } : undefined}>
        {value}
      </span>
    </div>
  );
}

export default function Scorecard({ poleId, onClose }: Props) {
  const [data, setData] = useState<{ pole: PoleDetail; sightings: Sighting[]; artifacts: Artifact[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    setError(null);
    fetch(`/api/poles/${poleId}`)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => { setData(d); setLoading(false); })
      .catch((e) => { setError(e.message); setLoading(false); });
  }, [poleId]);

  if (loading) {
    return (
      <div className="w-[440px] h-full glass-panel border-l border-white/5 flex items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="w-7 h-7 border-2 border-zinc-700 border-t-emerald-400 rounded-full animate-spin" />
          <span className="text-xs text-zinc-600 tracking-wider uppercase">Loading...</span>
        </div>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="w-[440px] h-full glass-panel border-l border-white/5 p-6">
        <p className="text-red-400 text-sm">{error || "Failed to load"}</p>
        <button onClick={onClose} className="mt-4 text-xs text-zinc-500 hover:text-white">Close</button>
      </div>
    );
  }

  const { pole, sightings, artifacts } = data;
  const accent = LABEL_COLORS_HEX[pole.label] || "#00d28c";
  const shortLabel = LABEL_SHORT[pole.label] || pole.label;

  return (
    <div className="w-[440px] h-full glass-panel border-l border-white/5 flex flex-col scorecard-enter scorecard-shell">
      {/* Header */}
      <div className="px-5 pt-5 pb-4 flex-shrink-0" style={{ borderBottom: `1px solid ${accent}22` }}>
        <div className="flex items-start justify-between">
          <div>
            <div className="flex items-center gap-2.5 mb-1.5">
              <span className="w-2 h-2 rounded-full" style={{ background: accent, boxShadow: `0 0 8px ${accent}66` }} />
              <span className="text-sm font-bold uppercase tracking-widest" style={{ color: accent }}>
                {shortLabel}
              </span>
            </div>
            <p className="text-[10px] text-zinc-600 font-mono tracking-wide">{pole.pole_id}</p>
          </div>
          <button
            onClick={onClose}
            className="w-7 h-7 flex items-center justify-center rounded-lg bg-white/5 hover:bg-white/10 text-zinc-500 hover:text-white transition-all text-sm"
          >
            &times;
          </button>
        </div>

        {/* Key stats row */}
        <div className="grid grid-cols-4 gap-3 mt-4 pt-3" style={{ borderTop: "1px solid rgba(255,255,255,0.04)" }}>
          <Stat label="Confidence" value={`${(pole.confidence * 100).toFixed(0)}%`} color={accent} large />
          <Stat label="Distance" value={`${pole.distance_m?.toFixed(1) ?? "—"}m`} />
          <Stat label="Sightings" value={pole.num_sightings} />
          <Stat label="Merged" value={pole.merged_count} />
        </div>
      </div>

      {/* Scrollable content */}
      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
        {/* Location */}
        <section className="rounded-xl border border-white/6 bg-white/[0.015] px-3.5 py-3">
          <h3 className="section-title">Location</h3>
          <div className="grid grid-cols-2 gap-3">
            <Stat label="Latitude" value={pole.lat?.toFixed(6)} />
            <Stat label="Longitude" value={pole.lon?.toFixed(6)} />
          </div>
          <div className="mt-2">
            <Stat label="Detected" value={new Date(pole.created_at).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })} />
          </div>
        </section>

        {/* Crops */}
        <section>
          <ImageGallery artifacts={artifacts} title="Pole Crops" filterType="crop" />
        </section>

        {/* Clips */}
        <section>
          <ImageGallery artifacts={artifacts} title="Perspective Clips" filterType="clip" />
        </section>

        {/* Panorama Overlays */}
        <section>
          <ImageGallery
            artifacts={artifacts}
            title="Panorama Views"
            filterType={["pano_all_boxes", "pano_highlight"]}
          />
        </section>

        {/* Sightings */}
        {sightings.length > 0 && (
          <section>
            <h3 className="section-title">Sightings <span className="text-zinc-600">({sightings.length})</span></h3>
            <div className="rounded-xl overflow-hidden border border-white/5">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-[10px] text-zinc-600 uppercase tracking-wider" style={{ background: "rgba(255,255,255,0.02)" }}>
                    <th className="text-left px-3 py-2 font-medium">Source</th>
                    <th className="text-right px-3 py-2 font-medium">Heading</th>
                    <th className="text-right px-3 py-2 font-medium">Score</th>
                    <th className="text-right px-3 py-2 font-medium">Dist</th>
                  </tr>
                </thead>
                <tbody>
                  {sightings.slice(0, 15).map((s) => (
                    <tr key={s.sighting_id} className="border-t border-white/3 hover:bg-white/3 transition-colors">
                      <td className="px-3 py-1.5 text-zinc-400 truncate max-w-[120px] font-mono text-[10px]">
                        {s.source_image_key?.split("/").pop() ?? "—"}
                      </td>
                      <td className="px-3 py-1.5 text-right text-zinc-500">{s.heading?.toFixed(0)}&deg;</td>
                      <td className="px-3 py-1.5 text-right text-zinc-300">{(s.score * 100).toFixed(0)}%</td>
                      <td className="px-3 py-1.5 text-right text-zinc-500">{s.distance_m?.toFixed(1)}m</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {sightings.length > 15 && (
                <div className="text-center text-[10px] text-zinc-700 py-2 border-t border-white/3">
                  +{sightings.length - 15} more
                </div>
              )}
            </div>
          </section>
        )}

        {/* Artifacts summary */}
        <section>
          <h3 className="section-title">Artifacts</h3>
          <div className="flex flex-wrap gap-2">
            {Object.entries(
              artifacts.reduce((acc, a) => {
                acc[a.type] = (acc[a.type] || 0) + 1;
                return acc;
              }, {} as Record<string, number>),
            ).map(([type, count]) => (
              <div key={type} className="px-2.5 py-1 rounded-lg bg-white/3 border border-white/5 text-xs">
                <span className="text-zinc-500">{type.replace(/_/g, " ")}</span>
                <span className="text-zinc-300 ml-1.5 font-semibold tabular-nums">{count}</span>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
