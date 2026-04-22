"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

type PoleType = "HT" | "LT" | "Dual" | "DTC" | "";
type PoleMaterial = "Concrete" | "Wooden" | "Steel" | "";

interface User {
  id: string;
  name: string;
  role: string;
}

interface Pole {
  pole_id: string;
  lat: number;
  lon: number;
  label: string;
  confidence: number;
  num_sightings: number;
  merged_count: number;
}

interface Artifact {
  artifact_id: string;
  type: string;
  key: string;
  url: string;
  clip_idx: number | null;
}

interface Sighting {
  sighting_id: string;
  clip_idx: number | null;
  bbox_x1: number;
  bbox_y1: number;
  bbox_x2: number;
  bbox_y2: number;
  score: number;
  label: string;
  distance_m: number;
}

interface Bundle {
  pole: Pole | null;
  artifacts: Artifact[];
  sightings: Sighting[];
  transformer_options?: TransformerOption[];
}

interface TransformerOption {
  id: string;
  crop_key: string | null;
  crop_url: string | null;
  clip_key: string;
  clip_url: string;
  clip_idx: number | null;
  clip_bbox: number[] | null;
  pano_bbox: number[] | null;
  score: number | null;
  clip_size?: number | null;
}

interface ClipMeta {
  maxScore: number;
  detections: number;
  heading: number | null;
}

type StageCard = "pole_type" | "transformer" | "pole_material" | "finalize";
const STAGE_ORDER: StageCard[] = ["pole_type", "transformer", "pole_material", "finalize"];

const GUIDE_IMAGES: Array<{ label: string; key: string; ocrHeading: string; focus: string }> = [
  { label: "HT", key: "ht", ocrHeading: "HT POLES", focus: "50% 30%" },
  { label: "LT", key: "lt", ocrHeading: "LT POLES", focus: "50% 35%" },
  { label: "Dual", key: "dual", ocrHeading: "DUAL POLES", focus: "50% 35%" },
  { label: "DTC", key: "dtc", ocrHeading: "DTC", focus: "50% 40%" },
  { label: "Material", key: "material", ocrHeading: "POLE MATERIAL", focus: "50% 35%" },
];

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function clipBBoxToPercent(
  bbox: number[] | null | undefined,
  clipSize: number | null | undefined,
): { left: string; top: string; width: string; height: string } | null {
  if (!Array.isArray(bbox) || bbox.length !== 4) return null;
  const size = Number.isFinite(clipSize) && (clipSize as number) > 0 ? (clipSize as number) : 1280;
  const clamp = (v: number) => Math.max(0, Math.min(size, Number(v)));
  const x1 = clamp(bbox[0]);
  const y1 = clamp(bbox[1]);
  const x2 = clamp(bbox[2]);
  const y2 = clamp(bbox[3]);
  return {
    left: `${(x1 / size) * 100}%`,
    top: `${(y1 / size) * 100}%`,
    width: `${Math.max(0.5, ((x2 - x1) / size) * 100)}%`,
    height: `${Math.max(0.5, ((y2 - y1) / size) * 100)}%`,
  };
}

