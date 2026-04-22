"use client";

import { useCallback, useMemo, useState } from "react";
import Map, { NavigationControl, FullscreenControl } from "react-map-gl/maplibre";
import { DeckGL } from "@deck.gl/react";
import { ColumnLayer, ScatterplotLayer, LineLayer } from "@deck.gl/layers";
import "maplibre-gl/dist/maplibre-gl.css";

import { webgl2Adapter } from "@luma.gl/webgl";

const DEVICE_PROPS = {
  adapters: [webgl2Adapter],
  type: "webgl" as const,
};

const LABEL_COLORS: Record<string, [number, number, number]> = {
  "vertical utility pole standing on the ground": [138, 112, 79],  // utility wood brown
  "telephone pole with wires attached":           [98, 84, 66],    // creosote dark wood
  "power distribution pole on the roadside":      [116, 126, 104], // oxidized steel/green-gray
  "tall concrete electric pole by the road":      [152, 156, 162], // concrete gray
  "wooden electricity pole with power lines":     [171, 132, 78],  // fresh timber amber
};

const LABEL_COLORS_HEX: Record<string, string> = {
  "vertical utility pole standing on the ground": "#8a704f",
  "telephone pole with wires attached":           "#625442",
  "power distribution pole on the roadside":      "#747e68",
  "tall concrete electric pole by the road":      "#989ca2",
  "wooden electricity pole with power lines":     "#ab844e",
};

const LABEL_SHORT: Record<string, string> = {
  "vertical utility pole standing on the ground": "Utility",
  "telephone pole with wires attached":           "Telephone",
  "power distribution pole on the roadside":      "Power Distribution",
  "tall concrete electric pole by the road":      "Concrete",
  "wooden electricity pole with power lines":     "Wooden",
};

function getColor(label: string): [number, number, number] {
  return LABEL_COLORS[label] || [140, 118, 86];
}

function hashHeight(poleId: string): number {
  let h = 0;
  for (let i = 0; i < poleId.length; i++) {
    h = ((h << 5) - h + poleId.charCodeAt(i)) | 0;
  }
  return 8 + (Math.abs(h) % 1000) / 1000 * 4; // 8-12m
}

const BASEMAPS = {
  map: "https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}",
  satellite: "https://mt1.google.com/vt/lyrs=s&x={x}&y={y}&z={z}",
  osm: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
};

function makeStyle(basemap: "map" | "satellite" | "osm") {
  return {
    version: 8 as const,
    sources: {
      basemap: {
        type: "raster" as const,
        tiles: [BASEMAPS[basemap]],
        tileSize: 256,
        maxzoom: 19,
      },
    },
    layers: [{
      id: "basemap",
      type: "raster" as const,
      source: "basemap",
      minzoom: 0,
      maxzoom: 24,
    }],
  };
}

export interface PoleFeature {
  type: "Feature";
  geometry: { type: "Point"; coordinates: [number, number] };
  properties: {
    pole_id: string;
    confidence: number;
    label: string;
    label_class: string;
    num_sightings: number;
    merged_count: number;
    distance_m: number;
  };
}

interface CrossArmData {
  from: [number, number, number];
  to: [number, number, number];
  color: [number, number, number, number];
  label: string;
}

interface Props {
  features: PoleFeature[];
  selectedPoleId: string | null;
  hiddenLabels: Set<string>;
  onSelectPole: (id: string | null) => void;
}

const INITIAL_VIEW = {
  longitude: 82.983,
  latitude: 25.314,
  zoom: 16,
  pitch: 55,
  bearing: -15,
  minZoom: 10,
  maxZoom: 22,
};

