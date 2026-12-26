import { useEffect, useRef, useState } from "react";

import * as echarts from "echarts/core";
import { BarChart, LineChart } from "echarts/charts";
import {
  DataZoomInsideComponent,
  DataZoomSliderComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import type { EChartsOption } from "echarts";

import type { Cobertura, DispOut, Outage, PuntoAgg, PuntoRaw, Stats } from "./api";
import { api, calcularStats, fmtDur } from "./api";
import { Ayuda } from "./Ayuda";
import { ComparadorPing } from "./ComparadorPing";
import { BSECS, coloresGrafica, hacerRejilla, pares } from "./GraficaLatencia";

echarts.use([
  BarChart,
  LineChart,
  GridComponent,
  LegendComponent,
  TooltipComponent,
  DataZoomInsideComponent,
  DataZoomSliderComponent,
  CanvasRenderer,
]);

const ALTO = 300;

function hexAlpha(hex: string, a: number): string {
  const h = hex.replace("#", "");
  const f = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const n = parseInt(f, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}
const MAX_SEL = 4;
const SIN_GRUPO = "__sin_grupo__";

const RANGOS = [
  { label: "10m", h: 1 / 6, res: "raw" },
  { label: "30m", h: 0.5, res: "raw" },
  { label: "1h", h: 1, res: "raw" },
  { label: "3h", h: 3, res: "1m" },
  { label: "6h", h: 6, res: "1m" },
];

type FilaComparacion = {
  id: string;
  nombre: string;
  host: string;
  color: string;
  stats: Stats;
  cov: Cobertura | null;
  grupo: string | null;
  muestras: number;
  caidas: number;
};

const pct = (v: number | null | undefined, dec = 1) => (v == null ? "—" : `${v.toFixed(dec)}%`);
const ms = (v: number | null | undefined) => (v == null ? "—" : `${v.toFixed(1)} ms`);

type MetricaTabla = {
  id: string;
  label: string;
  desc: string;
  valor: (f: FilaComparacion) => number | null;
  texto: (f: FilaComparacion) => string;
  mejor: "min" | "max";
  alerta?: (v: number | null) => boolean;
};

const METRICAS_LATENCIA: MetricaTabla[] = [
  { id: "media", label: "Media", desc: "Latencia promedio de los pings con respuesta en el rango. Sensible a picos puntuales.", valor: (f) => f.stats.media, texto: (f) => ms(f.stats.media), mejor: "min" },
  { id: "mediana", label: "Mediana", desc: "Ping mediano del rango: la mitad de las lecturas van por debajo. Menos sensible a picos que la media.", valor: (f) => f.stats.mediana, texto: (f) => ms(f.stats.mediana), mejor: "min" },
  { id: "min", label: "Mínima", desc: "Latencia del ping más rápido del rango: el piso del enlace.", valor: (f) => f.stats.min, texto: (f) => ms(f.stats.min), mejor: "min" },
  { id: "max", label: "Máxima", desc: "Latencia del ping más lento registrado en el rango, picos incluidos.", valor: (f) => f.stats.max, texto: (f) => ms(f.stats.max), mejor: "min" },
  { id: "jitter", label: "Jitter (σ)", desc: "Desviación estándar de la latencia: cuánto varía el ping entre lecturas. Jitter bajo = enlace estable.", valor: (f) => f.stats.jitter, texto: (f) => ms(f.stats.jitter), mejor: "min" },
  { id: "perdida_pct", label: "Pérdida", desc: "Pings sin respuesta en el rango seleccionado, incluyendo el tiempo que el dispositivo estuvo caído.", valor: (f) => f.stats.perdida_pct, texto: (f) => pct(f.stats.perdida_pct), mejor: "min", alerta: (v) => v != null && v > 0 },
  { id: "down_pct", label: "Caído", desc: "% del rango seleccionado en el que el dispositivo estuvo sin conexión (outages).", valor: (f) => f.stats.down_pct, texto: (f) => pct(f.stats.down_pct), mejor: "min", alerta: (v) => v != null && v > 0 },
];

const METRICAS_VIGILANCIA: MetricaTabla[] = [
  { id: "vigilado_s", label: "Vigilado", desc: "Tiempo entre la primera y la última muestra del dispositivo en el rango. Si es menor que el rango, el monitoreo empezó tarde o se detuvo.", valor: (f) => f.cov?.vigilado_s ?? null, texto: (f) => (f.cov ? fmtDur(f.cov.vigilado_s) : "—"), mejor: "max" },
  { id: "cobertura_pct", label: "Cobertura", desc: "% del período con muestras almacenadas. Menos de 100 % significa huecos: el sondeo estuvo parado o sin registro.", valor: (f) => f.cov?.cobertura_pct ?? null, texto: (f) => pct(f.cov?.cobertura_pct), mejor: "max" },
  { id: "disponibilidad_pct", label: "Disponibilidad", desc: "% de pings contestados durante el período vigilado.", valor: (f) => f.cov?.disponibilidad_pct ?? null, texto: (f) => pct(f.cov?.disponibilidad_pct, 2), mejor: "max" },
  { id: "pings_ok", label: "Pings ok", desc: "Pings con respuesta sobre pings enviados en el período vigilado.", valor: (f) => (f.cov && f.cov.pings > 0 ? f.cov.pings_ok / f.cov.pings : null), texto: (f) => (f.cov ? `${f.cov.pings_ok} / ${f.cov.pings}` : "—"), mejor: "max" },
  { id: "huecos", label: "Huecos", desc: "Cortes de vigilancia: intervalos sin muestras almacenadas.", valor: (f) => f.cov?.n_huecos ?? null, texto: (f) => (f.cov ? String(f.cov.n_huecos) : "—"), mejor: "min", alerta: (v) => v != null && v > 0 },
  { id: "caidas", label: "Caídas", desc: "Desconexiones (outages) registradas en el período vigilado.", valor: (f) => f.cov?.caidas_n ?? null, texto: (f) => (f.cov ? String(f.cov.caidas_n) : "—"), mejor: "min", alerta: (v) => v != null && v > 0 },
  { id: "caido_s", label: "Caído acum.", desc: "Tiempo total en caída (outages) durante el período vigilado.", valor: (f) => f.cov?.caidas_s_acum ?? null, texto: (f) => (f.cov ? fmtDur(f.cov.caidas_s_acum) : "—"), mejor: "min", alerta: (v) => v != null && v > 0 },
  { id: "caida_max_s", label: "Peor caída", desc: "Duración de la caída más larga registrada en el período vigilado.", valor: (f) => f.cov?.caida_max_s ?? null, texto: (f) => (f.cov ? fmtDur(f.cov.caida_max_s) : "—"), mejor: "min", alerta: (v) => v != null && v > 0 },
  { id: "degradado_s", label: "Degradado", desc: "Tiempo total respondiendo por encima del umbral de latencia del dispositivo.", valor: (f) => f.cov?.degradado_s ?? null, texto: (f) => (f.cov ? fmtDur(f.cov.degradado_s) : "—"), mejor: "min", alerta: (v) => v != null && v > 0 },
];

function mejoresPorMetrica(filas: FilaComparacion[], metricas: MetricaTabla[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of metricas) {
    const vals = filas.map(m.valor).filter((v): v is number => v != null);
    // solo tiene sentido resaltar cuando hay al menos dos dispositivos con dato
    if (vals.length >= 2) out[m.id] = m.mejor === "min" ? Math.min(...vals) : Math.max(...vals);
  }
  return out;
}

export function Comparativa({
  dispositivos,
  onVolver,
}: {
  dispositivos: DispOut[];
  onVolver: () => void;
}) {
  const [sel, setSel] = useState<string[]>([]);
  const [horas, setHoras] = useState(1);
  const [auto, setAuto] = useState(0);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<"dispositivos" | "vivo">("vivo");
  const [resaltar, setResaltar] = useState(true);
  const [grupoFiltro, setGrupoFiltro] = useState<string | null>(null);
  const [filas, setFilas] = useState<FilaComparacion[]>([]);
  const [rangoInfo, setRangoInfo] = useState<{ t0: number; t1: number; res: string } | null>(null);
  const cont = useRef<HTMLDivElement>(null);
  const inst = useRef<ReturnType<typeof echarts.init> | null>(null);
  const kKey = useRef("");
  const [temTick, setTemTick] = useState(0);

  useEffect(() => {
    const obs = new MutationObserver(() => setTemTick((t) => t + 1));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    const t = setInterval(() => setAuto((a) => a + 1), 10000);
    return () => clearInterval(t);
  }, []);

  const toggle = (id: string) => {
    setSel((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : prev.length >= MAX_SEL ? prev : [...prev, id],
    );
  };

  const seleccionarGrupo = (ids: string[]) => {
    setSel((prev) => {
      const next = [...prev];
      for (const id of ids) {
        if (next.length >= MAX_SEL) break;
        if (!next.includes(id)) next.push(id);
      }
      return next;
    });
  };

  useEffect(() => {
    if (tab !== "dispositivos") {
      inst.current?.dispose();
      inst.current = null;
      kKey.current = "";
      return;
    }
    let cancelado = false;
    if (!sel.length) {
      setFilas([]);
      setRangoInfo(null);
      setError("");
      inst.current?.dispose();
      inst.current = null;
      kKey.current = "";
      return () => {
        cancelado = true;
      };
    }
    (async () => {
      if (!cont.current) return;
      const res = RANGOS.find((r) => r.h === horas)?.res ?? "raw";
      const t0 = Math.floor(Date.now() / 1000 - horas * 3600);
      const t1 = Math.ceil(Date.now() / 1000);
      try {
        const pors = await Promise.all(
          sel.map(async (id) => {
            const [m, out, cov] = await Promise.all([
              api.muestrasRango(id, t0 * 1000, t1 * 1000, res),
              api.outages(id, horas).catch(() => [] as Outage[]),
              api.cobertura(id, horas).catch(() => null),
            ]);
            const puntos = m.puntos as (PuntoRaw | PuntoAgg)[];
            return {
              id,
              puntos,
              outages: out,
              cov,
              rej: hacerRejilla(puntos, t0, t1, BSECS[res] ?? 30),
            };
          }),
        );
        if (cancelado || !cont.current) return;
        setError("");
        setRangoInfo({ t0: t0 * 1000, t1: t1 * 1000, res });

        const col = coloresGrafica();
        const PAL = [col.ACC, col.OK_L, col.WARN, col.CRIT];
        const nombre = new Map(dispositivos.map((d) => [d.id, d.nombre]));
        const host = new Map(dispositivos.map((d) => [d.id, d.host]));
        const grupo = new Map(dispositivos.map((d) => [d.id, d.grupo_nombre]));
        const kActual = `${sel.join(",")}:${horas}:${temTick}`;

        setFilas(
          pors.map((p, i) => ({
            id: p.id,
            nombre: nombre.get(p.id) ?? p.id,
            host: host.get(p.id) ?? "",
            color: PAL[i % PAL.length],
            stats: calcularStats(p.puntos, p.outages, { t0: t0 * 1000, t1: t1 * 1000 }),
            cov: p.cov,
            grupo: grupo.get(p.id) ?? null,
            muestras: p.puntos.length,
            caidas: p.outages.length,
          })),
        );

        const series = pors.map((p, i) => ({
          name: nombre.get(p.id) ?? p.id,
          type: "line" as const,
          z: 3,
          showSymbol: false,
          connectNulls: false,
          lineStyle: { color: PAL[i % PAL.length], width: 1.5 },
          itemStyle: { color: PAL[i % PAL.length] },
          data: pares(p.rej.ts, p.rej.avg),
        }));

        const opcion: EChartsOption = {
          animation: false,
          backgroundColor: "transparent",
          grid: { left: 8, right: 12, top: 30, bottom: 68, containLabel: true },
          legend: { top: 0, right: 0, itemWidth: 12, itemHeight: 2, textStyle: { color: col.TXT, fontFamily: col.FONT, fontSize: 10 } },
          tooltip: {
            trigger: "axis",
            confine: true,
            backgroundColor: col.PANEL,
            borderColor: col.EDGE,
            textStyle: { color: col.FG, fontFamily: col.FONT, fontSize: 11 },
            axisPointer: {
              type: "cross",
              lineStyle: { color: col.EDGEHI },
              crossStyle: { color: col.EDGEHI },
              label: { fontFamily: col.FONT, fontSize: 9, backgroundColor: col.PANEL, color: col.FG, borderColor: col.EDGEHI },
            },
            formatter: (params: unknown) => {
              const ps = (Array.isArray(params) ? params : [params]) as Array<{
                marker?: string;
                color?: string;
                seriesName?: string;
                value?: unknown;
              }>;
              if (!ps.length || ps[0].value == null) return "";
              const v0 = ps[0].value as [number, number | null];
              const cuando = new Date(v0[0]).toLocaleString(undefined, { dateStyle: "short", timeStyle: "medium" });
              const lineas = ps
                .map((p) => {
                  const v = Array.isArray(p.value) ? (p.value[1] as number | null) : null;
                  if (v == null) return "";
                  return `<div style="margin-top:2px"><span style="display:inline-block;width:8px;height:8px;background:${p.color}"></span> ${p.seriesName}:<b style="float:right;margin-left:10px">${v.toFixed(1)} ms</b></div>`;
                })
                .join("");
              return `<div style="min-width:180px"><b>${cuando}</b><div style="border-top:1px solid ${col.EDGE};margin-top:4px"></div>${lineas}</div>`;
            },
          },
          xAxis: {
            type: "time",
            min: t0 * 1000,
            max: t1 * 1000,
            axisLine: { lineStyle: { color: col.EDGEHI } },
            axisTick: { show: false },
            axisLabel: { color: col.TXT, fontFamily: col.FONT, fontSize: 10, formatter: "{HH}:{mm}" },
            splitLine: { show: false },
          },
          yAxis: {
            type: "value",
            name: "ms",
            min: 0,
            boundaryGap: ["0%", "8%"],
            nameTextStyle: { color: col.TXT, fontFamily: col.FONT, fontSize: 10, align: "left" },
            axisLabel: { color: col.TXT, fontFamily: col.FONT, fontSize: 10 },
            splitLine: { lineStyle: { color: col.GRID } },
          },
          dataZoom: [
            { type: "inside", xAxisIndex: 0, filterMode: "none" },
            {
              type: "slider",
              xAxisIndex: 0,
              filterMode: "none",
              height: 16,
              bottom: 14,
              borderColor: col.EDGE,
              fillerColor: hexAlpha(col.ACC, 0.1),
              handleStyle: { color: col.EDGEHI },
              textStyle: { color: col.TXT, fontFamily: col.FONT, fontSize: 9 },
            },
          ],
          series,
        } as EChartsOption;

        if (inst.current && kKey.current === kActual) {
          inst.current.setOption(opcion);
          return;
        }
        if (cancelado) return;
        inst.current?.dispose();
        cont.current.innerHTML = "";
        inst.current = echarts.init(cont.current);
        inst.current.setOption(opcion);
        kKey.current = kActual;
      } catch (e) {
        if (!cancelado) {
          setError(String(e));
          setFilas([]);
        }
      }
    })();
    return () => {
      cancelado = true;
    };
  }, [sel, horas, temTick, auto, dispositivos, tab]);

  useEffect(() => {
    if (!cont.current) return;
    const ro = new ResizeObserver(() => inst.current?.resize());
    ro.observe(cont.current);
    return () => ro.disconnect();
  }, [tab, sel.length]);

  useEffect(() => {
    return () => {
      inst.current?.dispose();
      inst.current = null;
      kKey.current = "";
    };
  }, []);

  const tablas = [
    { id: "latencia", titulo: "latencia y pérdida", metricas: METRICAS_LATENCIA },
    { id: "vigilancia", titulo: "vigilancia", metricas: METRICAS_VIGILANCIA },
  ];
  const resLabel = rangoInfo ? (rangoInfo.res === "raw" ? "30 s" : "1 min") : "";

  const gruposMap = new Map<string, { id: string; nombre: string; miembros: DispOut[] }>();
  for (const d of dispositivos) {
    if (!d.grupo_id) continue;
    if (!gruposMap.has(d.grupo_id)) {
      gruposMap.set(d.grupo_id, { id: d.grupo_id, nombre: d.grupo_nombre ?? "sin nombre", miembros: [] });
    }
    gruposMap.get(d.grupo_id)!.miembros.push(d);
  }
  const grupos = Array.from(gruposMap.values());
  const sinGrupo = dispositivos.filter((d) => !d.grupo_id);
  const grupoActivo =
    grupoFiltro && grupoFiltro !== SIN_GRUPO ? (grupos.find((g) => g.id === grupoFiltro) ?? null) : null;
  const dispositivosVisibles =
    grupoFiltro === null ? dispositivos : grupoFiltro === SIN_GRUPO ? sinGrupo : (grupoActivo?.miembros ?? []);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3 border-b border-edge pb-4">
        <button
          onClick={onVolver}
          className="border border-edge bg-panel px-3 py-1.5 font-mono text-xs uppercase tracking-[0.15em] text-mut transition-colors hover:border-edgehi hover:text-fg"
        >
                    <span className="ico">◂</span> Volver
        </button>
        <h2 className="text-xl font-semibold tracking-[0.06em] text-fg">Comparativa</h2>
        <div className="ml-auto flex border border-edge">
          <button
            onClick={() => setTab("vivo")}
            className={`px-3 py-1.5 font-mono text-xs uppercase tracking-[0.1em] not-last:border-r transition-colors ${
              tab === "vivo" ? "bg-acc/15 text-acc" : "text-mut hover:bg-panel2 hover:text-fg"
            }`}
          >
            ping en vivo
          </button>
          <button
            onClick={() => setTab("dispositivos")}
            className={`px-3 py-1.5 font-mono text-xs uppercase tracking-[0.1em] transition-colors ${
              tab === "dispositivos" ? "bg-acc/15 text-acc" : "text-mut hover:bg-panel2 hover:text-fg"
            }`}
          >
            dispositivos
          </button>
        </div>
      </div>

      {tab === "dispositivos" ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs text-mut">
              hasta {MAX_SEL} dispositivos · estadísticas y curva de latencia en el mismo rango
            </span>
          </div>

          {grupos.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-dim">grupos</span>
              <button
                onClick={() => setGrupoFiltro(null)}
                className={`border px-2.5 py-1 font-mono text-xs transition-colors ${
                  grupoFiltro === null
                    ? "border-acc/60 bg-acc/10 text-acc"
                    : "border-edge bg-panel text-mut hover:border-edgehi hover:text-fg"
                }`}
              >
                todos <span className="opacity-60">({dispositivos.length})</span>
              </button>
              {grupos.map((g) => (
                <button
                  key={g.id}
                  onClick={() => setGrupoFiltro(g.id)}
                  className={`border px-2.5 py-1 font-mono text-xs transition-colors ${
                    grupoFiltro === g.id
                      ? "border-acc/60 bg-acc/10 text-acc"
                      : "border-edge bg-panel text-mut hover:border-edgehi hover:text-fg"
                  }`}
                >
                  {g.nombre} <span className="opacity-60">({g.miembros.length})</span>
                </button>
              ))}
              {sinGrupo.length > 0 && (
                <button
                  onClick={() => setGrupoFiltro(SIN_GRUPO)}
                  className={`border px-2.5 py-1 font-mono text-xs transition-colors ${
                    grupoFiltro === SIN_GRUPO
                      ? "border-acc/60 bg-acc/10 text-acc"
                      : "border-edge bg-panel text-mut hover:border-edgehi hover:text-fg"
                  }`}
                >
                  sin grupo <span className="opacity-60">({sinGrupo.length})</span>
                </button>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-dim">
              {grupoFiltro === null ? "dispositivos" : grupoFiltro === SIN_GRUPO ? "sin grupo" : `grupo ${grupoActivo?.nombre ?? ""}`}
            </span>
            {dispositivosVisibles.map((d) => (
              <button
                key={d.id}
                onClick={() => toggle(d.id)}
                className={`border px-2.5 py-1 font-mono text-xs transition-colors ${
                  sel.includes(d.id) ? "border-acc/60 bg-acc/10 text-acc" : "border-edge bg-panel text-mut hover:border-edgehi hover:text-fg"
                }`}
              >
                {d.nombre}
              </button>
            ))}
            {grupoActivo && (
              <button
                type="button"
                onClick={() => seleccionarGrupo(grupoActivo.miembros.map((m) => m.id))}
                disabled={sel.length >= MAX_SEL}
                title={`agregar integrantes del grupo ${grupoActivo.nombre} a la comparación (hasta ${MAX_SEL} dispositivos)`}
                className="border border-acc/40 bg-acc/10 px-2.5 py-1 font-mono text-xs text-acc transition-colors hover:bg-acc/20 disabled:opacity-40"
              >
                + seleccionar integrantes ({grupoActivo.miembros.length})
              </button>
            )}
            {dispositivosVisibles.length === 0 && <span className="font-mono text-xs text-mut">Sin dispositivos.</span>}
          </div>

          {sel.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 border border-edge bg-panel px-3 py-2">
              <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-dim">
                seleccionados {sel.length}/{MAX_SEL}
              </span>
              {sel.map((id) => {
                const d = dispositivos.find((x) => x.id === id);
                return (
                  <button
                    key={id}
                    onClick={() => toggle(id)}
                    title={`${d?.grupo_nombre ? `grupo ${d.grupo_nombre} · ` : ""}quitar de la comparación`}
                    className="border border-acc/50 bg-acc/10 px-2 py-0.5 font-mono text-[11px] text-acc transition-colors hover:border-crit/50 hover:text-crit"
                  >
                    {d?.nombre ?? id} ×
                  </button>
                );
              })}
              <button
                onClick={() => setSel([])}
                className="ml-auto font-mono text-[10px] uppercase tracking-[0.15em] text-mut transition-colors hover:text-crit"
              >
                limpiar
              </button>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <div className="flex border border-edge">
              {RANGOS.map((r) => (
                <button
                  key={r.label}
                  onClick={() => setHoras(r.h)}
                  className={`px-3 py-1 font-mono text-xs not-last:border-r transition-colors ${
                    horas === r.h ? "bg-acc/15 text-acc" : "text-mut hover:bg-panel2 hover:text-fg"
                  }`}
                >
                  {r.label}
                </button>
              ))}
            </div>
            <label className="group relative flex cursor-pointer items-center gap-2 font-mono text-[10px] uppercase tracking-[0.15em] text-mut">
              <input
                type="checkbox"
                checked={resaltar}
                onChange={(e) => setResaltar(e.target.checked)}
                className="h-3.5 w-3.5 accent-acc"
              />
              resaltar mejor comportamiento
              <span
                aria-hidden
                className="pointer-events-none invisible absolute left-0 top-full z-30 mt-1 w-80 border border-edgehi bg-panel p-2 font-mono text-[10px] normal-case leading-snug tracking-normal text-fg opacity-0 shadow-lg transition-opacity delay-400 duration-150 group-hover:visible group-hover:opacity-100"
              >
                En verde, el valor más favorable del grupo en cada métrica según corresponda (menor latencia, jitter,
                pérdida o caídas; mayor cobertura y disponibilidad). Al desactivarlo se muestran sin marcar. Los datos se
                recalculan con el rango y se actualizan cada 10 s.
              </span>
            </label>
          </div>

          {error && <p className="font-mono text-xs text-crit">error: {error}</p>}

          {sel.length > 0 && (
            <section className="border border-edge bg-panel p-4">
              <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <h3 className="font-mono text-[10px] uppercase tracking-[0.25em] text-dim">
                  estadísticas del rango <span className="text-edgehi">/</span> comparación entre dispositivos
                </h3>
                {rangoInfo && (
                  <span className="font-mono text-[10px] text-mut">
                    {new Date(rangoInfo.t0).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })} →{" "}
                    {new Date(rangoInfo.t1).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })} · resolución{" "}
                    {resLabel}
                  </span>
                )}
              </div>
              {filas.length ? (
                <div className="space-y-5">
                  {tablas.map(({ id, titulo, metricas }) => {
                    const mejores = mejoresPorMetrica(filas, metricas);
                    return (
                      <div key={id}>
                        <h4 className="mb-2 font-mono text-[9px] uppercase tracking-[0.2em] text-dim">{titulo}</h4>
                        <div className="overflow-x-auto">
                          <table className="w-full min-w-[820px] text-sm">
                            <thead>
                              <tr className="text-left font-mono text-[10px] uppercase tracking-[0.15em] text-dim">
                                <th className="pb-1 pr-4 font-medium">dispositivo</th>
                                {metricas.map((m) => (
                                  <th key={m.id} className="pb-1 pr-4 font-medium">
                                    <Ayuda texto={m.desc}>{m.label}</Ayuda>
                                  </th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {filas.map((f) => (
                                <tr key={f.id} className="border-t border-edge/40">
                                  <td className="py-1.5 pr-4">
                                    <div className="flex items-center gap-1.5">
                                      <span
                                        className="inline-block h-2 w-2 shrink-0 rounded-full"
                                        style={{ background: f.color }}
                                      />
                                      <span className="font-mono text-xs text-fg">{f.nombre}</span>
                                    </div>
                                    <div className="mt-0.5 font-mono text-[10px] text-dim">
                                      {[f.host, f.grupo ? `grupo ${f.grupo}` : null].filter(Boolean).join(" · ")}
                                      {f.host || f.grupo ? " · " : ""}
                                      {f.muestras} muestra{f.muestras === 1 ? "" : "s"}
                                      {f.caidas ? ` · ${f.caidas} caída${f.caidas === 1 ? "" : "s"}` : ""}
                                    </div>
                                  </td>
                                  {metricas.map((m) => {
                                    const v = m.valor(f);
                                    const mejor = resaltar && v != null && mejores[m.id] != null && v === mejores[m.id];
                                    const alerta = m.alerta?.(v) ?? false;
                                    return (
                                      <td
                                        key={m.id}
                                        title={mejor ? "mejor valor del grupo en esta métrica" : undefined}
                                        className={`whitespace-nowrap py-1.5 pr-4 font-mono text-xs ${
                                          mejor ? "font-semibold text-ok" : alerta ? "text-crit" : "text-fg"
                                        }`}
                                      >
                                        {m.texto(f)}
                                        {mejor && (
                                          <span className="ml-1 font-mono text-[8px] uppercase tracking-[0.1em] opacity-80">
                                            mejor
                                          </span>
                                        )}
                                      </td>
                                    );
                                  })}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="flex h-[64px] items-center justify-center font-mono text-xs text-mut">
                  calculando estadísticas…
                </p>
              )}
            </section>
          )}

          <section className="border border-edge bg-panel p-4">
            {sel.length ? (
              <div ref={cont} className="w-full overflow-hidden" style={{ height: ALTO }} />
            ) : (
              <p className="flex h-[140px] items-center justify-center font-mono text-xs text-mut">
                selecciona dispositivos arriba para comparar sus estadísticas y superponer sus curvas
              </p>
            )}
          </section>
        </>
      ) : (
        <ComparadorPing />
      )}
    </div>
  );
}