function parseHeadingFromClipKey(key: string): number | null {
  const m = key.match(/clip_h(-?\d+)/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export default function LabelPage() {
  const [user, setUser] = useState<User | null>(null);
  const [loginUser, setLoginUser] = useState("");
  const [loginPass, setLoginPass] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [bundle, setBundle] = useState<Bundle | null>(null);
  const [busy, setBusy] = useState(false);
  const [stats, setStats] = useState<{
    total_poles: number;
    annotated: number;
    remaining: number;
    my?: {
      total: number;
      accepted: number;
      rejected: number;
      avg_minutes_per_pole: number | null;
      total_logged_minutes: number;
    };
  } | null>(null);

  const [selectedClipKey, setSelectedClipKey] = useState<string | null>(null);
  const [hoveredClipKey, setHoveredClipKey] = useState<string | null>(null);
  const [showAllClips, setShowAllClips] = useState(true);
  const [showAllTransformerOptions, setShowAllTransformerOptions] = useState(false);
  const [mainImageLoading, setMainImageLoading] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const mainImageRef = useRef<HTMLImageElement | null>(null);
  const loadingTokenRef = useRef(0);

  const [poleType, setPoleType] = useState<PoleType>("");
  const [poleMaterial, setPoleMaterial] = useState<PoleMaterial>("");
  const [crossarmPresent, setCrossarmPresent] = useState<boolean | null>(null);
  const [transformerPresent, setTransformerPresent] = useState<boolean | null>(null);
  const [transformerRefs, setTransformerRefs] = useState<Set<string>>(new Set());
  const [poleTypeRefs, setPoleTypeRefs] = useState<Set<string>>(new Set());
  const [materialRefs, setMaterialRefs] = useState<Set<string>>(new Set());
  const [notes, setNotes] = useState("");
  const [currentStage, setCurrentStage] = useState<StageCard>("pole_type");

  const clips = useMemo(() => (bundle?.artifacts || []).filter((a) => a.type === "clip"), [bundle?.artifacts]);
  const transformerOptions = useMemo(() => bundle?.transformer_options || [], [bundle?.transformer_options]);
  const clipMetaByKey = useMemo(() => {
    const byIdx = new Map<number, Sighting[]>();
    for (const s of bundle?.sightings || []) {
      if (s.clip_idx === null) continue;
      const arr = byIdx.get(s.clip_idx) || [];
      arr.push(s);
      byIdx.set(s.clip_idx, arr);
    }
    const byKey = new Map<string, ClipMeta>();
    for (const c of clips) {
      const sightingsForClip = c.clip_idx !== null ? (byIdx.get(c.clip_idx) || []) : [];
      const maxScore = sightingsForClip.length > 0
        ? Math.max(...sightingsForClip.map((s) => Number(s.score) || 0))
        : 0;
      byKey.set(c.key, {
        maxScore,
        detections: sightingsForClip.length,
        heading: parseHeadingFromClipKey(c.key),
      });
    }
    return byKey;
  }, [bundle?.sightings, clips]);
  const smartClipKeys = useMemo(() => {
    if (clips.length <= 12) return new Set(clips.map((c) => c.key));
    const ranked = [...clips].sort((a, b) => {
      const ma = clipMetaByKey.get(a.key);
      const mb = clipMetaByKey.get(b.key);
      const s = (mb?.maxScore || 0) - (ma?.maxScore || 0);
      if (s !== 0) return s;
      return (mb?.detections || 0) - (ma?.detections || 0);
    });

    const selected = new Set<string>();
    const usedHeadingBuckets = new Set<number>();
    const bucketSizeDeg = 30;

    for (const c of ranked) {
      const h = clipMetaByKey.get(c.key)?.heading;
      if (h == null) continue;
      const bucket = Math.floor((((h % 360) + 360) % 360) / bucketSizeDeg);
      if (!usedHeadingBuckets.has(bucket)) {
        selected.add(c.key);
        usedHeadingBuckets.add(bucket);
      }
      if (selected.size >= 10) break;
    }

    for (const c of ranked) {
      if (selected.size >= 12) break;
      selected.add(c.key);
    }
    return selected;
  }, [clipMetaByKey, clips]);
  const visibleClips = useMemo(
    () => showAllClips ? clips : clips.filter((c) => smartClipKeys.has(c.key)),
    [clips, showAllClips, smartClipKeys],
  );
  const allEvidenceOptions = useMemo(() => {
    const options = transformerOptions.length > 0
      ? transformerOptions
      : clips.map((c) => ({
        id: c.key,
        crop_key: null,
        crop_url: null,
        clip_key: c.key,
        clip_url: c.url,
        clip_idx: c.clip_idx,
        clip_bbox: null,
        pano_bbox: null,
        score: null,
        clip_size: null,
      } as TransformerOption));
    return options;
  }, [clips, transformerOptions]);
  const visibleEvidenceOptions = useMemo(() => {
    if (showAllTransformerOptions) return allEvidenceOptions;
    return [...allEvidenceOptions]
      .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0))
      .slice(0, 5);
  }, [allEvidenceOptions, showAllTransformerOptions]);
  const evidenceOptionById = useMemo(
    () => new Map(allEvidenceOptions.map((o) => [o.id, o])),
    [allEvidenceOptions],
  );
  const evidenceIdsByClipKey = useMemo(() => {
    const byClip = new Map<string, string[]>();
    for (const o of allEvidenceOptions) {
      const arr = byClip.get(o.clip_key) || [];
      arr.push(o.id);
      byClip.set(o.clip_key, arr);
    }
    return byClip;
  }, [allEvidenceOptions]);
  const selectedTransformerClipKeys = useMemo(
    () => new Set(Array.from(transformerRefs).map((id) => evidenceOptionById.get(id)?.clip_key).filter(Boolean) as string[]),
    [evidenceOptionById, transformerRefs],
  );
  const selectedTypeClipKeys = useMemo(
    () => new Set(Array.from(poleTypeRefs).map((id) => evidenceOptionById.get(id)?.clip_key).filter(Boolean) as string[]),
    [evidenceOptionById, poleTypeRefs],
  );
  const selectedMaterialClipKeys = useMemo(
    () => new Set(Array.from(materialRefs).map((id) => evidenceOptionById.get(id)?.clip_key).filter(Boolean) as string[]),
    [evidenceOptionById, materialRefs],
  );
  const isDTC = poleType === "DTC";
  useEffect(() => {
    setTransformerPresent(isDTC);
    if (!isDTC) setTransformerRefs(new Set());
  }, [isDTC]);
  const step1Complete = poleType !== "" && poleTypeRefs.size > 0;
  const step3Complete = isDTC ? transformerRefs.size > 0 : true;
  const step4Complete = poleMaterial !== "" && materialRefs.size > 0;
  const activeCard = currentStage;
  const activeTask = activeCard === "pole_type"
    ? "Pole Type"
    : activeCard === "transformer"
      ? "Transformer"
      : activeCard === "pole_material"
        ? "Pole Material"
        : "Finalize";
  const activeGuideLabel = activeCard === "pole_type"
    ? (poleType || "HT")
    : activeCard === "transformer"
      ? "DTC"
      : activeCard === "pole_material"
        ? "Material"
        : (poleType || "HT");
  const activeGuide = GUIDE_IMAGES.find((g) => g.label === activeGuideLabel) || GUIDE_IMAGES[0];
  const showPhotoPanel = true;
  const selectedClip = clips.find((c) => c.key === selectedClipKey) || clips[0] || null;
  const activeClip = clips.find((c) => c.key === hoveredClipKey) || selectedClip;
  useEffect(() => {
    loadingTokenRef.current += 1;
    const token = loadingTokenRef.current;
    if (!activeClip?.url) {
      setMainImageLoading(false);
      return;
    }
    setMainImageLoading(true);
    const minBufferMs = 180;
    if (mainImageRef.current?.complete) {
      window.setTimeout(() => {
        if (loadingTokenRef.current === token) {
          setMainImageLoading(false);
        }
      }, minBufferMs);
    }
  }, [activeClip?.key, activeClip?.url]);
  const selectedClipSightings = useMemo(() => {
    if (!bundle || !activeClip) return [];
    if (activeClip.clip_idx !== null) {
      const byIdx = bundle.sightings.filter((s) => s.clip_idx === activeClip.clip_idx);
      if (byIdx.length > 0) return byIdx;
    }
    return bundle.sightings
      .filter((s) => [s.bbox_x1, s.bbox_y1, s.bbox_x2, s.bbox_y2].some((v) => Number(v) !== 0))
      .slice(0, 8);
  }, [bundle, activeClip]);
  const thumbnailBoxesByClipKey = useMemo(() => {
    const byKey = new Map<string, Array<{ left: string; top: string; width: string; height: string }>>();
    const sightingsByIdx = new Map<number, Sighting[]>();
    for (const s of bundle?.sightings || []) {
      if (s.clip_idx === null) continue;
      const arr = sightingsByIdx.get(s.clip_idx) || [];
      arr.push(s);
      sightingsByIdx.set(s.clip_idx, arr);
    }
    for (const c of clips) {
      const matches = c.clip_idx === null ? [] : (sightingsByIdx.get(c.clip_idx) || []);
      const boxes = matches.map((s) => ({
        left: `${clamp01(Number(s.bbox_x1)) * 100}%`,
        top: `${clamp01(Number(s.bbox_y1)) * 100}%`,
        width: `${Math.max(0.01, clamp01(Number(s.bbox_x2)) - clamp01(Number(s.bbox_x1))) * 100}%`,
        height: `${Math.max(0.01, clamp01(Number(s.bbox_y2)) - clamp01(Number(s.bbox_y1))) * 100}%`,
      }));
      byKey.set(c.key, boxes);
    }
    return byKey;
  }, [bundle?.sightings, clips]);
  const toggleSelectionFromClip = useCallback((clipKey: string) => {
    const candidateIds = evidenceIdsByClipKey.get(clipKey) || [];
    if (candidateIds.length === 0) return;
    const id = candidateIds[0];
    if (activeCard === "pole_type") {
      setPoleTypeRefs((prev) => {
        const n = new Set(prev);
        if (n.has(id)) n.delete(id);
        else n.add(id);
        return n;
      });
      return;
    }
    if (activeCard === "transformer") {
      setTransformerRefs((prev) => {
        const n = new Set(prev);
        if (n.has(id)) n.delete(id);
        else n.add(id);
        return n;
      });
      return;
    }
    if (activeCard === "pole_material") {
      setMaterialRefs((prev) => {
        const n = new Set(prev);
        if (n.has(id)) n.delete(id);
        else n.add(id);
        return n;
      });
    }
  }, [activeCard, evidenceIdsByClipKey]);

  const resetForm = useCallback(() => {
    setPoleType("");
    setPoleMaterial("");
    setCrossarmPresent(null);
    setTransformerPresent(null);
    setTransformerRefs(new Set());
    setPoleTypeRefs(new Set());
    setMaterialRefs(new Set());
    setNotes("");
    setCurrentStage("pole_type");
    setShowAllClips(true);
    setShowAllTransformerOptions(false);
    setHoveredClipKey(null);
  }, []);

  const canProceedFromCurrent = useMemo(() => {
    if (activeCard === "pole_type") return step1Complete;
    if (activeCard === "transformer") return step3Complete;
    if (activeCard === "pole_material") return step4Complete;
    return true;
  }, [activeCard, step1Complete, step3Complete, step4Complete]);

  const goNextStage = useCallback(() => {
    if (!canProceedFromCurrent) {
      setError(`Please complete ${activeTask} before going next.`);
      return;
    }
    setError(null);
    const idx = STAGE_ORDER.indexOf(activeCard);
    if (idx >= 0 && idx < STAGE_ORDER.length - 1) {
      let next = STAGE_ORDER[idx + 1];
      if (next === "transformer" && !isDTC) {
        next = "pole_material";
      }
      setCurrentStage(next);
    }
  }, [activeCard, activeTask, canProceedFromCurrent, isDTC]);

  const goPrevStage = useCallback(() => {
    setError(null);
    const idx = STAGE_ORDER.indexOf(activeCard);
    if (idx > 0) {
      let prev = STAGE_ORDER[idx - 1];
      if (prev === "transformer" && !isDTC) {
        prev = "pole_type";
      }
      setCurrentStage(prev);
    }
  }, [activeCard, isDTC]);

  const loadNext = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const [nextRes, statsRes] = await Promise.all([
        fetch("/api/annotations/next", { cache: "no-store" }),
        fetch("/api/annotations/stats", { cache: "no-store" }),
      ]);
      if (nextRes.status === 401 || statsRes.status === 401) {
        setUser(null);
        setBundle(null);
        setStats(null);
        setError("Session expired. Please sign in again.");
        return;
      }
      const nextJson = (await nextRes.json()) as Bundle & { error?: string };
      const statsJson = await statsRes.json();
      if (!nextRes.ok) {
        throw new Error(nextJson.error || "Failed to fetch queue");
      }
      if (!statsRes.ok) {
        throw new Error(statsJson?.error || "Failed to fetch stats");
      }
      setBundle(nextJson);
      setStats(statsJson);
      setSelectedClipKey(nextJson.artifacts?.find((a) => a.type === "clip")?.key || null);
      resetForm();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load next pole.");
    } finally {
      setBusy(false);
    }
  }, [resetForm]);

  useEffect(() => {
    fetch("/api/auth/me")
      .then((r) => r.json())
      .then((d) => setUser(d.user || null))
      .catch(() => setUser(null));
  }, []);

  useEffect(() => {
    const doLogout = () => {
      navigator.sendBeacon("/api/auth/logout-beacon");
    };
    window.addEventListener("beforeunload", doLogout);
    const onVisChange = () => {
      if (document.visibilityState === "hidden") {
        navigator.sendBeacon("/api/auth/logout-beacon");
      }
    };
    document.addEventListener("visibilitychange", onVisChange);
    return () => {
      window.removeEventListener("beforeunload", doLogout);
      document.removeEventListener("visibilitychange", onVisChange);
    };
  }, []);

  useEffect(() => {
    if (!user) return;
    fetch("/api/annotations/init", { method: "POST" }).finally(() => loadNext());
  }, [user, loadNext]);

  const login = async () => {
    setError(null);
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: loginUser, password: loginPass }),
    });
    const data = await res.json();
    if (!res.ok) return setError(data.error || "Login failed");
    if (data.role === "expert") return setError("Expert accounts must use /expert page.");
    setUser(data);
  };

  const save = async (status: "accepted" | "rejected") => {
    if (!bundle?.pole || busy) return;
    const payload = {
      pole_id: bundle.pole.pole_id,
      status,
      pole_type: status === "accepted" ? poleType : undefined,
      pole_material: status === "accepted" ? poleMaterial : undefined,
      crossarm_present: undefined,
      transformer_present: status === "accepted" ? poleType === "DTC" : false,
      transformer_reference_images: [],
      transformer_references: status === "accepted" && poleType === "DTC"
        ? allEvidenceOptions
          .filter((o) => poleTypeRefs.has(o.id))
          .map((o) => ({
            crop_key: o.crop_key,
            clip_key: o.clip_key,
            clip_bbox: o.clip_bbox,
            pano_bbox: o.pano_bbox,
            score: o.score,
            clip_size: o.clip_size ?? null,
          }))
        : [],
      pole_type_reference_images: [],
      material_reference_images: [],
      pole_type_references: status === "accepted"
        ? allEvidenceOptions
          .filter((o) => poleTypeRefs.has(o.id))
          .map((o) => ({
            crop_key: o.crop_key,
            clip_key: o.clip_key,
            clip_bbox: o.clip_bbox,
            pano_bbox: o.pano_bbox,
            score: o.score,
            clip_size: o.clip_size ?? null,
          }))
        : [],
      material_references: status === "accepted"
        ? allEvidenceOptions
          .filter((o) => materialRefs.has(o.id))
          .map((o) => ({
            crop_key: o.crop_key,
            clip_key: o.clip_key,
            clip_bbox: o.clip_bbox,
            pano_bbox: o.pano_bbox,
            score: o.score,
            clip_size: o.clip_size ?? null,
          }))
        : [],
      notes: notes || undefined,
    };
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/annotations/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Save failed");
      await loadNext();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
      setBusy(false);
    }
  };

  const skip = async () => {
    if (!bundle?.pole || busy) return;
    setBusy(true);
    await fetch("/api/annotations/skip", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pole_id: bundle.pole.pole_id }),
    });
    await loadNext();
  };

  if (user && user.role === "expert") {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-[#08080f]">
        <div className="glass-panel rounded-2xl p-6 w-[380px] text-center">
          <h1 className="text-xl font-bold mb-2 text-amber-300">Expert Account</h1>
          <p className="text-sm text-zinc-400 mb-4">Expert accounts cannot access the labeller dashboard. Please use the expert QC page.</p>
          <a href="/expert" className="inline-block rounded-lg bg-amber-600 hover:bg-amber-500 px-5 py-2 text-sm font-semibold">Go to Expert QC</a>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-[#08080f]">
        <div className="glass-panel rounded-2xl p-6 w-[380px]">
          <h1 className="text-xl font-bold mb-1">Labeller Login</h1>
          <p className="text-xs text-zinc-500 mb-4">Sign in to start the queue.</p>
          <input className="w-full mb-2 rounded-lg bg-black/30 border border-white/10 p-2 text-sm" placeholder="Username" value={loginUser} onChange={(e) => setLoginUser(e.target.value)} />
          <input className="w-full mb-3 rounded-lg bg-black/30 border border-white/10 p-2 text-sm" type="password" placeholder="Password" value={loginPass} onChange={(e) => setLoginPass(e.target.value)} />
          <button className="w-full rounded-lg bg-cyan-600 hover:bg-cyan-500 py-2 text-sm font-semibold" onClick={login}>Sign In</button>
          {error && <p className="text-red-400 text-xs mt-2">{error}</p>}
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen w-screen flex flex-col bg-[#06060c] overflow-hidden">
      <div className="border-b border-white/5 px-4 py-1.5 flex items-center justify-between bg-black/40">
        <div className="flex items-center gap-3">
          <div className="text-xs font-semibold text-zinc-300">Pole Labelling</div>
          <div className="text-[10px] text-zinc-500">
            {stats ? `${stats.annotated} / ${stats.total_poles}` : "..."}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[10px] text-zinc-500">{user?.id}</span>
          <button
            onClick={async () => {
              await fetch("/api/auth/logout", { method: "POST" });
              setUser(null);
              setBundle(null);
              setStats(null);
            }}
            className="px-2 py-0.5 rounded-md bg-white/10 hover:bg-white/20 text-[10px] text-zinc-300"
          >
            Logout
          </button>
        </div>
      </div>
      {stats?.my && (
        <div className="border-b border-white/5 bg-gradient-to-r from-cyan-950/30 via-black/40 to-emerald-950/20 px-4 py-2">
          <div className="flex items-center gap-2">
            <div className="flex-1 rounded-lg border border-white/10 bg-black/40 px-3 py-1.5 text-center">
              <div className="text-lg font-bold text-zinc-100">{stats.my.total}</div>
              <div className="text-[9px] text-zinc-500 uppercase tracking-wide">Labeled</div>
            </div>
            <div className="flex-1 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-3 py-1.5 text-center">
              <div className="text-lg font-bold text-emerald-300">{stats.my.accepted}</div>
              <div className="text-[9px] text-zinc-500 uppercase tracking-wide">Accepted</div>
            </div>
            <div className="flex-1 rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-1.5 text-center">
              <div className="text-lg font-bold text-rose-300">{stats.my.rejected}</div>
              <div className="text-[9px] text-zinc-500 uppercase tracking-wide">Rejected</div>
            </div>
            <div className="flex-1 rounded-lg border border-cyan-500/25 bg-cyan-500/10 px-3 py-1.5 text-center">
              <div className="text-lg font-bold text-cyan-300">{stats.my.avg_minutes_per_pole !== null ? stats.my.avg_minutes_per_pole.toFixed(1) : "-"}</div>
              <div className="text-[9px] text-zinc-500 uppercase tracking-wide">Min/Pole</div>
            </div>
            <div className="flex-1 rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-1.5 text-center">
              <div className="text-lg font-bold text-amber-300">{stats.my.total_logged_minutes >= 60 ? `${(stats.my.total_logged_minutes / 60).toFixed(1)}h` : `${Math.round(stats.my.total_logged_minutes)}m`}</div>
              <div className="text-[9px] text-zinc-500 uppercase tracking-wide">Total Time</div>
            </div>
          </div>
        </div>
      )}
      <div className="flex-1 min-h-0 flex flex-col">
        <div className={`${guideOpen ? "h-[60%]" : "flex-1"} min-h-0 flex`}>
          <div className="flex-1 min-w-0 p-3">
            {!bundle?.pole && <div className="text-zinc-500 text-sm p-4">No unlabelled poles available.</div>}
            {showPhotoPanel ? (
              <div className="h-full min-h-0 flex gap-2">
                <div className="flex-1 rounded-xl border border-white/10 overflow-hidden bg-black/40 relative">
                  {activeClip && (
                    <>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        ref={mainImageRef}
                        key={activeClip.key}
                        src={activeClip.url}
                        alt="clip"
                        onLoad={() => {
                          const token = loadingTokenRef.current;
                          window.setTimeout(() => {
                            if (loadingTokenRef.current === token) {
                              setMainImageLoading(false);
                            }
                          }, 120);
                        }}
                        onError={() => setMainImageLoading(false)}
                        className={`w-full h-full object-contain bg-black transition-opacity duration-150 ${mainImageLoading ? "opacity-0" : "opacity-100"}`}
                      />
                      {mainImageLoading && (
                        <div className="absolute inset-0 flex items-center justify-center bg-black/85">
                          <div className="flex items-center gap-2 text-cyan-300 text-xs">
                            <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-cyan-300 border-t-transparent" />
                            Buffering...
                          </div>
                        </div>
                      )}
                      <div className="absolute inset-0 pointer-events-none">
                        {selectedClipSightings.map((s) => {
                          const x1 = clamp01(Number(s.bbox_x1));
                          const y1 = clamp01(Number(s.bbox_y1));
                          const x2 = clamp01(Number(s.bbox_x2));
                          const y2 = clamp01(Number(s.bbox_y2));
                          return (
                            <div
                              key={s.sighting_id}
                              className="absolute border-2 border-cyan-400/90"
                              style={{
                                left: `${x1 * 100}%`,
                                top: `${y1 * 100}%`,
                                width: `${Math.max(0.01, x2 - x1) * 100}%`,
                                height: `${Math.max(0.01, y2 - y1) * 100}%`,
                              }}
                            />
                          );
                        })}
                      </div>
                    </>
                  )}
                </div>
                <div className="w-28 min-w-[7rem] rounded-xl border border-white/10 bg-black/40 p-2 flex flex-col min-h-0">
                  <div className="text-[10px] text-zinc-400 mb-2">
                    {visibleClips.length}/{clips.length}
                  </div>
                  {clips.length > 12 && (
                    <button
                      onClick={() => setShowAllClips((v) => !v)}
                      className="text-[10px] px-2 py-1 rounded-md bg-white/10 hover:bg-white/20 mb-2"
                    >
                      {showAllClips ? "Focus" : "All"}
                    </button>
                  )}
                  <div className="overflow-y-auto flex-1 space-y-2 pr-1">
                    {visibleClips.map((c) => (
                      <button
                        key={c.key}
                        onClick={() => {
                          setSelectedClipKey(c.key);
                          toggleSelectionFromClip(c.key);
                        }}
                        onMouseEnter={() => setHoveredClipKey(c.key)}
                        onMouseLeave={() => setHoveredClipKey(null)}
                        className={`rounded-md overflow-hidden border w-full ${selectedClip?.key === c.key ? "border-cyan-500" : "border-white/10"} ${selectedTransformerClipKeys.has(c.key) ? "ring-2 ring-emerald-500/50" : selectedTypeClipKeys.has(c.key) ? "ring-2 ring-cyan-500/40" : selectedMaterialClipKeys.has(c.key) ? "ring-2 ring-amber-500/40" : ""}`}
                      >
                        <div className="relative w-full h-16 bg-black">
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={c.url} alt="" className="w-full h-16 object-fill" />
                          <div className="absolute inset-0 pointer-events-none">
                            {(thumbnailBoxesByClipKey.get(c.key) || []).map((b, i) => (
                              <div
                                key={`${c.key}-bbox-${i}`}
                                className="absolute border border-cyan-400/80"
                                style={b}
                              />
                            ))}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <div className="h-full rounded-xl border border-white/10 bg-black/20 flex items-center justify-center">
                <div className="text-center text-zinc-500 text-sm">Photo panel unavailable.</div>
              </div>
            )}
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
              <div className="text-[10px] text-zinc-400 uppercase tracking-wide mb-1.5">Select Reference Photos</div>
              <div className="grid grid-cols-2 gap-2">
                {visibleEvidenceOptions.map((o) => (
                  <button
                    key={`ev-${o.id}`}
                    onMouseEnter={() => setHoveredClipKey(o.clip_key)}
                    onMouseLeave={() => setHoveredClipKey(null)}
                    onClick={() => {
                      const toggle = (setter: React.Dispatch<React.SetStateAction<Set<string>>>) => {
                        setter((prev) => { const n = new Set(prev); if (n.has(o.id)) n.delete(o.id); else n.add(o.id); return n; });
                      };
                      toggle(setPoleTypeRefs);
                      toggle(setMaterialRefs);
                      if (isDTC) toggle(setTransformerRefs);
                    }}
                    className={`rounded-md border p-1.5 text-left ${poleTypeRefs.has(o.id) ? "border-cyan-400 ring-1 ring-cyan-400/50" : "border-white/10 hover:border-white/20"}`}
                  >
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
                          <div className="absolute border border-cyan-400" style={clipBBoxToPercent(o.clip_bbox, o.clip_size) || undefined} />
                        )}
                        <div className="text-[8px] text-zinc-500 mt-0.5">Clip</div>
                      </div>
                    </div>
                  </button>
                ))}
              </div>
              {allEvidenceOptions.length > 5 && (
                <button onClick={() => setShowAllTransformerOptions((v) => !v)} className="text-[10px] mt-1 px-2 py-0.5 rounded bg-white/10 hover:bg-white/20 text-zinc-400">
                  {showAllTransformerOptions ? "Show fewer" : `Show all ${allEvidenceOptions.length}`}
                </button>
              )}
              <div className="text-[10px] text-zinc-500 mt-1">{poleTypeRefs.size} photo(s) selected</div>
            </div>

            <div>
              <div className="text-[10px] text-zinc-400 uppercase tracking-wide mb-1.5">Pole Type</div>
              <div className="flex gap-2 flex-wrap">
                {["HT", "LT", "Dual", "DTC"].map((t) => (
                  <button key={t} onClick={() => setPoleType(t as PoleType)} className={`px-5 py-2 rounded-lg text-sm font-semibold ${poleType === t ? "bg-cyan-600 text-white" : "bg-white/5 text-zinc-300 hover:bg-white/10"}`}>{t}</button>
                ))}
              </div>
            </div>

            <div>
              <div className="text-[10px] text-zinc-400 uppercase tracking-wide mb-1.5">Pole Material</div>
              <div className="flex gap-2 flex-wrap">
                {["Concrete", "Wooden", "Steel"].map((m) => (
                  <button key={m} onClick={() => setPoleMaterial(m as PoleMaterial)} className={`px-4 py-2 rounded-lg text-sm font-semibold ${poleMaterial === m ? "bg-cyan-600 text-white" : "bg-white/5 text-zinc-300 hover:bg-white/10"}`}>{m}</button>
                ))}
              </div>
            </div>

            <button
              disabled={busy || !bundle?.pole || poleType === "" || poleMaterial === "" || poleTypeRefs.size === 0}
              onClick={() => save("accepted")}
              className="w-full py-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-base font-bold"
            >
              Submit
            </button>

          </div>
        </div>
      </div>
        </div>
        <div className="border-t border-white/10 bg-[#07070d]">
          <button
            onClick={() => setGuideOpen((v) => !v)}
            className="w-full flex items-center justify-between px-4 py-2 hover:bg-white/5 transition-colors"
          >
            <span className="text-xs font-semibold text-zinc-300">
              Labelling Guide ({activeGuideLabel})
            </span>
            <span className="text-zinc-500 text-xs">{guideOpen ? "Hide" : "Show"} ▾</span>
          </button>
          {guideOpen && (
            <div className="px-3 pb-3 overflow-auto" style={{ maxHeight: "40vh" }}>
              <div className="rounded-lg border border-cyan-500/40 overflow-hidden bg-black/40">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={`/api/guide-image/${activeGuide.key}`}
                  alt={`${activeGuideLabel} guide`}
                  className="w-full object-contain bg-black"
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