export default function PoleMap3D({ features, selectedPoleId, hiddenLabels, onSelectPole }: Props) {
  const [basemap, setBasemap] = useState<"map" | "satellite" | "osm">("map");
  const mapStyle = useMemo(() => makeStyle(basemap), [basemap]);

  const filtered = useMemo(
    () => features.filter((f) => !hiddenLabels.has(f.properties.label)),
    [features, hiddenLabels],
  );

  const crossArms = useMemo<CrossArmData[]>(() => {
    const arms: CrossArmData[] = [];
    const armOffset = 0.000015; // ~1.7m in degrees
    for (const f of filtered) {
      const [lon, lat] = f.geometry.coordinates;
      const h = hashHeight(f.properties.pole_id);
      const armH = h * 0.85;
      const color = getColor(f.properties.label);
      arms.push({
        from: [lon - armOffset, lat, armH],
        to: [lon + armOffset, lat, armH],
        color: [...color, 200] as [number, number, number, number],
        label: f.properties.label,
      });
      if (f.properties.label.includes("power") || f.properties.label.includes("telephone")) {
        const armH2 = h * 0.72;
        arms.push({
          from: [lon - armOffset * 0.8, lat, armH2],
          to: [lon + armOffset * 0.8, lat, armH2],
          color: [...color, 160] as [number, number, number, number],
          label: f.properties.label,
        });
      }
    }
    return arms;
  }, [filtered]);

  const onClick = useCallback(
    (info: { object?: PoleFeature }) => {
      onSelectPole(info.object ? info.object.properties.pole_id : null);
    },
    [onSelectPole],
  );

  const layers = [
    // Pole shaft
    new ColumnLayer<PoleFeature>({
      id: "pole-shaft",
      data: filtered,
      diskResolution: 6,
      radius: 0.12,
      extruded: true,
      pickable: true,
      elevationScale: 1,
      getPosition: (d) => d.geometry.coordinates as [number, number],
      getElevation: (d) => hashHeight(d.properties.pole_id),
      getFillColor: (d) => {
        if (d.properties.pole_id === selectedPoleId) return [255, 255, 255, 255];
        const c = getColor(d.properties.label);
        return [c[0] * 0.68, c[1] * 0.68, c[2] * 0.68, 245] as [number, number, number, number];
      },
      getLineColor: [0, 0, 0, 60],
      lineWidthMinPixels: 0,
      updateTriggers: { getFillColor: [selectedPoleId] },
    }),
    // Cross arms
    new LineLayer<CrossArmData>({
      id: "cross-arms",
      data: crossArms,
      getSourcePosition: (d) => d.from,
      getTargetPosition: (d) => d.to,
      getColor: (d) => d.color,
      getWidth: 3,
      widthMinPixels: 1,
      widthMaxPixels: 4,
    }),
    // Pole top cap -- colored beacon
    new ColumnLayer<PoleFeature>({
      id: "pole-cap",
      data: filtered,
      diskResolution: 8,
      radius: 0.25,
      extruded: true,
      elevationScale: 1,
      getPosition: (d) => d.geometry.coordinates as [number, number],
      getElevation: (d) => hashHeight(d.properties.pole_id) + 0.5,
      getFillColor: (d) => {
        if (d.properties.pole_id === selectedPoleId) return [255, 255, 255, 255];
        return [...getColor(d.properties.label), 255] as [number, number, number, number];
      },
      pickable: true,
      updateTriggers: { getFillColor: [selectedPoleId] },
    }),
    // Ground glow ring
    new ScatterplotLayer<PoleFeature>({
      id: "ground-glow",
      data: filtered,
      getPosition: (d) => d.geometry.coordinates as [number, number],
      getRadius: 2.5,
      radiusMinPixels: 2,
      radiusMaxPixels: 8,
      getFillColor: (d) => {
        if (d.properties.pole_id === selectedPoleId) return [255, 255, 255, 140];
        return [...getColor(d.properties.label), 60] as [number, number, number, number];
      },
      getLineColor: (d) => {
        if (d.properties.pole_id === selectedPoleId) return [255, 255, 255, 220];
        return [...getColor(d.properties.label), 100] as [number, number, number, number];
      },
      lineWidthMinPixels: 1,
      stroked: true,
      pickable: true,
      updateTriggers: { getFillColor: [selectedPoleId], getLineColor: [selectedPoleId] },
    }),
    selectedPoleId
      ? new ScatterplotLayer<PoleFeature>({
          id: "selected-pulse",
          data: features.filter((f) => f.properties.pole_id === selectedPoleId),
          getPosition: (d) => d.geometry.coordinates as [number, number],
          getRadius: 12,
          getFillColor: [255, 255, 255, 25],
          getLineColor: [255, 255, 255, 180],
          lineWidthMinPixels: 2,
          stroked: true,
          filled: true,
        })
      : null,
  ].filter(Boolean);

  return (
    <div className="w-full h-full relative" onContextMenu={(e) => e.preventDefault()}>
      <DeckGL
        initialViewState={INITIAL_VIEW}
        deviceProps={DEVICE_PROPS}
        controller={{
          dragPan: true,
          dragRotate: true,
          scrollZoom: true,
          touchZoom: true,
          touchRotate: true,
          keyboard: true,
          doubleClickZoom: true,
        }}
        layers={layers}
        onClick={onClick}
        getTooltip={({ object }: { object?: PoleFeature }) => {
          if (!object) return null;
          const p = object.properties;
          const c = LABEL_COLORS_HEX[p.label] || "#00d28c";
          const short = LABEL_SHORT[p.label] || p.label;
          return {
            html: `<div style="padding:8px 14px;font-size:12px;line-height:1.6;min-width:180px">
              <div style="color:${c};font-weight:700;font-size:13px;letter-spacing:0.5px;margin-bottom:2px">${short}</div>
              <div style="color:#777;font-size:10px;margin-bottom:6px">${p.pole_id.slice(0, 8)}</div>
              <div style="display:grid;grid-template-columns:auto 1fr;gap:2px 12px">
                <span style="color:#666">Confidence</span><span style="color:#eee;text-align:right">${(p.confidence * 100).toFixed(0)}%</span>
                <span style="color:#666">Sightings</span><span style="color:#eee;text-align:right">${p.num_sightings}</span>
                <span style="color:#666">Merged</span><span style="color:#eee;text-align:right">${p.merged_count}</span>
                <span style="color:#666">Distance</span><span style="color:#eee;text-align:right">${p.distance_m?.toFixed(1) ?? "—"}m</span>
              </div>
            </div>`,
            style: {
              backgroundColor: "rgba(8,8,16,0.95)",
              color: "#e4e4ef",
              border: `1px solid ${c}33`,
              borderRadius: "12px",
              boxShadow: `0 8px 32px rgba(0,0,0,0.5), inset 0 1px 0 rgba(255,255,255,0.05)`,
              backdropFilter: "blur(12px)",
            },
          };
        }}
      >
        <Map reuseMaps mapStyle={mapStyle} attributionControl={true}>
          <NavigationControl position="bottom-right" showCompass visualizePitch />
          <FullscreenControl position="bottom-right" />
        </Map>
      </DeckGL>

      <div className="absolute bottom-24 left-3 flex flex-col gap-1.5 z-10 premium-map-controls">
        {(["map", "satellite", "osm"] as const).map((key) => (
          <button
            key={key}
            onClick={() => setBasemap(key)}
            className={`px-3.5 py-2 rounded-xl text-xs font-semibold tracking-wide transition-all premium-map-btn ${
              basemap === key
                ? "bg-white/95 text-black shadow-xl"
                : "bg-black/60 text-zinc-300 hover:bg-black/80 border border-white/10 backdrop-blur-sm"
            }`}
          >
            {key === "satellite" ? "SAT" : key === "osm" ? "OSM" : "MAP"}
          </button>
        ))}
      </div>
      <div className="absolute bottom-6 left-3 z-10 pointer-events-none">
        <div className="glass-panel rounded-xl px-3 py-2 text-[10px] text-zinc-400 tracking-wide">
          <span className="text-zinc-300">Rotate:</span> Right-click + drag
        </div>
      </div>
    </div>
  );
}

export { LABEL_COLORS_HEX, LABEL_SHORT };
