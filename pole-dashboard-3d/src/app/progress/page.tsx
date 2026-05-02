"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";

interface AnalyticsResponse {
  generated_at: string;
  overview: {
    scope_total: number;
    finalized_poles: number;
    remaining_poles: number;
    accepted_rows: number;
    rejected_rows: number;
    finalized_last_24h: number;
    poles_per_hour_last_24h: number;
    avg_minutes_per_pole: number;
    eta_man_hours: number | null;
    eta_clock_hours_at_current_rate: number | null;
  };
  by_labeller: Array<{
    labeller_id: string;
    total: number;
    accepted: number;
    rejected: number;
    avg_minutes_per_pole: number | null;
  }>;
  by_pole_type: Array<{ pole_type: string; total: number }>;
  by_transformer_bucket: Array<{ bucket: string; total: number }>;
  recent_poles: Array<{
    pole_id: string;
    labeller_id: string;
    status: string;
    pole_type: string | null;
    pole_material: string | null;
    crossarm_present: boolean | null;
    transformer_present: boolean | null;
    assigned_at: string | null;
    updated_at: string;
    minutes_spent: number | null;
  }>;
}

function fmt(n: number | null | undefined, digits = 1): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "-";
  return n.toFixed(digits);
}

function fmtInt(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "-";
  return Math.round(n).toLocaleString();
}

function pct(part: number, total: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.max(0, Math.min(100, (part / total) * 100));
}

function statusPill(status: string): string {
  if (status === "accepted") {
    return "bg-emerald-500/15 text-emerald-300 border-emerald-500/40";
  }
  if (status === "rejected") {
    return "bg-rose-500/15 text-rose-300 border-rose-500/40";
  }
  return "bg-zinc-500/15 text-zinc-300 border-zinc-500/40";
}

interface AccuracyResponse {
  pool: { total: number; reviewed: number; remaining: number; expert_accepted: number; expert_rejected: number };
  accuracy: {
    compared: number;
    pole_type: { match: number; mismatch: number; pct: number | null };
    material: { match: number; mismatch: number; pct: number | null };
    transformer: { match: number; mismatch: number; pct: number | null };
  };
  type_confusion: Array<{ from_to: string; count: number }>;
  by_labeller: Array<{ labeller_id: string; compared: number; type_accuracy_pct: number | null; material_accuracy_pct: number | null; tx_accuracy_pct: number | null }>;
}

