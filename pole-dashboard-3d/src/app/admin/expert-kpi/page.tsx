"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

interface KPI {
  v1_pool: { total: number; reviewed: number };
  v2_pool: { total: number; reviewed: number };
  v1_by_expert: Array<{ expert_id: string; total: number; accepted: number; rejected: number; avg_min_per_pole: number }>;
  v2_by_expert: Array<{ expert_id: string; total: number; accepted: number; rejected: number }>;
  v1_vs_labeller: { compared: number; type_match: number; material_match: number; transformer_match: number; full_match: number };
  v1_per_labeller: Array<{ labeller_id: string; compared: number; type_match: number; material_match: number; full_match: number }>;
  v1_vs_v2_pairs: Array<{ v1_expert: string; v2_expert: string; compared: number; type_match: number; material_match: number; full_match: number }>;
  v1_vs_v2_overall: { compared: number; type_match: number; material_match: number; full_match: number; status_match: number };
  type_confusion: Array<{ labeller_type: string; expert_type: string; count: number }>;
  v2_type_confusion: Array<{ v1_type: string; v2_type: string; count: number }>;
  daily_v1: Array<{ day: string; cnt: number }>;
  daily_v2: Array<{ day: string; cnt: number }>;
}

function pct(num: number, den: number) {
  return den > 0 ? `${((num / den) * 100).toFixed(1)}%` : "—";
}

function Bar({ value, max, color }: { value: number; max: number; color: string }) {
  const w = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return <div className="h-3 rounded-full bg-white/10 w-full"><div className={`h-3 rounded-full ${color}`} style={{ width: `${w}%` }} /></div>;
}

