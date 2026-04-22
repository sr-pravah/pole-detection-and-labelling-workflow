"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

type PoleType = "HT" | "LT" | "Dual" | "DTC" | "";
type PoleMaterial = "Concrete" | "Wooden" | "Steel" | "";

interface User { id: string; name: string; role: string }
interface Pole { pole_id: string; lat: number; lon: number; label: string; confidence: number; num_sightings: number; merged_count: number }
interface Artifact { artifact_id: string; type: string; key: string; url: string; clip_idx: number | null }
interface Sighting { sighting_id: string; clip_idx: number | null; bbox_x1: number; bbox_y1: number; bbox_x2: number; bbox_y2: number; score: number; label: string; distance_m: number }
interface Bundle { pole: Pole | null; artifacts: Artifact[]; sightings: Sighting[]; transformer_options?: TransformerOption[] }
interface TransformerOption { id: string; crop_key: string | null; crop_url: string | null; clip_key: string; clip_url: string; clip_idx: number | null; clip_bbox: number[] | null; pano_bbox: number[] | null; score: number | null; clip_size?: number | null }

function clamp01(v: number): number { return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0; }

function clipBBoxToPercent(bbox: number[] | null | undefined, clipSize: number | null | undefined) {
  if (!Array.isArray(bbox) || bbox.length !== 4) return null;
  const size = Number.isFinite(clipSize) && (clipSize as number) > 0 ? (clipSize as number) : 1280;
  const clamp = (v: number) => Math.max(0, Math.min(size, Number(v)));
  const x1 = clamp(bbox[0]), y1 = clamp(bbox[1]), x2 = clamp(bbox[2]), y2 = clamp(bbox[3]);
  return { left: `${(x1/size)*100}%`, top: `${(y1/size)*100}%`, width: `${Math.max(0.5,((x2-x1)/size)*100)}%`, height: `${Math.max(0.5,((y2-y1)/size)*100)}%` };
}

