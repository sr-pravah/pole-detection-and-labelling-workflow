"use client";

import { useEffect, useMemo, useState } from "react";

interface Artifact {
  artifact_id: string;
  type: string;
  key: string;
  url: string;
}

interface Props {
  artifacts: Artifact[];
  title: string;
  filterType: string | string[];
}

export default function ImageGallery({ artifacts, title, filterType }: Props) {
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const types = Array.isArray(filterType) ? filterType : [filterType];
  const items = useMemo(() => artifacts.filter((a) => types.includes(a.type)), [artifacts, types]);
  const isPano = types.some((t) => t.includes("pano"));
  const isClip = types.includes("clip");
  const tileAspect = isPano ? "aspect-[16/7]" : isClip ? "aspect-video" : "aspect-[4/3]";
  const gridCols = isPano ? "grid-cols-1" : "grid-cols-2";

  useEffect(() => {
    if (lightboxIdx === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setLightboxIdx(null);
      if (event.key === "ArrowRight") setLightboxIdx((prev) => (prev === null ? prev : Math.min(prev + 1, items.length - 1)));
      if (event.key === "ArrowLeft") setLightboxIdx((prev) => (prev === null ? prev : Math.max(prev - 1, 0)));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [items.length, lightboxIdx]);

  if (items.length === 0) return null;

  return (
    <div className="rounded-xl border border-white/6 bg-white/[0.02] p-2.5">
      <div className="flex items-center justify-between mb-2">
        <h4 className="text-[10px] font-semibold text-zinc-400 uppercase tracking-[0.14em]">
          {title}
        </h4>
        <span className="text-[10px] text-zinc-600 tabular-nums">{items.length}</span>
      </div>

      {lightboxIdx !== null && (
        <div className={`relative ${tileAspect} rounded-xl overflow-hidden border border-white/12 bg-black/40 mb-2.5`}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={items[lightboxIdx].url}
            alt={items[lightboxIdx].type}
            className="w-full h-full object-contain bg-gradient-to-b from-black/30 to-black/70"
          />
          <div className="absolute top-2 left-2 flex items-center gap-1.5">
            <span className="text-[10px] uppercase tracking-[0.12em] px-2 py-1 rounded-md bg-black/55 border border-white/15 text-zinc-200">
              Preview
            </span>
            <span className="text-[10px] px-2 py-1 rounded-md bg-black/55 border border-white/15 text-zinc-300 tabular-nums">
              {lightboxIdx + 1}/{items.length}
            </span>
          </div>
          <div className="absolute top-2 right-2 flex items-center gap-1.5">
            {lightboxIdx > 0 && (
              <button
                className="h-7 w-7 rounded-md border border-white/15 bg-black/55 text-zinc-200 hover:bg-white/10"
                onClick={() => setLightboxIdx(lightboxIdx - 1)}
                aria-label="Previous image"
              >
                &#8249;
              </button>
            )}
            {lightboxIdx < items.length - 1 && (
              <button
                className="h-7 w-7 rounded-md border border-white/15 bg-black/55 text-zinc-200 hover:bg-white/10"
                onClick={() => setLightboxIdx(lightboxIdx + 1)}
                aria-label="Next image"
              >
                &#8250;
              </button>
            )}
            <button
              className="h-7 w-7 rounded-md border border-white/15 bg-black/55 text-zinc-200 hover:bg-white/10"
              onClick={() => setLightboxIdx(null)}
              aria-label="Close preview"
            >
              &times;
            </button>
          </div>
          <div className="absolute bottom-2 left-2 right-2 text-[10px] text-zinc-200 bg-black/45 border border-white/10 rounded-md px-2 py-1 truncate">
            {items[lightboxIdx].type.replace(/_/g, " ")}
          </div>
        </div>
      )}

      <div className={`grid ${gridCols} gap-2`}>
        {items.map((a, i) => (
          <button
            key={a.artifact_id}
            onClick={() => setLightboxIdx(i)}
            className={`${tileAspect} media-tile group cursor-pointer ${lightboxIdx === i ? "ring-1 ring-white/35" : ""}`}
            title={`${title} ${i + 1}`}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={a.url}
              alt={a.type}
              className="w-full h-full object-cover media-tile-img"
              loading="lazy"
            />
            <div className="media-tile-overlay">
              <span>{i + 1}</span>
              <span>{a.type.replace(/_/g, " ")}</span>
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}