export default function ExpertKPIPage() {
  const [kpi, setKpi] = useState<KPI | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [user, setUser] = useState<{ id: string; role: string } | null>(null);

  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "auto";
    return () => { document.body.style.overflow = prev; };
  }, []);

  useEffect(() => {
    fetch("/api/auth/me").then(r => r.json()).then(d => {
      if (d.user?.role !== "admin") { setError("Admin access only"); return; }
      setUser(d.user);
    }).catch(() => setError("Not logged in"));
  }, []);

  useEffect(() => {
    if (!user) return;
    fetch("/api/expert/kpi").then(r => r.json()).then(setKpi).catch(() => setError("Failed to load KPI"));
  }, [user]);

  if (error) return (
    <div className="h-screen flex items-center justify-center bg-[#06060c]">
      <div className="text-center">
        <p className="text-red-400 text-lg mb-4">{error}</p>
        <Link href="/" className="text-cyan-400 underline text-sm">Back to Dashboard</Link>
      </div>
    </div>
  );

  if (!kpi) return (
    <div className="h-screen flex items-center justify-center bg-[#06060c]">
      <div className="text-zinc-500">Loading KPI data...</div>
    </div>
  );

  const v1c = kpi.v1_vs_labeller;
  const v2c = kpi.v1_vs_v2_overall;

  return (
    <div className="min-h-screen bg-[#06060c] text-zinc-200 p-6">
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header */}
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold text-white">Expert QC KPI Dashboard</h1>
            <p className="text-xs text-zinc-500 mt-1">Admin-only view of expert labelling quality metrics</p>
          </div>
          <div className="flex gap-2">
            <Link href="/" className="px-3 py-1.5 rounded-lg border border-white/15 bg-white/5 text-xs hover:bg-white/10">Main Map</Link>
            <Link href="/progress" className="px-3 py-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 text-xs text-emerald-300 hover:bg-emerald-500/20">Progress</Link>
            <Link href="/expert-v2" className="px-3 py-1.5 rounded-lg border border-purple-500/30 bg-purple-500/10 text-xs text-purple-300 hover:bg-purple-500/20">QC Round 2</Link>
          </div>
        </div>

        {/* Pool Stats */}
        <div className="grid grid-cols-4 gap-4">
          {[
            { label: "V1 Pool", val: `${kpi.v1_pool.reviewed} / ${kpi.v1_pool.total}`, sub: "reviewed", color: "text-amber-300" },
            { label: "V2 Pool", val: `${kpi.v2_pool.reviewed} / ${kpi.v2_pool.total}`, sub: "reviewed", color: "text-purple-300" },
            { label: "V1 vs Labeller Agreement", val: pct(Number(v1c.full_match), Number(v1c.compared)), sub: `${v1c.compared} compared`, color: "text-emerald-300" },
            { label: "V1 vs V2 Consistency", val: v2c.compared > 0 ? pct(Number(v2c.full_match), Number(v2c.compared)) : "No data yet", sub: `${v2c.compared} compared`, color: "text-cyan-300" },
          ].map((c) => (
            <div key={c.label} className="rounded-xl border border-white/10 bg-white/5 p-4">
              <div className="text-[10px] text-zinc-500 uppercase tracking-wide">{c.label}</div>
              <div className={`text-2xl font-bold mt-1 ${c.color}`}>{c.val}</div>
              <div className="text-[10px] text-zinc-500 mt-0.5">{c.sub}</div>
            </div>
          ))}
        </div>

        {/* Per Expert V1 Stats */}
        <div className="rounded-xl border border-white/10 bg-white/5 p-5">
          <h2 className="text-sm font-semibold text-amber-300 mb-3">Per-Expert Volume (Round 1)</h2>
          <table className="w-full text-xs">
            <thead><tr className="text-zinc-500 border-b border-white/10">
              <th className="text-left py-1.5">Expert</th><th className="text-right">Total</th><th className="text-right">Accepted</th><th className="text-right">Rejected</th><th className="text-right">Avg min/pole</th><th className="w-40"></th>
            </tr></thead>
            <tbody>
              {kpi.v1_by_expert.map((e) => (
                <tr key={e.expert_id} className="border-b border-white/5">
                  <td className="py-1.5 font-mono">{e.expert_id}</td>
                  <td className="text-right">{e.total}</td>
                  <td className="text-right text-emerald-400">{e.accepted}</td>
                  <td className="text-right text-red-400">{e.rejected}</td>
                  <td className="text-right">{Number(e.avg_min_per_pole).toFixed(1)}</td>
                  <td className="px-2"><Bar value={Number(e.total)} max={Math.max(...kpi.v1_by_expert.map(x => Number(x.total)))} color="bg-amber-500" /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Per Expert V2 Stats */}
        {kpi.v2_by_expert.length > 0 && (
          <div className="rounded-xl border border-white/10 bg-white/5 p-5">
            <h2 className="text-sm font-semibold text-purple-300 mb-3">Per-Expert Volume (Round 2)</h2>
            <table className="w-full text-xs">
              <thead><tr className="text-zinc-500 border-b border-white/10">
                <th className="text-left py-1.5">Expert</th><th className="text-right">Total</th><th className="text-right">Accepted</th><th className="text-right">Rejected</th><th className="w-40"></th>
              </tr></thead>
              <tbody>
                {kpi.v2_by_expert.map((e) => (
                  <tr key={e.expert_id} className="border-b border-white/5">
                    <td className="py-1.5 font-mono">{e.expert_id}</td>
                    <td className="text-right">{e.total}</td>
                    <td className="text-right text-emerald-400">{e.accepted}</td>
                    <td className="text-right text-red-400">{e.rejected}</td>
                    <td className="px-2"><Bar value={Number(e.total)} max={Math.max(...kpi.v2_by_expert.map(x => Number(x.total)), 1)} color="bg-purple-500" /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="grid grid-cols-2 gap-4">
          {/* V1 vs Labeller Agreement */}
          <div className="rounded-xl border border-white/10 bg-white/5 p-5">
            <h2 className="text-sm font-semibold text-emerald-300 mb-3">Expert V1 vs Original Labeller</h2>
            <div className="space-y-2 text-xs">
              {[
                { label: "Pole Type", val: Number(v1c.type_match), tot: Number(v1c.compared), color: "bg-emerald-500" },
                { label: "Material", val: Number(v1c.material_match), tot: Number(v1c.compared), color: "bg-blue-500" },
                { label: "Transformer", val: Number(v1c.transformer_match), tot: Number(v1c.compared), color: "bg-amber-500" },
                { label: "Full Match", val: Number(v1c.full_match), tot: Number(v1c.compared), color: "bg-cyan-500" },
              ].map((m) => (
                <div key={m.label} className="flex items-center gap-2">
                  <span className="w-24 text-zinc-400">{m.label}</span>
                  <div className="flex-1"><Bar value={m.val} max={m.tot} color={m.color} /></div>
                  <span className="w-16 text-right font-mono">{pct(m.val, m.tot)}</span>
                </div>
              ))}
            </div>
          </div>

          {/* V1 vs V2 Inter-Rater Consistency */}
          <div className="rounded-xl border border-white/10 bg-white/5 p-5">
            <h2 className="text-sm font-semibold text-cyan-300 mb-3">V1 vs V2 Inter-Rater Consistency</h2>
            {Number(v2c.compared) === 0 ? (
              <p className="text-zinc-500 text-xs">No V2 labels yet. Experts need to complete QC Testing first.</p>
            ) : (
              <>
                <div className="space-y-2 text-xs mb-4">
                  {[
                    { label: "Type Match", val: Number(v2c.type_match), tot: Number(v2c.compared), color: "bg-cyan-500" },
                    { label: "Material", val: Number(v2c.material_match), tot: Number(v2c.compared), color: "bg-blue-500" },
                    { label: "Full Match", val: Number(v2c.full_match), tot: Number(v2c.compared), color: "bg-emerald-500" },
                  ].map((m) => (
                    <div key={m.label} className="flex items-center gap-2">
                      <span className="w-24 text-zinc-400">{m.label}</span>
                      <div className="flex-1"><Bar value={m.val} max={m.tot} color={m.color} /></div>
                      <span className="w-16 text-right font-mono">{pct(m.val, m.tot)}</span>
                    </div>
                  ))}
                </div>
                {kpi.v1_vs_v2_pairs.length > 0 && (
                  <>
                    <h3 className="text-[10px] text-zinc-400 uppercase tracking-wide mt-4 mb-2">Per-Pair Consistency</h3>
                    <table className="w-full text-[10px]">
                      <thead><tr className="text-zinc-500 border-b border-white/10">
                        <th className="text-left py-1">V1 Expert</th><th className="text-left">V2 Expert</th><th className="text-right">Compared</th><th className="text-right">Type %</th><th className="text-right">Material %</th><th className="text-right">Full %</th>
                      </tr></thead>
                      <tbody>
                        {kpi.v1_vs_v2_pairs.map((p) => (
                          <tr key={`${p.v1_expert}-${p.v2_expert}`} className="border-b border-white/5">
                            <td className="py-1 font-mono">{p.v1_expert}</td>
                            <td className="font-mono">{p.v2_expert}</td>
                            <td className="text-right">{p.compared}</td>
                            <td className="text-right">{pct(Number(p.type_match), Number(p.compared))}</td>
                            <td className="text-right">{pct(Number(p.material_match), Number(p.compared))}</td>
                            <td className="text-right font-semibold">{pct(Number(p.full_match), Number(p.compared))}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </>
                )}
              </>
            )}
          </div>
        </div>

        {/* Per-Labeller Agreement */}
        {kpi.v1_per_labeller.length > 0 && (
          <div className="rounded-xl border border-white/10 bg-white/5 p-5">
            <h2 className="text-sm font-semibold text-emerald-300 mb-3">Per-Labeller Accuracy (Expert V1 vs Labeller)</h2>
            <table className="w-full text-xs">
              <thead><tr className="text-zinc-500 border-b border-white/10">
                <th className="text-left py-1.5">Labeller</th><th className="text-right">Compared</th><th className="text-right">Type Match</th><th className="text-right">Material Match</th><th className="text-right">Full Match</th>
              </tr></thead>
              <tbody>
                {kpi.v1_per_labeller.map((l) => (
                  <tr key={l.labeller_id} className="border-b border-white/5">
                    <td className="py-1.5 font-mono">{l.labeller_id}</td>
                    <td className="text-right">{l.compared}</td>
                    <td className="text-right">{pct(Number(l.type_match), Number(l.compared))}</td>
                    <td className="text-right">{pct(Number(l.material_match), Number(l.compared))}</td>
                    <td className="text-right font-semibold">{pct(Number(l.full_match), Number(l.compared))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Confusion Matrices */}
        <div className="grid grid-cols-2 gap-4">
          {kpi.type_confusion.length > 0 && (
            <div className="rounded-xl border border-white/10 bg-white/5 p-5">
              <h2 className="text-sm font-semibold text-amber-300 mb-3">Type Mismatches: Labeller vs Expert V1</h2>
              <table className="w-full text-xs">
                <thead><tr className="text-zinc-500 border-b border-white/10">
                  <th className="text-left py-1">Labeller said</th><th className="text-left">Expert said</th><th className="text-right">Count</th>
                </tr></thead>
                <tbody>
                  {kpi.type_confusion.map((c, i) => (
                    <tr key={i} className="border-b border-white/5">
                      <td className="py-1">{c.labeller_type}</td>
                      <td>{c.expert_type}</td>
                      <td className="text-right font-mono">{c.count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {kpi.v2_type_confusion.length > 0 && (
            <div className="rounded-xl border border-white/10 bg-white/5 p-5">
              <h2 className="text-sm font-semibold text-purple-300 mb-3">Type Mismatches: V1 vs V2 (Self-Inconsistency)</h2>
              <table className="w-full text-xs">
                <thead><tr className="text-zinc-500 border-b border-white/10">
                  <th className="text-left py-1">V1 label</th><th className="text-left">V2 label</th><th className="text-right">Count</th>
                </tr></thead>
                <tbody>
                  {kpi.v2_type_confusion.map((c, i) => (
                    <tr key={i} className="border-b border-white/5">
                      <td className="py-1">{c.v1_type}</td>
                      <td>{c.v2_type}</td>
                      <td className="text-right font-mono">{c.count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Daily Trend */}
        <div className="rounded-xl border border-white/10 bg-white/5 p-5">
          <h2 className="text-sm font-semibold text-white mb-3">Daily Annotation Counts</h2>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <div className="text-[10px] text-amber-300 mb-1">Round 1</div>
              <div className="space-y-0.5 max-h-48 overflow-y-auto">
                {kpi.daily_v1.slice(-14).map((d) => (
                  <div key={d.day} className="flex items-center gap-2 text-[10px]">
                    <span className="w-20 text-zinc-500">{new Date(d.day).toLocaleDateString()}</span>
                    <div className="flex-1"><Bar value={Number(d.cnt)} max={Math.max(...kpi.daily_v1.map(x => Number(x.cnt)))} color="bg-amber-500/70" /></div>
                    <span className="w-10 text-right font-mono">{d.cnt}</span>
                  </div>
                ))}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-purple-300 mb-1">Round 2</div>
              {kpi.daily_v2.length === 0 ? (
                <p className="text-zinc-500 text-[10px]">No V2 data yet</p>
              ) : (
                <div className="space-y-0.5 max-h-48 overflow-y-auto">
                  {kpi.daily_v2.slice(-14).map((d) => (
                    <div key={d.day} className="flex items-center gap-2 text-[10px]">
                      <span className="w-20 text-zinc-500">{new Date(d.day).toLocaleDateString()}</span>
                      <div className="flex-1"><Bar value={Number(d.cnt)} max={Math.max(...kpi.daily_v2.map(x => Number(x.cnt)), 1)} color="bg-purple-500/70" /></div>
                      <span className="w-10 text-right font-mono">{d.cnt}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