export default function ExpertV2Page() {
  const [user, setUser] = useState<User | null>(null);
  const [loginUser, setLoginUser] = useState("");
  const [loginPass, setLoginPass] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [bundle, setBundle] = useState<Bundle | null>(null);
  const [busy, setBusy] = useState(false);
  const [reviewedCount, setReviewedCount] = useState<number | null>(null);
  const [poolTotal, setPoolTotal] = useState<number | null>(null);
  const [myStats, setMyStats] = useState<{ total: number; accepted: number; rejected: number } | null>(null);

  const [hoveredClipKey, setHoveredClipKey] = useState<string | null>(null);
  const [selectedClipKey, setSelectedClipKey] = useState<string | null>(null);
  const [showAllOptions, setShowAllOptions] = useState(false);
  const [mainImageLoading, setMainImageLoading] = useState(false);
  const mainImageRef = useRef<HTMLImageElement | null>(null);
  const loadingTokenRef = useRef(0);

  const [poleType, setPoleType] = useState<PoleType>("");
  const [poleMaterial, setPoleMaterial] = useState<PoleMaterial>("");
  const [selectedRefs, setSelectedRefs] = useState<Set<string>>(new Set());

  const clips = useMemo(() => (bundle?.artifacts || []).filter((a) => a.type === "clip"), [bundle?.artifacts]);
  const transformerOptions = useMemo(() => bundle?.transformer_options || [], [bundle?.transformer_options]);
  const allEvidenceOptions = useMemo(() => {
    return transformerOptions.length > 0
      ? transformerOptions
      : clips.map((c) => ({ id: c.key, crop_key: null, crop_url: null, clip_key: c.key, clip_url: c.url, clip_idx: c.clip_idx, clip_bbox: null, pano_bbox: null, score: null, clip_size: null } as TransformerOption));
  }, [clips, transformerOptions]);
  const visibleEvidenceOptions = useMemo(() => {
    if (showAllOptions) return allEvidenceOptions;
    return [...allEvidenceOptions].sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0)).slice(0, 5);
  }, [allEvidenceOptions, showAllOptions]);

  const selectedClip = clips.find((c) => c.key === selectedClipKey) || clips[0] || null;
  const activeClip = clips.find((c) => c.key === hoveredClipKey) || selectedClip;

  useEffect(() => {
    loadingTokenRef.current += 1;
    const token = loadingTokenRef.current;
    if (!activeClip?.url) { setMainImageLoading(false); return; }
    setMainImageLoading(true);
    if (mainImageRef.current?.complete) {
      window.setTimeout(() => { if (loadingTokenRef.current === token) setMainImageLoading(false); }, 180);
    }
  }, [activeClip?.key, activeClip?.url]);

  const selectedClipSightings = useMemo(() => {
    if (!bundle || !activeClip) return [];
    if (activeClip.clip_idx !== null) {
      const byIdx = bundle.sightings.filter((s) => s.clip_idx === activeClip.clip_idx);
      if (byIdx.length > 0) return byIdx;
    }
    return bundle.sightings.filter((s) => [s.bbox_x1, s.bbox_y1, s.bbox_x2, s.bbox_y2].some((v) => Number(v) !== 0)).slice(0, 8);
  }, [bundle, activeClip]);

  const resetForm = useCallback(() => {
    setPoleType(""); setPoleMaterial(""); setSelectedRefs(new Set());
    setShowAllOptions(false); setHoveredClipKey(null);
  }, []);

  const loadNext = useCallback(async () => {
    setBusy(true); setError(null);
    try {
      const nextRes = await fetch("/api/expert-v2/next", { cache: "no-store" });
      if (nextRes.status === 401) { setUser(null); setBundle(null); setError("Session expired."); return; }
      if (nextRes.status === 403) { setError("Expert access only. Login with an expert account."); setBusy(false); return; }
      const nextJson = (await nextRes.json()) as Bundle & { error?: string };
      if (!nextRes.ok) throw new Error(nextJson.error || "Failed to fetch");
      setBundle(nextJson);
      setSelectedClipKey(nextJson.artifacts?.find((a) => a.type === "clip")?.key || null);
      resetForm();

      // Get v2 pool stats + personal stats
      const statsRes = await fetch("/api/expert/kpi", { cache: "no-store" }).catch(() => null);
      if (statsRes?.ok) {
        const kpi = await statsRes.json();
        setReviewedCount(kpi?.v2_pool?.reviewed ?? null);
        setPoolTotal(kpi?.v2_pool?.total ?? null);
        const myV2 = (kpi?.v2_by_expert || []).find((e: { expert_id: string }) => e.expert_id === user?.id);
        if (myV2) setMyStats({ total: Number(myV2.total), accepted: Number(myV2.accepted), rejected: Number(myV2.rejected) });
        else setMyStats({ total: 0, accepted: 0, rejected: 0 });
      }
    } catch (e) { setError(e instanceof Error ? e.message : "Failed"); }
    finally { setBusy(false); }
  }, [resetForm]);

  useEffect(() => { fetch("/api/auth/me").then((r) => r.json()).then((d) => setUser(d.user || null)).catch(() => setUser(null)); }, []);
  useEffect(() => { if (user) loadNext(); }, [user, loadNext]);

  const login = async () => {
    setError(null);
    const res = await fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: loginUser, password: loginPass }) });
    const data = await res.json();
    if (!res.ok) return setError(data.error || "Login failed");
    if (data.role !== "expert") return setError("This page is for expert accounts only.");
    setUser(data);
  };

  const save = async (status: "accepted" | "rejected") => {
    if (!bundle?.pole || busy) return;
    setBusy(true); setError(null);
    try {
      const res = await fetch("/api/expert-v2/save", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pole_id: bundle.pole.pole_id, status,
          pole_type: status === "accepted" ? poleType : undefined,
          pole_material: status === "accepted" ? poleMaterial : undefined,
          transformer_present: status === "accepted" ? poleType === "DTC" : false,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Save failed");
      await loadNext();
    } catch (e) { setError(e instanceof Error ? e.message : "Save failed"); setBusy(false); }
  };

  const skip = async () => {
    if (!bundle?.pole || busy) return;
    setBusy(true);
    await fetch("/api/expert-v2/skip", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pole_id: bundle.pole.pole_id }) });
    await loadNext();
  };

  if (!user) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-[#08080f]">
        <div className="glass-panel rounded-2xl p-6 w-[380px]">
          <h1 className="text-xl font-bold mb-1 text-purple-300">Expert QC Round 2</h1>
          <p className="text-xs text-zinc-500 mb-4">Re-label poles for consistency measurement.</p>
          <input className="w-full mb-2 rounded-lg bg-black/30 border border-white/10 p-2 text-sm" placeholder="Username" value={loginUser} onChange={(e) => setLoginUser(e.target.value)} />
          <input className="w-full mb-3 rounded-lg bg-black/30 border border-white/10 p-2 text-sm" type="password" placeholder="Password" value={loginPass} onChange={(e) => setLoginPass(e.target.value)} />
          <button className="w-full rounded-lg bg-purple-600 hover:bg-purple-500 py-2 text-sm font-semibold" onClick={login}>Sign In</button>
          {error && <p className="text-red-400 text-xs mt-2">{error}</p>}
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen w-screen flex flex-col bg-[#06060c] overflow-hidden">
      <div className="border-b border-purple-500/20 px-4 py-1.5 flex items-center justify-between bg-purple-950/20">
        <div className="flex items-center gap-3">
          <div className="text-xs font-semibold text-purple-300">Expert QC Round 2</div>
          <div className="text-[10px] text-zinc-500">
            {reviewedCount !== null && poolTotal !== null ? `${reviewedCount} / ${poolTotal} reviewed` : "..."}
          </div>
          <div className="text-[10px] text-purple-400/60 italic">Consistency check — same poles you labelled in Round 1</div>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[10px] text-zinc-500">{user?.id}</span>
          <button onClick={async () => { await fetch("/api/auth/logout", { method: "POST" }); setUser(null); setBundle(null); }} className="px-2 py-0.5 rounded-md bg-white/10 hover:bg-white/20 text-[10px] text-zinc-300">Logout</button>
        </div>
      </div>

      {myStats && (
        <div className="border-b border-white/10 px-4 py-1.5 flex items-center gap-4 bg-black/30">
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] text-zinc-500">My Labelled:</span>
            <span className="text-xs font-bold text-purple-300">{myStats.total}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] text-zinc-500">Accepted:</span>
            <span className="text-xs font-bold text-emerald-400">{myStats.accepted}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] text-zinc-500">Rejected:</span>
            <span className="text-xs font-bold text-red-400">{myStats.rejected}</span>
          </div>
          <div className="h-3 w-px bg-zinc-700" />
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] text-zinc-500">All Experts:</span>
            <span className="text-xs font-bold text-zinc-300">{reviewedCount ?? "..."} / {poolTotal ?? "..."}</span>
          </div>
        </div>
      )}

      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 p-3">
          {!bundle?.pole && <div className="text-zinc-500 text-sm p-4">No more poles in your Round 2 queue.</div>}
          <div className="h-full min-h-0 flex gap-2">
            <div className="flex-1 rounded-xl border border-white/10 overflow-hidden bg-black/40 relative">
              {activeClip && (
                <>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img ref={mainImageRef} key={activeClip.key} src={activeClip.url} alt="clip"
                    onLoad={() => { const t = loadingTokenRef.current; window.setTimeout(() => { if (loadingTokenRef.current === t) setMainImageLoading(false); }, 120); }}
                    onError={() => setMainImageLoading(false)}
                    className={`w-full h-full object-contain bg-black transition-opacity duration-150 ${mainImageLoading ? "opacity-0" : "opacity-100"}`} />
                  {mainImageLoading && (
                    <div className="absolute inset-0 flex items-center justify-center bg-black/85">
                      <div className="flex items-center gap-2 text-purple-300 text-xs">
                        <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-purple-300 border-t-transparent" />
                        Buffering...
                      </div>
                    </div>
                  )}
                  <div className="absolute inset-0 pointer-events-none">
                    {selectedClipSightings.map((s) => {
                      const x1 = clamp01(Number(s.bbox_x1)), y1 = clamp01(Number(s.bbox_y1));
                      const x2 = clamp01(Number(s.bbox_x2)), y2 = clamp01(Number(s.bbox_y2));
                      return <div key={s.sighting_id} className="absolute border-2 border-purple-400/90" style={{ left: `${x1*100}%`, top: `${y1*100}%`, width: `${Math.max(0.01,x2-x1)*100}%`, height: `${Math.max(0.01,y2-y1)*100}%` }} />;
                    })}
                  </div>
                </>
              )}
            </div>
            <div className="w-28 min-w-[7rem] rounded-xl border border-white/10 bg-black/40 p-2 flex flex-col min-h-0">
              <div className="text-[10px] text-zinc-400 mb-2">{clips.length} clips</div>
              <div className="overflow-y-auto flex-1 space-y-2 pr-1">
                {clips.map((c) => (
                  <button key={c.key} onClick={() => setSelectedClipKey(c.key)}
                    onMouseEnter={() => setHoveredClipKey(c.key)} onMouseLeave={() => setHoveredClipKey(null)}
                    className={`rounded-md overflow-hidden border w-full ${selectedClip?.key === c.key ? "border-purple-500" : "border-white/10"}`}>
                    <div className="w-full h-16 bg-black">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={c.url} alt="" className="w-full h-16 object-fill" />
                    </div>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="w-[480px] border-l border-white/10 glass-panel flex flex-col min-w-0">
          <div className="h-full flex flex-col min-h-0">
            <div className="px-4 py-2 border-b border-white/10 flex items-center justify-between">
              <div className="text-[11px] text-zinc-500 font-mono truncate max-w-[220px]">{bundle?.pole?.pole_id || "—"}</div>
              <div className="flex gap-1.5">
                <button disabled={busy || !bundle?.pole} onClick={skip} className="px-2.5 py-1 rounded-md bg-white/10 hover:bg-white/20 disabled:opacity-40 text-[10px] font-semibold text-zinc-300">Skip</button>
                <button disabled={busy || !bundle?.pole} onClick={() => save("rejected")} className="px-2.5 py-1 rounded-md bg-red-700/80 hover:bg-red-600 disabled:opacity-40 text-[10px] font-semibold">Reject</button>
              </div>
            </div>
            {error && <div className="px-4 py-1 text-[10px] text-red-400">{error}</div>}
            <div className="flex-1 overflow-auto px-4 py-3 space-y-4 min-h-0">

              <div>
                <div className="text-[10px] text-zinc-400 uppercase tracking-wide mb-1.5">Reference Photos</div>
                <div className="grid grid-cols-2 gap-2">
                  {visibleEvidenceOptions.map((o) => (
                    <button key={`ev-${o.id}`}
                      onMouseEnter={() => setHoveredClipKey(o.clip_key)}
                      onMouseLeave={() => setHoveredClipKey(null)}
                      onClick={() => setSelectedRefs((prev) => { const n = new Set(prev); if (n.has(o.id)) n.delete(o.id); else n.add(o.id); return n; })}
                      className={`rounded-md border p-1.5 text-left ${selectedRefs.has(o.id) ? "border-purple-400 ring-1 ring-purple-400/50" : "border-white/10 hover:border-white/20"}`}>
                      <div className="grid grid-cols-2 gap-1.5">
                        <div>
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={o.crop_url || o.clip_url} alt="" className="w-full h-14 object-cover rounded" />
                          <div className="text-[8px] text-zinc-500 mt-0.5">Crop</div>
                        </div>
                        <div className="relative aspect-square bg-black rounded overflow-hidden">
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={o.clip_url} alt="" className="w-full h-full object-contain rounded" />
                          {clipBBoxToPercent(o.clip_bbox, o.clip_size) && (
                            <div className="absolute border border-purple-400" style={clipBBoxToPercent(o.clip_bbox, o.clip_size) || undefined} />
                          )}
                          <div className="text-[8px] text-zinc-500 mt-0.5">Clip</div>
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
                {allEvidenceOptions.length > 5 && (
                  <button onClick={() => setShowAllOptions((v) => !v)} className="text-[10px] mt-1 px-2 py-0.5 rounded bg-white/10 hover:bg-white/20 text-zinc-400">
                    {showAllOptions ? "Show fewer" : `Show all ${allEvidenceOptions.length}`}
                  </button>
                )}
              </div>

              <div>
                <div className="text-[10px] text-zinc-400 uppercase tracking-wide mb-1.5">Pole Type</div>
                <div className="flex gap-2 flex-wrap">
                  {["HT", "LT", "Dual", "DTC"].map((t) => (
                    <button key={t} onClick={() => setPoleType(t as PoleType)} className={`px-5 py-2 rounded-lg text-sm font-semibold ${poleType === t ? "bg-purple-600 text-white" : "bg-white/5 text-zinc-300 hover:bg-white/10"}`}>{t}</button>
                  ))}
                </div>
              </div>

              <div>
                <div className="text-[10px] text-zinc-400 uppercase tracking-wide mb-1.5">Pole Material</div>
                <div className="flex gap-2 flex-wrap">
                  {["Concrete", "Wooden", "Steel"].map((m) => (
                    <button key={m} onClick={() => setPoleMaterial(m as PoleMaterial)} className={`px-4 py-2 rounded-lg text-sm font-semibold ${poleMaterial === m ? "bg-purple-600 text-white" : "bg-white/5 text-zinc-300 hover:bg-white/10"}`}>{m}</button>
                  ))}
                </div>
              </div>

              <button
                disabled={busy || !bundle?.pole || poleType === "" || poleMaterial === ""}
                onClick={() => save("accepted")}
                className="w-full py-3 rounded-lg bg-purple-600 hover:bg-purple-500 disabled:opacity-40 text-base font-bold"
              >
                Submit Round 2 Label
              </button>

            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
