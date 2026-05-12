"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import DeckGL from "@deck.gl/react";
import { ScatterplotLayer, LineLayer } from "@deck.gl/layers";
import Map from "react-map-gl/maplibre";
import Link from "next/link";

// maplibre-compatible Mapbox satellite style (no mapbox-gl dependency needed).
// Set NEXT_PUBLIC_MAPBOX_TOKEN in .env.local (a Mapbox public pk.* token).
const MAPBOX_TOKEN = process.env.NEXT_PUBLIC_MAPBOX_TOKEN ?? "";

interface User { id: string; name: string; role: string }
interface Pole { pole_id: string; lat: number; lon: number }
interface PanoClip { heading: number; url: string }
interface Span {
  span_id: string; pole_a: string; pole_b: string;
  distance_m: number; labeller_id: string;
  lat_a: number; lon_a: number; lat_b: number; lon_b: number;
}
interface Stats {
  total_spans: number; my_spans: number; total_km: number;
  isolated_poles: number; total_accepted_poles: number;
  spans_last_hour: number; my_spans_last_hour: number;
  secs_per_span: number | null; eta_hours: number | null;
}

const INITIAL_VIEW = { longitude: 82.9831, latitude: 25.3138, zoom: 16, pitch: 0, bearing: 0 };

// Mapbox satellite-streets via maplibre-compatible raster tiles — no zoom cap
function buildSatelliteStyle() {
  return {
    version: 8 as const,
    glyphs: `https://api.mapbox.com/fonts/v1/mapbox/{fontstack}/{range}.pbf?access_token=${MAPBOX_TOKEN}`,
    sources: {
      mapbox_sat: {
        type: "raster" as const,
        tiles: [
          `https://api.mapbox.com/v4/mapbox.satellite/{z}/{x}/{y}@2x.jpg90?access_token=${MAPBOX_TOKEN}`,
        ],
        tileSize: 512,
        maxzoom: 22,
        attribution: "© Mapbox © OpenStreetMap",
      },
    },
    layers: [
      { id: "mapbox_sat", type: "raster" as const, source: "mapbox_sat" },
    ],
  };
}

