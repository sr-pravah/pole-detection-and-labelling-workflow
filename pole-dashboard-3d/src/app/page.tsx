"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import Scorecard from "@/components/Scorecard";

const PoleMap3D = dynamic(() => import("@/components/PoleMap3D"), { ssr: false });

import type { PoleFeature } from "@/components/PoleMap3D";
import { LABEL_COLORS_HEX, LABEL_SHORT } from "@/components/PoleMap3D";

interface GeoJSON {
  type: "FeatureCollection";
  features: PoleFeature[];
}

export default function Home() {
  const [user, setUser] = useState<{ id: string; role: string } | null>(null);
  const [loginUser, setLoginUser] = useState("");
  const [loginPass, setLoginPass] = useState("");
  const [loginError, setLoginError] = useState<string | null>(null);

  const [geojson, setGeojson] = useState<GeoJSON | null>(null);
  const [selectedPoleId, setSelectedPoleId] = useState<string | null>(null);
  const [hiddenLabels, setHiddenLabels] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch("/api/auth/me").then(r => r.json()).then(d => setUser(d.user || null)).catch(() => setUser(null));
  }, []);

  const login = async () => {
    setLoginError(null);
    const res = await fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: loginUser, password: loginPass }) });
    const data = await res.json();
    if (!res.ok) return setLoginError(data.error || "Login failed");
    setUser(data);
  };

  useEffect(() => {
    if (!user) return;
    fetch("/api/poles")
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => { setGeojson(d); setLoading(false); })
      .catch((e) => { setError(e.message); setLoading(false); });
  }, [user]);

  const stats = useMemo(() => {
    if (!geojson) return [];
    const counts: Record<string, number> = {};
    for (const f of geojson.features) {
      counts[f.properties.label] = (counts[f.properties.label] || 0) + 1;
    }
    return Object.entries(counts).sort((a, b) => b[1] - a[1]);
  }, [geojson]);

  const visibleCount = useMemo(() => {
    if (!geojson) return 0;
    return geojson.features.filter((f) => !hiddenLabels.has(f.properties.label)).length;
  }, [geojson, hiddenLabels]);

  const toggleLabel = useCallback((label: string) => {
    setHiddenLabels((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  }, []);

  const totalPoles = geojson?.features.length ?? 0;

  if (!user) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-[#08080f]">
        <div className="glass-panel rounded-2xl p-6 w-[380px]">
          <h1 className="text-xl font-bold mb-1 text-emerald-300">Pole Detection Dashboard</h1>
          <p className="text-xs text-zinc-500 mb-4">Sign in to access the dashboard.</p>
          <input className="w-full mb-2 rounded-lg bg-black/30 border border-white/10 p-2 text-sm text-white" placeholder="Username" value={loginUser} onChange={(e) => setLoginUser(e.target.value)} onKeyDown={(e) => e.key === "Enter" && login()} />
          <input className="w-full mb-3 rounded-lg bg-black/30 border border-white/10 p-2 text-sm text-white" type="password" placeholder="Password" value={loginPass} onChange={(e) => setLoginPass(e.target.value)} onKeyDown={(e) => e.key === "Enter" && login()} />
          <button className="w-full rounded-lg bg-emerald-600 hover:bg-emerald-500 py-2 text-sm font-semibold text-white" onClick={login}>Sign In</button>
          {loginError && <p className="text-red-400 text-xs mt-2">{loginError}</p>}
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen w-screen flex overflow-hidden">
      <div className="flex-1 relative">
        {/* Header bar */}
        <div className="absolute top-0 left-0 right-0 z-10 pointer-events-none">
          <div className="flex items-start justify-between px-5 pt-4 gap-4">
            {/* Left panel */}
            <div className="pointer-events-auto glass-panel rounded-2xl px-5 py-4 max-w-[580px] premium-head">
              {/* Title row */}
              <div className="flex items-center gap-3 mb-3">
                <div className="relative">
                  <div className="w-2 h-2 rounded-full bg-emerald-400" />
                  <div className="absolute inset-0 w-2 h-2 rounded-full bg-emerald-400 animate-ping opacity-40" />
                </div>
                <h1 className="text-sm font-bold text-white tracking-[0.18em] uppercase premium-title">Pole Detection</h1>
                <div className="h-4 w-px bg-zinc-700 mx-1" />
                <span className="text-xs tabular-nums text-zinc-400">
                  {loading ? (
                    <span className="animate-pulse">Scanning...</span>
                  ) : (
                    <>{visibleCount.toLocaleString()} <span className="text-zinc-600">/ {totalPoles.toLocaleString()}</span></>
                  )}
                </span>
              </div>
              <p className="text-[11px] text-zinc-500 mb-3 tracking-wide">
                3D deduped network view with type-based filtering and detailed artifact review.
              </p>

              {/* Label filter chips */}
              <div className="flex flex-wrap gap-1.5">
                {stats.map(([label, count]) => {
                  const active = !hiddenLabels.has(label);
                  const color = LABEL_COLORS_HEX[label] || "#00d28c";
                  const short = LABEL_SHORT[label] || label;
                  return (
                    <button
                      key={label}
                      onClick={() => toggleLabel(label)}
                      className="label-chip group premium-chip"
                      style={{
                        borderColor: active ? `${color}44` : "transparent",
                        background: active ? `${color}12` : "rgba(255,255,255,0.03)",
                      }}
                    >
                      <span
                        className="w-1.5 h-1.5 rounded-full flex-shrink-0 transition-opacity"
                        style={{
                          background: color,
                          opacity: active ? 1 : 0.25,
                          boxShadow: active ? `0 0 6px ${color}66` : "none",
                        }}
                      />
                      <span className={`text-xs transition-colors ${active ? "text-zinc-200" : "text-zinc-600"}`}>
                        {short}
                      </span>
                      <span className="text-[10px] tabular-nums text-zinc-600">{count.toLocaleString()}</span>
                    </button>
                  );
                })}
                {hiddenLabels.size > 0 && (
                  <button
                    onClick={() => setHiddenLabels(new Set())}
                    className="text-[10px] text-cyan-400/80 hover:text-cyan-300 px-2 py-1 uppercase tracking-wider font-semibold rounded-md border border-cyan-400/20 bg-cyan-500/5"
                  >
                    Reset
                  </button>
                )}
              </div>
            </div>

            {/* Right: Logos */}
            <div className="pointer-events-auto glass-panel rounded-2xl px-5 py-3 flex items-center gap-4 premium-brand">
              <Link
                href="/label"
                className="text-[10px] uppercase tracking-[0.12em] px-2.5 py-1.5 rounded-lg border border-cyan-400/25 bg-cyan-500/10 text-cyan-300 hover:bg-cyan-500/20"
              >
                Open Labeller
              </Link>
              <Link
                href="/expert"
                className="text-[10px] uppercase tracking-[0.12em] px-2.5 py-1.5 rounded-lg border border-amber-400/25 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20"
              >
                Expert QC
              </Link>
              <Link
                href="/expert-v2"
                className="text-[10px] uppercase tracking-[0.12em] px-2.5 py-1.5 rounded-lg border border-purple-400/25 bg-purple-500/10 text-purple-300 hover:bg-purple-500/20"
              >
                QC Testing
              </Link>
              <Link
                href="/progress"
                className="text-[10px] uppercase tracking-[0.12em] px-2.5 py-1.5 rounded-lg border border-emerald-400/25 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20"
              >
                Tracking
              </Link>
              <Link
                href="/admin/expert-kpi"
                className="text-[10px] uppercase tracking-[0.12em] px-2.5 py-1.5 rounded-lg border border-rose-400/25 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20"
              >
                Expert KPI
              </Link>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/uppcl-logo.png" alt="UPPCL" className="h-12 w-12 rounded-full object-cover ring-1 ring-white/10" />
              <div className="h-8 w-px bg-zinc-700/50" />
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/pravah-logo.png" alt="Pravah" className="h-10 object-contain opacity-90" />
            </div>
          </div>
        </div>

        {error && (
          <div className="absolute top-20 left-1/2 -translate-x-1/2 z-20 glass-panel rounded-xl px-5 py-2.5 border-red-500/30">
            <span className="text-red-400 text-sm">Failed to load: {error}</span>
          </div>
        )}

        {loading && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#06060c]/90">
            <div className="flex flex-col items-center gap-5">
              <div className="relative">
                <div className="w-14 h-14 border-2 border-zinc-800 border-t-emerald-400 rounded-full animate-spin" />
                <div className="absolute inset-2 border border-zinc-800 border-b-cyan-400 rounded-full animate-spin" style={{ animationDirection: "reverse", animationDuration: "1.5s" }} />
              </div>
              <p className="text-xs text-zinc-500 tracking-widest uppercase">Loading pole network...</p>
            </div>
          </div>
        )}

        {geojson && (
          <PoleMap3D
            features={geojson.features}
            selectedPoleId={selectedPoleId}
            hiddenLabels={hiddenLabels}
            onSelectPole={setSelectedPoleId}
          />
        )}
      </div>

      {selectedPoleId && (
        <Scorecard
          poleId={selectedPoleId}
          onClose={() => setSelectedPoleId(null)}
        />
      )}
    </div>
  );
}