export default function ProgressPage() {
  const [user, setUser] = useState<{ id: string; role: string } | null>(null);
  const [loginUser, setLoginUser] = useState("");
  const [loginPass, setLoginPass] = useState("");
  const [loginError, setLoginError] = useState<string | null>(null);

  const [data, setData] = useState<AnalyticsResponse | null>(null);
  const [accuracy, setAccuracy] = useState<AccuracyResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch("/api/auth/me").then(r => r.json()).then(d => setUser(d.user || null)).catch(() => setUser(null));
  }, []);

  const loginFn = async () => {
    setLoginError(null);
    const res = await fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: loginUser, password: loginPass }) });
    const data = await res.json();
    if (!res.ok) return setLoginError(data.error || "Login failed");
    setUser(data);
  };

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "auto";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  const load = async () => {
    setError(null);
    try {
      const [res, accRes] = await Promise.all([
        fetch("/api/annotations/analytics", { cache: "no-store" }),
        fetch("/api/expert/accuracy", { cache: "no-store" }),
      ]);
      if (res.status === 401) {
        setError("Not signed in. Open /label and login first.");
        setLoading(false);
        return;
      }
      const json = await res.json();
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
      setData(json);
      if (accRes.ok) {
        const accJson = await accRes.json();
        setAccuracy(accJson);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load analytics");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!user) return;
    load();
    const t = window.setInterval(load, 30000);
    return () => window.clearInterval(t);
  }, [user]);

  const txSplit = useMemo(() => {
    const map = new Map(data?.by_transformer_bucket?.map((x) => [x.bucket, x.total]) || []);
    return {
      withTx: map.get("with_transformer") || 0,
      withoutTx: map.get("without_transformer") || 0,
    };
  }, [data]);

  const completionPct = useMemo(() => {
    if (!data) return 0;
    return pct(data.overview.finalized_poles, data.overview.scope_total);
  }, [data]);

  const acceptancePct = useMemo(() => {
    if (!data) return 0;
    return pct(data.overview.accepted_rows, data.overview.accepted_rows + data.overview.rejected_rows);
  }, [data]);

  const sortedLabellers = useMemo(() => {
    if (!data) return [];
    return [...data.by_labeller].sort((a, b) => b.total - a.total);
  }, [data]);

  const topLabellers = sortedLabellers;
  const maxLabellerCount = topLabellers.length > 0 ? topLabellers[0].total : 0;
  const typeTotal = (data?.by_pole_type || []).reduce((acc, r) => acc + r.total, 0);
  const txTotal = txSplit.withTx + txSplit.withoutTx;
  const labellerTimeData = useMemo(() => {
    return sortedLabellers
      .filter((r) => r.avg_minutes_per_pole !== null)
      .map((r) => ({
        label: r.labeller_id,
        value: Number(r.avg_minutes_per_pole || 0),
      }));
  }, [sortedLabellers]);
  const maxLabellerTime = labellerTimeData.length > 0 ? Math.max(...labellerTimeData.map((x) => x.value), 1) : 1;
  const recentMinutesSeries = useMemo(() => {
    if (!data) return [];
    return data.recent_poles
      .slice(0, 80)
      .reverse()
      .map((r) => r.minutes_spent)
      .filter((m): m is number => typeof m === "number" && Number.isFinite(m))
      .slice(-40);
  }, [data]);
  const etaTeam30ClockHours = data?.overview.eta_man_hours ? data.overview.eta_man_hours / 30 : null;
  const etaTeam30Days = etaTeam30ClockHours ? etaTeam30ClockHours / 24 : null;
  const etaTeam30Shifts = etaTeam30ClockHours ? etaTeam30ClockHours / 8 : null;

  if (!user) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-[#08080f]">
        <div className="glass-panel rounded-2xl p-6 w-[380px]" style={{ background: "rgba(15,15,25,0.85)", border: "1px solid rgba(255,255,255,0.1)" }}>
          <h1 className="text-xl font-bold mb-1 text-cyan-300">Labelling Ops Dashboard</h1>
          <p className="text-xs text-zinc-500 mb-4">Sign in to view progress.</p>
          <input className="w-full mb-2 rounded-lg bg-black/30 border border-white/10 p-2 text-sm text-white" placeholder="Username" value={loginUser} onChange={(e) => setLoginUser(e.target.value)} onKeyDown={(e) => e.key === "Enter" && loginFn()} />
          <input className="w-full mb-3 rounded-lg bg-black/30 border border-white/10 p-2 text-sm text-white" type="password" placeholder="Password" value={loginPass} onChange={(e) => setLoginPass(e.target.value)} onKeyDown={(e) => e.key === "Enter" && loginFn()} />
          <button className="w-full rounded-lg bg-cyan-600 hover:bg-cyan-500 py-2 text-sm font-semibold text-white" onClick={loginFn}>Sign In</button>
          {loginError && <p className="text-red-400 text-xs mt-2">{loginError}</p>}
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen w-screen bg-[#06070d] text-zinc-100">
      <div className="mx-auto max-w-[1500px] px-4 py-4 md:px-6 md:py-6">
        <div className="mb-4 rounded-2xl border border-cyan-500/20 bg-gradient-to-r from-cyan-950/40 via-zinc-900 to-emerald-950/30 p-4 md:p-5">
          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div>
              <h1 className="text-xl font-semibold tracking-wide md:text-2xl">Labelling Ops Dashboard</h1>
              <p className="mt-1 text-xs text-zinc-400 md:text-sm">
                Real-time progress, workforce performance, quality split, and completion ETA.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-md border border-white/15 bg-black/20 px-2 py-1 text-[11px] text-zinc-300">
                Auto refresh: 30s
              </span>
              <Link href="/" className="rounded-md border border-white/15 bg-white/5 px-3 py-1.5 text-xs hover:bg-white/10">
                Main Map
              </Link>
              <Link href="/label" className="rounded-md border border-cyan-500/30 bg-cyan-500/15 px-3 py-1.5 text-xs text-cyan-200 hover:bg-cyan-500/25">
                Open Labeller
              </Link>
              <Link href="/expert" className="rounded-md border border-amber-500/30 bg-amber-500/15 px-3 py-1.5 text-xs text-amber-200 hover:bg-amber-500/25">
                Expert QC
              </Link>
              <Link href="/expert-v2" className="rounded-md border border-purple-500/30 bg-purple-500/15 px-3 py-1.5 text-xs text-purple-200 hover:bg-purple-500/25">
                QC Testing
              </Link>
              <Link href="/admin/expert-kpi" className="rounded-md border border-rose-500/30 bg-rose-500/15 px-3 py-1.5 text-xs text-rose-200 hover:bg-rose-500/25">
                Expert KPI
              </Link>
              <button onClick={load} className="rounded-md border border-emerald-500/30 bg-emerald-500/15 px-3 py-1.5 text-xs text-emerald-200 hover:bg-emerald-500/25">
                Refresh
              </button>
            </div>
          </div>
        </div>

        {loading && <div className="mb-3 text-sm text-zinc-400">Loading analytics...</div>}
        {error && <div className="mb-3 rounded-lg border border-rose-500/30 bg-rose-950/20 px-3 py-2 text-sm text-rose-300">{error}</div>}

        {data && (
          <>
            <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-8">
              <Stat label="Scope Poles" value={String(data.overview.scope_total)} tone="neutral" />
              <Stat label="Finalized" value={String(data.overview.finalized_poles)} tone="cyan" />
              <Stat label="Remaining" value={String(data.overview.remaining_poles)} tone="neutral" />
              <Stat label="Accepted" value={String(data.overview.accepted_rows)} tone="green" />
              <Stat label="Rejected" value={String(data.overview.rejected_rows)} tone="red" />
              <Stat label="Poles/hr (24h)" value={fmt(data.overview.poles_per_hour_last_24h, 2)} tone="cyan" />
              <Stat label="ETA Man-hours" value={fmt(data.overview.eta_man_hours, 1)} tone="amber" />
              <Stat label="ETA Clock-hours" value={fmt(data.overview.eta_clock_hours_at_current_rate, 1)} tone="amber" />
            </div>

            <div className="mb-4 grid grid-cols-1 gap-4 xl:grid-cols-3">
              <Panel title="Overall Completion">
                <div className="space-y-3">
                  <div className="flex items-baseline justify-between">
                    <span className="text-sm text-zinc-300">Finalization Progress</span>
                    <span className="text-lg font-semibold text-cyan-300">{fmt(completionPct, 1)}%</span>
                  </div>
                  <div className="h-2 rounded-full bg-white/10">
                    <div
                      className="h-2 rounded-full bg-gradient-to-r from-cyan-400 to-emerald-400"
                      style={{ width: `${completionPct}%` }}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <Metric label="Finalized (24h)" value={String(data.overview.finalized_last_24h)} />
                    <Metric label="Avg min/pole" value={fmt(data.overview.avg_minutes_per_pole, 2)} />
                  </div>
                </div>
              </Panel>

              <Panel title="Quality Split (Accepted vs Rejected)">
                <div className="space-y-3">
                  <div className="flex items-baseline justify-between">
                    <span className="text-sm text-zinc-300">Acceptance Rate</span>
                    <span className="text-lg font-semibold text-emerald-300">{fmt(acceptancePct, 1)}%</span>
                  </div>
                  <div className="h-2 rounded-full bg-white/10 overflow-hidden">
                    <div className="h-2 bg-emerald-400" style={{ width: `${acceptancePct}%` }} />
                  </div>
                  <div className="h-2 rounded-full bg-white/10 overflow-hidden">
                    <div className="h-2 bg-rose-400" style={{ width: `${100 - acceptancePct}%` }} />
                  </div>
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <Metric label="Accepted" value={String(data.overview.accepted_rows)} />
                    <Metric label="Rejected" value={String(data.overview.rejected_rows)} />
                  </div>
                </div>
              </Panel>

              <Panel title="Transformer Split (Accepted)">
                <div className="space-y-3 text-xs">
                  <BarRow
                    label="With Transformer"
                    value={txSplit.withTx}
                    percent={pct(txSplit.withTx, txTotal)}
                    barClass="bg-fuchsia-400"
                  />
                  <BarRow
                    label="Without Transformer"
                    value={txSplit.withoutTx}
                    percent={pct(txSplit.withoutTx, txTotal)}
                    barClass="bg-indigo-400"
                  />
                </div>
              </Panel>
            </div>

            <div className="mb-4 grid grid-cols-1 gap-4 xl:grid-cols-4">
              <Panel title="Top Labellers">
                <div className="space-y-2">
                  {topLabellers.map((r, i) => (
                    <div key={r.labeller_id} className="rounded-lg border border-white/10 bg-black/20 p-2">
                      <div className="mb-1 flex items-center justify-between text-xs">
                        <span className="font-medium text-zinc-200">
                          #{i + 1} {r.labeller_id}
                        </span>
                        <span className="text-zinc-400">{r.total} poles</span>
                      </div>
                      <div className="mb-1 h-1.5 rounded-full bg-white/10">
                        <div
                          className="h-1.5 rounded-full bg-cyan-400"
                          style={{ width: `${pct(r.total, maxLabellerCount)}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-zinc-400">
                        <span>Acc {r.accepted} / Rej {r.rejected}</span>
                        <span>{fmt(r.avg_minutes_per_pole, 1)} min</span>
                      </div>
                    </div>
                  ))}
                  {topLabellers.length === 0 && <div className="text-xs text-zinc-500">No labeller activity yet.</div>}
                </div>
              </Panel>

              <Panel title="Time per Labeller (avg min/pole)">
                <div className="space-y-2">
                  {labellerTimeData.map((r) => (
                    <div key={r.label}>
                      <div className="mb-1 flex justify-between text-xs">
                        <span className="truncate pr-2 text-zinc-300">{r.label}</span>
                        <span className="text-zinc-400">{fmt(r.value, 2)} min</span>
                      </div>
                      <div className="h-2 rounded-full bg-white/10">
                        <div
                          className="h-2 rounded-full bg-gradient-to-r from-violet-400 to-cyan-400"
                          style={{ width: `${pct(r.value, maxLabellerTime)}%` }}
                        />
                      </div>
                    </div>
                  ))}
                  {labellerTimeData.length === 0 && <div className="text-xs text-zinc-500">No timing data available yet.</div>}
                </div>
              </Panel>

              <Panel title="Pole Type Distribution (Accepted)">
                <div className="space-y-2 text-xs">
                  {data.by_pole_type.map((r) => (
                    <BarRow
                      key={r.pole_type}
                      label={r.pole_type}
                      value={r.total}
                      percent={pct(r.total, typeTotal)}
                      barClass="bg-emerald-400"
                    />
                  ))}
                </div>
              </Panel>

              <Panel title="ETA Forecast">
                <div className="space-y-2 text-xs">
                  <Metric label="Poles/hour (24h)" value={fmt(data.overview.poles_per_hour_last_24h, 2)} />
                  <Metric label="ETA (man-hours)" value={fmt(data.overview.eta_man_hours, 1)} />
                  <Metric label="ETA (clock-hours)" value={fmt(data.overview.eta_clock_hours_at_current_rate, 1)} />
                  <Metric label="ETA @ 30 labellers (clock-hours)" value={fmt(etaTeam30ClockHours, 1)} />
                  <Metric label="ETA @ 30 labellers (days)" value={fmt(etaTeam30Days, 2)} />
                  <Metric label="ETA @ 30 labellers (8h shifts)" value={fmt(etaTeam30Shifts, 1)} />
                  <Metric label="Generated At" value={new Date(data.generated_at).toLocaleString()} />
                </div>
              </Panel>
            </div>

            <div className="mb-4 grid grid-cols-1 gap-4 xl:grid-cols-2">
              <Panel title="Recent Handling Time Trend">
                <div className="space-y-3">
                  <Sparkline values={recentMinutesSeries} />
                  <div className="grid grid-cols-3 gap-2 text-xs">
                    <Metric label="Samples" value={fmtInt(recentMinutesSeries.length)} />
                    <Metric label="Min" value={recentMinutesSeries.length ? fmt(Math.min(...recentMinutesSeries), 2) : "-"} />
                    <Metric label="Max" value={recentMinutesSeries.length ? fmt(Math.max(...recentMinutesSeries), 2) : "-"} />
                  </div>
                </div>
              </Panel>

              <Panel title="ETA Intuition">
                <div className="grid grid-cols-1 gap-2 text-xs md:grid-cols-2">
                  <Metric label="Work remaining (man-hours)" value={fmt(data.overview.eta_man_hours, 1)} />
                  <Metric label="Current rate clock-hours" value={fmt(data.overview.eta_clock_hours_at_current_rate, 1)} />
                  <Metric label="30-labeller completion days" value={fmt(etaTeam30Days, 2)} />
                  <Metric label="30-labeller 8h shifts" value={fmt(etaTeam30Shifts, 1)} />
                </div>
                <div className="mt-3 text-[11px] text-zinc-400">
                  Rule of thumb: <span className="text-zinc-200">ETA man-hours / active labellers</span> gives approximate clock-hours.
                </div>
              </Panel>
            </div>

            {accuracy && accuracy.pool.total > 0 && (
              <div className="mb-4 rounded-xl border border-amber-500/20 bg-amber-950/10 p-4">
                <div className="mb-3 text-sm font-semibold text-amber-300">Expert QC Accuracy</div>
                <div className="mb-3 grid grid-cols-2 gap-2 md:grid-cols-4">
                  <Stat label="Pool" value={String(accuracy.pool.total)} tone="amber" />
                  <Stat label="Reviewed" value={String(accuracy.pool.reviewed)} tone="amber" />
                  <Stat label="Remaining" value={String(accuracy.pool.remaining)} tone="neutral" />
                  <Stat label="Compared" value={String(accuracy.accuracy.compared)} tone="neutral" />
                </div>
                {accuracy.accuracy.compared > 0 && (
                  <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
                    <Panel title="Overall Accuracy">
                      <div className="space-y-2 text-xs">
                        <BarRow label="Pole Type" value={accuracy.accuracy.pole_type.match} percent={accuracy.accuracy.pole_type.pct ?? 0} barClass="bg-amber-400" />
                        <BarRow label="Material" value={accuracy.accuracy.material.match} percent={accuracy.accuracy.material.pct ?? 0} barClass="bg-amber-400" />
                        <BarRow label="Transformer" value={accuracy.accuracy.transformer.match} percent={accuracy.accuracy.transformer.pct ?? 0} barClass="bg-amber-400" />
                      </div>
                    </Panel>
                    <Panel title="Per-Labeller Accuracy">
                      <div className="overflow-auto max-h-48">
                        <table className="w-full text-xs">
                          <thead className="text-zinc-400"><tr><th className="text-left py-1">Labeller</th><th className="text-center">N</th><th className="text-center">Type %</th><th className="text-center">Mat %</th></tr></thead>
                          <tbody>{accuracy.by_labeller.map((r) => (<tr key={r.labeller_id} className="border-t border-white/5"><td className="py-1">{r.labeller_id}</td><td className="text-center">{r.compared}</td><td className="text-center">{r.type_accuracy_pct ?? "-"}</td><td className="text-center">{r.material_accuracy_pct ?? "-"}</td></tr>))}</tbody>
                        </table>
                      </div>
                    </Panel>
                    <Panel title="Type Mismatches (Labeller->Expert)">
                      <div className="space-y-1 text-xs">{accuracy.type_confusion.length === 0 && <div className="text-zinc-500">None yet.</div>}{accuracy.type_confusion.map((c) => (<div key={c.from_to} className="flex justify-between border-b border-white/5 pb-1"><span className="text-zinc-300">{c.from_to.replace("->", " \u2192 ")}</span><span className="text-rose-300 font-semibold">{c.count}</span></div>))}</div>
                    </Panel>
                  </div>
                )}
              </div>
            )}

            <Panel title="Recent Pole Timing (last 200)">
              <div className="overflow-auto">
                <table className="w-full min-w-[980px] text-xs">
                  <thead className="text-zinc-400">
                    <tr>
                      <th className="px-2 py-2 text-left">Pole</th>
                      <th className="px-2 py-2 text-left">Labeller</th>
                      <th className="px-2 py-2 text-center">Status</th>
                      <th className="px-2 py-2 text-center">Type</th>
                      <th className="px-2 py-2 text-center">Material</th>
                      <th className="px-2 py-2 text-center">Tx</th>
                      <th className="px-2 py-2 text-center">Crossarm</th>
                      <th className="px-2 py-2 text-center">Minutes</th>
                      <th className="px-2 py-2 text-left">Updated</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.recent_poles.map((r) => (
                      <tr key={`${r.pole_id}-${r.labeller_id}-${r.updated_at}`} className="border-t border-white/5 hover:bg-white/[0.03]">
                        <td className="px-2 py-2 font-mono text-[11px]">{r.pole_id.slice(0, 8)}...</td>
                        <td className="px-2 py-2">{r.labeller_id}</td>
                        <td className="px-2 py-2 text-center">
                          <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] uppercase ${statusPill(r.status)}`}>
                            {r.status}
                          </span>
                        </td>
                        <td className="px-2 py-2 text-center">{r.pole_type || "-"}</td>
                        <td className="px-2 py-2 text-center">{r.pole_material || "-"}</td>
                        <td className="px-2 py-2 text-center">{r.transformer_present === null ? "-" : r.transformer_present ? "Y" : "N"}</td>
                        <td className="px-2 py-2 text-center">{r.crossarm_present === null ? "-" : r.crossarm_present ? "Y" : "N"}</td>
                        <td className="px-2 py-2 text-center">{fmt(r.minutes_spent, 1)}</td>
                        <td className="px-2 py-2">{new Date(r.updated_at).toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
          </>
        )}
      </div>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone: "neutral" | "cyan" | "green" | "red" | "amber" }) {
  const tones = {
    neutral: "border-white/10 bg-black/30",
    cyan: "border-cyan-500/25 bg-cyan-500/10",
    green: "border-emerald-500/25 bg-emerald-500/10",
    red: "border-rose-500/25 bg-rose-500/10",
    amber: "border-amber-500/25 bg-amber-500/10",
  } as const;

  return (
    <div className={`rounded-xl border px-3 py-2 ${tones[tone]}`}>
      <div className="text-[10px] text-zinc-500 uppercase tracking-wide">{label}</div>
      <div className="text-lg font-bold">{value}</div>
    </div>
  );
}

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-white/10 bg-black/30 p-3 md:p-4">
      <div className="text-sm font-semibold mb-2">{title}</div>
      {children}
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between rounded-md border border-white/10 bg-black/20 px-2.5 py-2">
      <span className="text-zinc-400">{label}</span>
      <span className="font-medium text-zinc-100">{value}</span>
    </div>
  );
}

function BarRow({
  label,
  value,
  percent,
  barClass,
}: {
  label: string;
  value: number;
  percent: number;
  barClass: string;
}) {
  return (
    <div>
      <div className="mb-1 flex justify-between">
        <span>{label}</span>
        <span className="text-zinc-300">{value} ({fmt(percent, 1)}%)</span>
      </div>
      <div className="h-2 rounded-full bg-white/10">
        <div className={`h-2 rounded-full ${barClass}`} style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

function Sparkline({ values }: { values: number[] }) {
  if (values.length < 2) {
    return (
      <div className="flex h-24 items-center justify-center rounded-lg border border-white/10 bg-black/20 text-xs text-zinc-500">
        Not enough timing points yet.
      </div>
    );
  }

  const width = 560;
  const height = 96;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = Math.max(max - min, 0.0001);
  const points = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * width;
      const y = height - ((v - min) / range) * height;
      return `${x},${y}`;
    })
    .join(" ");

  return (
    <div className="rounded-lg border border-white/10 bg-black/20 p-2">
      <svg viewBox={`0 0 ${width} ${height}`} className="h-24 w-full">
        <polyline points={points} fill="none" stroke="rgb(34 211 238)" strokeWidth="2.2" />
      </svg>
      <div className="mt-1 flex justify-between text-[10px] text-zinc-500">
        <span>Oldest</span>
        <span>Newest</span>
      </div>
    </div>
  );
}