export default function NetworkPage() {
  const [user, setUser]           = useState<User | null>(null);
  const [loginUser, setLoginUser] = useState("");
  const [loginPass, setLoginPass] = useState("");
  const [loginErr, setLoginErr]   = useState<string | null>(null);

  const [poles, setPoles]   = useState<Pole[]>([]);
  const [spans, setSpans]   = useState<Span[]>([]);
  const [stats, setStats]   = useState<Stats | null>(null);
  const [loading, setLoading] = useState(false);

  const [pendingA, setPendingA]       = useState<Pole | null>(null);
  const pendingAAt                    = useRef<number | null>(null); // ms timestamp when pole A was clicked
  const spanTimings                   = useRef<number[]>([]);        // rolling window of last 10 click-to-click times (ms)
  const [localPace, setLocalPace]     = useState<number | null>(null); // secs per span from click timings
  const [lastCreated, setLastCreated] = useState<string | null>(null);
  const [error, setError]   = useState<string | null>(null);
  const [busy, setBusy]     = useState(false);

  const [viewState, setViewState] = useState(INITIAL_VIEW);
  const [hoveredSpan, setHoveredSpan] = useState<string | null>(null);
  const [hoveredPole, setHoveredPole] = useState<string | null>(null);
  const [lastSyncAt, setLastSyncAt] = useState<Date | null>(null);

  // Pano viewer state
  const [panoClips, setPanoClips]     = useState<PanoClip[]>([]);
  const [panoLoading, setPanoLoading] = useState(false);
  const [panoIdx, setPanoIdx]         = useState(0);
  const [panoPole, setPanoPole]       = useState<Pole | null>(null);

  const loadPano = useCallback(async (pole: Pole) => {
    setPanoPole(pole);
    setPanoClips([]);
    setPanoIdx(0);
    setPanoLoading(true);
    try {
      const res = await fetch(`/api/network/pole-pano?pole_id=${pole.pole_id}`);
      if (res.ok) {
        const data = await res.json();
        setPanoClips(data.clips ?? []);
      }
    } finally {
      setPanoLoading(false);
    }
  }, []);

  const closePano = useCallback(() => {
    setPanoPole(null);
    setPanoClips([]);
    setPanoIdx(0);
  }, []);

  // Keyboard shortcut: Escape cancels pending selection and closes pano
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setPendingA(null); setError(null); closePano(); }
      if (e.key === "ArrowRight" && panoClips.length > 1)
        setPanoIdx(i => (i + 1) % panoClips.length);
      if (e.key === "ArrowLeft" && panoClips.length > 1)
        setPanoIdx(i => (i - 1 + panoClips.length) % panoClips.length);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closePano, panoClips.length]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [polesRes, spansRes, statsRes] = await Promise.all([
        fetch("/api/network/poles"),
        fetch("/api/network/spans"),
        fetch("/api/network/stats"),
      ]);
      if (polesRes.ok) setPoles((await polesRes.json()).poles);
      if (spansRes.ok) setSpans((await spansRes.json()).spans);
      if (statsRes.ok) setStats(await statsRes.json());
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshSpansAndStats = useCallback(async () => {
    const [spansRes, statsRes] = await Promise.all([
      fetch("/api/network/spans"),
      fetch("/api/network/stats"),
    ]);
    if (spansRes.ok) setSpans((await spansRes.json()).spans);
    if (statsRes.ok) setStats(await statsRes.json());
    setLastSyncAt(new Date());
  }, []);

  useEffect(() => {
    fetch("/api/auth/me")
      .then((r) => r.json())
      .then((d) => setUser(d.user || null))
      .catch(() => setUser(null));
  }, []);

  useEffect(() => {
    if (!user) return;
    // ensure schema exists (idempotent), then load data
    fetch("/api/annotations/init").finally(() => loadAll());
  }, [user, loadAll]);

  // Live sync: poll every 4 seconds so all labellers see each other's spans in near-real-time
  const syncingRef = useRef(false);
  useEffect(() => {
    if (!user) return;
    const interval = setInterval(async () => {
      if (syncingRef.current) return; // skip if previous fetch still in flight
      syncingRef.current = true;
      try { await refreshSpansAndStats(); } finally { syncingRef.current = false; }
    }, 4000);
    return () => clearInterval(interval);
  }, [user, refreshSpansAndStats]);

  const login = async () => {
    setLoginErr(null);
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: loginUser, password: loginPass }),
    });
    const data = await res.json();
    if (!res.ok) return setLoginErr(data.error || "Login failed");
    setUser(data);
  };

  const logout = async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    setUser(null); setPoles([]); setSpans([]); setStats(null); setPendingA(null);
  };

  const handlePoleClick = useCallback(
    async (pole: Pole) => {
      if (busy) return;
      setError(null);

      // Deselect if clicking the same pole again
      if (pendingA?.pole_id === pole.pole_id) { setPendingA(null); return; }

      if (!pendingA) {
        // First click — record timestamp and select pole A
        pendingAAt.current = Date.now();
        setPendingA(pole);
        return;
      }

      // Second click — create the span and record click-to-click time
      const clickMs = pendingAAt.current ? Date.now() - pendingAAt.current : null;
      pendingAAt.current = null;
      setBusy(true);
      try {
        const res = await fetch("/api/network/span", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pole_a: pendingA.pole_id, pole_b: pole.pole_id }),
        });
        const data = await res.json();
        if (!res.ok) { setError(data.error || "Failed to create span"); setBusy(false); return; }

        // Update rolling pace from click timing (keep last 10 samples)
        if (clickMs && clickMs > 500) { // ignore accidental double-clicks < 500ms
          const updated = [...spanTimings.current, clickMs].slice(-10);
          spanTimings.current = updated;
          const avgMs = updated.reduce((a, b) => a + b, 0) / updated.length;
          setLocalPace(Math.round(avgMs / 1000));
        }

        setPendingA(null);
        await refreshSpansAndStats();
        setLastCreated(`${Math.round(data.distance_m)}m span created`);
        setTimeout(() => setLastCreated(null), 2500);
      } catch {
        setError("Network error");
      } finally {
        setBusy(false);
      }
    },
    [busy, pendingA, refreshSpansAndStats],
  );

  const deleteSpan = useCallback(
    async (span: Span) => {
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        const res = await fetch("/api/network/span", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pole_a: span.pole_a, pole_b: span.pole_b }),
        });
        if (!res.ok) {
          const d = await res.json().catch(() => ({}));
          setError(d.error || "Failed to delete span");
          return;
        }
        await refreshSpansAndStats();
      } catch {
        setError("Network error — could not delete span");
      } finally {
        setBusy(false);
      }
    },
    [busy, refreshSpansAndStats],
  );

  // Build deck.gl layers
  const spanLayer = new LineLayer<Span>({
    id: "spans",
    data: spans,
    getSourcePosition: (s) => [s.lon_a, s.lat_a],
    getTargetPosition: (s) => [s.lon_b, s.lat_b],
    getColor: (s) =>
      hoveredSpan === s.span_id
        ? [255, 80, 80, 255]     // red on hover → affordance that click = delete
        : [50, 230, 100, 230],   // bright green default
    getWidth: (s) => (hoveredSpan === s.span_id ? 6 : 4),
    widthMinPixels: 3,
    pickable: true,
    onHover: ({ object }) => setHoveredSpan(object ? object.span_id : null),
    onClick: ({ object }) => { if (object) deleteSpan(object); },
    updateTriggers: { getColor: hoveredSpan, getWidth: hoveredSpan },
  });

  const polesLayer = new ScatterplotLayer<Pole>({
    id: "poles",
    data: poles,
    getPosition: (p) => [p.lon, p.lat],
    getRadius: 3,
    getFillColor: (p) => {
      if (pendingA?.pole_id === p.pole_id) return [255, 220, 0, 255];  // selected = yellow
      if (hoveredPole === p.pole_id) return [255, 120, 120, 255];       // hover = lighter red
      return [255, 50, 50, 230];                                          // default = bright red
    },
    getLineColor: (p) => (pendingA?.pole_id === p.pole_id ? [255, 255, 255, 255] : [180, 0, 0, 200]),
    stroked: true,
    lineWidthMinPixels: 1,
    radiusMinPixels: 5,
    radiusMaxPixels: 14,
    pickable: true,
    onHover: ({ object }) => setHoveredPole(object ? object.pole_id : null),
    onClick: ({ object }) => { if (object) handlePoleClick(object); },
    updateTriggers: { getFillColor: [pendingA?.pole_id, hoveredPole], getLineColor: pendingA?.pole_id },
  });

  // Live span preview line from pendingA to hovered pole
  const previewLayer =
    pendingA && hoveredPole && hoveredPole !== pendingA.pole_id
      ? new LineLayer({
          id: "span-preview",
          data: poles.filter((p) => p.pole_id === hoveredPole),
          getSourcePosition: () => [pendingA.lon, pendingA.lat],
          getTargetPosition: (p: Pole) => [p.lon, p.lat],
          getColor: [255, 220, 0, 160],
          getWidth: 2,
          widthMinPixels: 2,
        })
      : null;

  const layers = [spanLayer, polesLayer, ...(previewLayer ? [previewLayer] : [])];

  const getCursor = useCallback(
    ({ isHovering }: { isHovering: boolean }) => {
      if (pendingA && isHovering) return "crosshair";
      if (isHovering) return "pointer";
      return "grab";
    },
    [pendingA],
  );

  // ─── Login screen ───────────────────────────────────────────────────────────
  if (!user) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-[#06060c]">
        <div className="rounded-2xl border border-white/10 bg-white/5 backdrop-blur p-7 w-[360px] space-y-3">
          <div>
            <h1 className="text-lg font-bold text-cyan-300">Pole Network Stitching</h1>
            <p className="text-[11px] text-zinc-500 mt-0.5">Connect accepted poles to build the distribution network</p>
          </div>
          <input
            className="w-full rounded-lg bg-black/40 border border-white/10 px-3 py-2 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:border-cyan-500/50"
            placeholder="Username"
            value={loginUser}
            onChange={(e) => setLoginUser(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && login()}
          />
          <input
            type="password"
            className="w-full rounded-lg bg-black/40 border border-white/10 px-3 py-2 text-sm text-white placeholder:text-zinc-600 focus:outline-none focus:border-cyan-500/50"
            placeholder="Password"
            value={loginPass}
            onChange={(e) => setLoginPass(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && login()}
          />
          <button
            className="w-full rounded-lg bg-cyan-600 hover:bg-cyan-500 active:bg-cyan-700 py-2.5 text-sm font-semibold text-white transition-colors"
            onClick={login}
          >
            Sign In
          </button>
          {loginErr && <p className="text-red-400 text-xs">{loginErr}</p>}
        </div>
      </div>
    );
  }

  // ─── Main dashboard ──────────────────────────────────────────────────────────
  const stitched = stats ? stats.total_accepted_poles - stats.isolated_poles : 0;
  const stitchedPct =
    stats && stats.total_accepted_poles > 0
      ? Math.round((stitched / stats.total_accepted_poles) * 100)
      : 0;

  // Local click-timing pace takes priority; fall back to server-side estimate
  const effectivePace = localPace ?? stats?.secs_per_span ?? null;
  const isolatedRemaining = stats?.isolated_poles ?? 0;
  const etaHours = effectivePace && isolatedRemaining > 0
    ? Math.round((Math.ceil(isolatedRemaining / 2) * effectivePace) / 3600 * 10) / 10
    : stats?.eta_hours ?? null;

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden select-none">
      {/* ── Top bar ── */}
      <div
        className="shrink-0 z-20 flex items-center justify-between px-4 py-2 gap-4"
        style={{ background: "rgba(6,6,12,0.85)", backdropFilter: "blur(8px)", borderBottom: "1px solid rgba(255,255,255,0.08)" }}
      >
        {/* Left — title + stats pills */}
        <div className="flex items-center gap-3 flex-wrap min-w-0">
          <span className="text-sm font-bold text-cyan-300 shrink-0">Network Stitching</span>

          {stats ? (
            <>
              <StatPill label="Spans" value={stats.total_spans.toLocaleString()} color="text-amber-300" />
              <StatPill label="My spans" value={stats.my_spans.toLocaleString()} color="text-cyan-300" />
              <StatPill label="Network km" value={stats.total_km.toFixed(1)} color="text-emerald-300" />
              <StatPill label="Stitched" value={`${stitchedPct}%`} color="text-purple-300" />
              <StatPill label="Isolated" value={stats.isolated_poles.toLocaleString()} color="text-zinc-400" />
              {effectivePace !== null && (
                <StatPill
                  label={localPace ? `Pace (${spanTimings.current.length}x)` : "Pace (est)"}
                  value={formatPace(effectivePace)}
                  color="text-sky-300"
                />
              )}
              {etaHours !== null && (
                <StatPill label="ETA" value={formatETA(etaHours)} color="text-orange-300" />
              )}
            </>
          ) : loading ? (
            <span className="text-[10px] text-zinc-500 animate-pulse">Loading…</span>
          ) : null}
          {/* Live sync indicator */}
          {lastSyncAt && (
            <div className="flex items-center gap-1 ml-1" title={`Last synced: ${lastSyncAt.toLocaleTimeString()}`}>
              <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
              <span className="text-[10px] text-zinc-500">Live</span>
            </div>
          )}
        </div>

        {/* Right — user + nav */}
        <div className="flex items-center gap-2 shrink-0">
          <Link href="/" className="text-[10px] text-zinc-400 hover:text-white px-2.5 py-1 rounded-md bg-white/5 hover:bg-white/10 transition-colors">
            &laquo; Main Map
          </Link>
          <span className="text-[10px] text-zinc-500 hidden sm:block">{user.id}</span>
          <button onClick={logout} className="text-[10px] text-zinc-400 hover:text-white px-2.5 py-1 rounded-md bg-white/5 hover:bg-white/10 transition-colors">
            Logout
          </button>
        </div>
      </div>

      {/* ── Status / instruction bar ── */}
      <div
        className="shrink-0 z-20 flex items-center gap-3 px-4 py-1.5 text-xs"
        style={{ background: pendingA ? "rgba(234,179,8,0.12)" : "rgba(6,6,12,0.7)", backdropFilter: "blur(4px)", borderBottom: "1px solid rgba(255,255,255,0.05)", minHeight: 34 }}
      >
        {pendingA ? (
          <>
            <span className="inline-block w-2 h-2 rounded-full bg-yellow-400 animate-pulse shrink-0" />
            <span className="text-yellow-200 font-medium">Pole A selected — click any other pole to create span</span>
            <span className="text-zinc-500 hidden sm:inline">  Esc to cancel</span>
            <button
              onClick={() => setPendingA(null)}
              className="ml-auto shrink-0 px-2.5 py-0.5 rounded bg-white/10 hover:bg-white/20 text-zinc-300 text-[10px] font-semibold"
            >
              Cancel (Esc)
            </button>
          </>
        ) : (
          <>
            <span className="inline-block w-2 h-2 rounded-full bg-teal-400 shrink-0" />
            <span className="text-zinc-300">Click a <span className="text-red-400 font-medium">red pole</span> to start a span. Click a <span className="text-green-400 font-medium">green span line</span> to delete it</span>
            {poles.length > 0 && (
              <span className="ml-auto text-zinc-500 hidden sm:block shrink-0">
                {poles.length.toLocaleString()} poles / {spans.length.toLocaleString()} spans
              </span>
            )}
          </>
        )}

        {/* Toast notifications */}
        {lastCreated && (
          <span className="shrink-0 ml-2 px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 text-[10px] font-semibold animate-pulse">
            + {lastCreated}
          </span>
        )}
        {error && (
          <span className="shrink-0 ml-2 text-red-400 text-[10px]">{error}</span>
        )}
        {hoveredSpan && !pendingA && (
          <span className="shrink-0 ml-auto text-red-300 text-[10px] font-medium hidden sm:block">
            Click span to delete
          </span>
        )}
      </div>

      {/* ── Map ── */}
      <div className="flex-1 relative">
        {loading && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2 z-30 px-3 py-1.5 rounded-full bg-black/70 text-xs text-zinc-300 flex items-center gap-2">
            <span className="inline-block w-3 h-3 rounded-full border-2 border-cyan-400 border-t-transparent animate-spin" />
            Loading poles…
          </div>
        )}

        <DeckGL
          viewState={viewState}
          onViewStateChange={({ viewState: vs }) => setViewState(vs as typeof INITIAL_VIEW)}
          controller={true}
          layers={layers}
          style={{ position: "absolute" as const, top: "0", left: "0", right: "0", bottom: "0" }}
          getCursor={getCursor}
          onClick={() => { if (!hoveredPole && !hoveredSpan) setPendingA(null); }}
        >
          {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
          <Map mapStyle={buildSatelliteStyle() as any} attributionControl={false} maxZoom={22} />
        </DeckGL>

        {/* Legend overlay — bottom left */}
        <div
          className="absolute bottom-4 left-4 z-20 rounded-xl px-3 py-2.5 space-y-1.5 text-[10px]"
          style={{ background: "rgba(6,6,12,0.75)", backdropFilter: "blur(6px)", border: "1px solid rgba(255,255,255,0.08)" }}
        >
          <div className="text-zinc-400 font-semibold uppercase tracking-wider mb-1">Legend</div>
          <LegendRow color="bg-red-500" label="Accepted pole" />
          <LegendRow color="bg-yellow-400" label="Selected pole (A)" />
          <LegendRow color="bg-green-400 h-[3px]" label="Span (click to delete)" isLine />
          <LegendRow color="bg-red-400 h-[3px]" label="Span (hovered = delete)" isLine />
          <div className="border-t border-white/10 mt-2 pt-1.5 text-zinc-500">
            <span className="font-medium">Tip:</span> Click pole, click pole, span created
          </div>
        </div>

        {/* Progress bar — bottom right */}
        {stats && stats.total_accepted_poles > 0 && (
          <div
            className="absolute bottom-4 right-4 z-20 rounded-xl px-3 py-2.5 w-56"
            style={{ background: "rgba(6,6,12,0.75)", backdropFilter: "blur(6px)", border: "1px solid rgba(255,255,255,0.08)" }}
          >
            <div className="flex justify-between text-[10px] mb-1.5">
              <span className="text-zinc-400">Stitching progress</span>
              <span className="text-purple-300 font-bold">{stitchedPct}%</span>
            </div>
            <div className="h-2 rounded-full bg-white/10">
              <div
                className="h-2 rounded-full bg-gradient-to-r from-cyan-500 to-purple-500 transition-all duration-500"
                style={{ width: `${stitchedPct}%` }}
              />
            </div>
            <div className="flex justify-between text-[10px] mt-1 text-zinc-600">
              <span>{stitched.toLocaleString()} stitched</span>
              <span>{stats.isolated_poles.toLocaleString()} remaining</span>
            </div>
            {effectivePace !== null && (
              <div className="border-t border-white/10 mt-2 pt-1.5 space-y-0.5">
                <div className="flex justify-between text-[10px]">
                  <span className="text-zinc-500">
                    {localPace ? `Pace (${spanTimings.current.length} clicks)` : "Pace (est)"}
                  </span>
                  <span className="text-sky-300 font-medium">{formatPace(effectivePace)} / span</span>
                </div>
                {etaHours !== null && (
                  <div className="flex justify-between text-[10px]">
                    <span className="text-zinc-500">ETA</span>
                    <span className="text-orange-300 font-medium">{formatETA(etaHours)}</span>
                  </div>
                )}
                {stats.spans_last_hour > 0 && (
                  <div className="flex justify-between text-[10px]">
                    <span className="text-zinc-500">Last hour (all)</span>
                    <span className="text-emerald-300 font-medium">{stats.spans_last_hour} spans</span>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function formatPace(secsPerSpan: number): string {
  if (secsPerSpan < 60) return `${secsPerSpan}s`;
  const m = Math.floor(secsPerSpan / 60);
  const s = Math.round(secsPerSpan % 60);
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

function formatETA(hours: number): string {
  if (hours < 1) return `${Math.round(hours * 60)}m`;
  if (hours < 24) {
    const h = Math.floor(hours);
    const m = Math.round((hours - h) * 60);
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  const d = Math.floor(hours / 24);
  const h = Math.round(hours % 24);
  return h > 0 ? `${d}d ${h}h` : `${d}d`;
}

function StatPill({ label, value, color }: { label: string; value: string; color: string }) {
  return (
    <div className="flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/5 border border-white/8">
      <span className="text-[10px] text-zinc-500">{label}</span>
      <span className={`text-xs font-bold ${color}`}>{value}</span>
    </div>
  );
}

function LegendRow({ color, label, isLine }: { color: string; label: string; isLine?: boolean }) {
  return (
    <div className="flex items-center gap-2 text-zinc-300">
      <span className={`shrink-0 rounded-full ${isLine ? "w-4 h-[3px]" : "w-2.5 h-2.5"} ${color}`} />
      <span>{label}</span>
    </div>
  );
}
