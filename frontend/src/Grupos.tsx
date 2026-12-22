import { useEffect, useState, useCallback } from "react";

import { api } from "./api";
import type {
  GrupoIn,
  GrupoOut,
  EstadoGrupo,
  TipoGrupo,
  ReglaEstadoGrupo,
  DispOut,
} from "./api";
import { BotonCopiar } from "./BotonCopiar";

const TIPOS_GRUPO: { value: TipoGrupo; label: string }[] = [
  { value: "manual", label: "Manual" },
  { value: "lan_dinamica", label: "LAN dinámica (CIDR)" },
  { value: "hibrido", label: "Híbrida" },
];

const REGLAS_ESTADO: { value: ReglaEstadoGrupo; label: string }[] = [
  { value: "cualquiera_down", label: "Cualquier miembro caído → grupo caído" },
  { value: "todos_down", label: "Todos los miembros caídos → grupo caído" },
  { value: "porcentaje", label: "% de miembros caídos (umbral)" },
];

const LED: Record<string, string> = {
  ok: "bg-ok shadow-[0_0_6px] shadow-ok/70",
  degradado: "bg-warn shadow-[0_0_6px] shadow-warn/70",
  down: "bg-crit animate-pulse shadow-[0_0_6px] shadow-crit/80",
  sin_acceso: "bg-mut shadow-[0_0_6px]",
  sin_datos: "bg-mut shadow-[0_0_6px]",
};
const ESTADO_TXT: Record<string, string> = {
  ok: "OK",
  degradado: "DEGRADADO",
  down: "CAÍDO",
  sin_acceso: "SIN ACCESO",
  sin_datos: "SIN DATOS",
};
const BADGE: Record<string, string> = {
  ok: "border-ok/40 text-ok",
  degradado: "border-warn/40 text-warn",
  down: "border-crit/50 text-crit",
  sin_acceso: "border-mut/40 text-mut",
  sin_datos: "border-mut/40 text-mut",
};

type Vista = "lista" | "detalle";

export default function Grupos({
  onVolver,
  onVerDevice,
}: {
  onVolver: () => void;
  onVerDevice: (id: string) => void;
}) {
  const [grupos, setGrupos] = useState<GrupoOut[]>([]);
  const [dispositivos, setDispositivos] = useState<DispOut[]>([]);
  const [vista, setVista] = useState<Vista>("lista");
  const [grupoSel, setGrupoSel] = useState<GrupoOut | null>(null);
  const [estadoGrupo, setEstadoGrupo] = useState<EstadoGrupo | null>(null);
  const [form, setForm] = useState<{
    abierto: boolean;
    inicial: GrupoOut | null;
  }>({ abierto: false, inicial: null });
  const [miembrosSeleccionados, setMiembrosSeleccionados] = useState<string[]>([]);
  const [miembrosActuales, setMiembrosActuales] = useState<string[]>([]);
  const [cargandoMiembros, setCargandoMiembros] = useState(false);
  const [error, setError] = useState("");
  const [aviso, setAviso] = useState("");
  const [guardando, setGuardando] = useState(false);
  const [tipoForm, setTipoForm] = useState<TipoGrupo>("manual");

  const grupoSelId = grupoSel?.id ?? null;

  const cargar = useCallback(async () => {
    try {
      const [g, d] = await Promise.all([api.grupos(), api.dispositivos()]);
      setGrupos(g);
      setDispositivos(d);
      if (grupoSelId) {
        const actual = g.find((x) => x.id === grupoSelId);
        if (actual) setGrupoSel(actual);
        try {
          setEstadoGrupo(await api.estadoGrupo(grupoSelId));
        } catch {
          /* el grupo pudo eliminarse; el siguiente refresco lo refleja */
        }
      }
      setError("");
    } catch (err) {
      setError(String(err));
    }
  }, [grupoSelId]);

  useEffect(() => {
    cargar();
    const t = setInterval(cargar, 5000);
    return () => clearInterval(t);
  }, [cargar]);

  const abrirForm = async (inicial: GrupoOut | null) => {
    setForm({ abierto: true, inicial });
    setTipoForm(inicial?.tipo ?? "manual");
    setMiembrosSeleccionados([]);
    setMiembrosActuales([]);
    setError("");
    setAviso("");
    if (inicial) {
      setCargandoMiembros(true);
      try {
        const eg = await api.estadoGrupo(inicial.id);
        setEstadoGrupo(eg);
        // solo los miembros manuales van en la selección; los de CIDR son automáticos
        const ids = (eg.miembros ?? [])
          .filter((m) => m.origen !== "cidr")
          .map((m) => m.device_id);
        setMiembrosActuales(ids);
        setMiembrosSeleccionados(ids);
      } catch {
        setMiembrosSeleccionados([]);
      } finally {
        setCargandoMiembros(false);
      }
    }
  };

  const cerrarForm = () => {
    setForm({ abierto: false, inicial: null });
    setMiembrosSeleccionados([]);
    setMiembrosActuales([]);
    setCargandoMiembros(false);
  };

  const volverALista = () => {
    setVista("lista");
    setGrupoSel(null);
    setEstadoGrupo(null);
    cerrarForm();
  };

  const guardar = async (data: GrupoIn) => {
    if (cargandoMiembros) return;
    setGuardando(true);
    setError("");
    setAviso("");
    try {
      let grupoId: string;
      let grupoGuardado: GrupoOut | null = null;
      if (form.inicial) {
        grupoGuardado = await api.editarGrupo(form.inicial.id, data);
        grupoId = form.inicial.id;
      } else {
        grupoGuardado = await api.crearGrupo(data);
        grupoId = grupoGuardado.id;
      }
      // los grupos LAN dinámica puros no tienen miembros manuales
      const esDinamico = data.tipo === "lan_dinamica";
      // sincronizar miembros manuales seleccionados con el grupo
      const actuales = form.inicial ? miembrosActuales : [];
      const quitar = form.inicial
        ? actuales.filter((id) => esDinamico || !miembrosSeleccionados.includes(id))
        : [];
      const errores: string[] = [];
      const agregados: string[] = [];
      for (const id of quitar) {
        try {
          await api.quitarMiembroGrupo(grupoId, id);
        } catch {
          errores.push(`no se pudo quitar miembro`);
        }
      }
      const agregar = esDinamico
        ? []
        : miembrosSeleccionados.filter((id) => !actuales.includes(id));
      for (const id of agregar) {
        try {
          await api.agregarMiembroGrupo(grupoId, id);
          agregados.push(id);
        } catch {
          errores.push(`no se pudo agregar miembro`);
        }
      }
      if (grupoSel?.id === grupoId) {
        if (grupoGuardado) setGrupoSel(grupoGuardado);
        try {
          setEstadoGrupo(await api.estadoGrupo(grupoId));
        } catch {
          /* el detalle se actualizará en el siguiente refresco */
        }
      }
      await cargar();
      cerrarForm();
      if (errores.length > 0) {
        setError(`Grupo guardado, pero ${errores.length} miembro(s) no se pudieron actualizar.`);
      } else if (esDinamico) {
        setAviso("Grupo guardado. Los miembros se calculan automáticamente según el CIDR.");
      } else if (agregados.length > 0) {
        setAviso(`Grupo guardado con ${agregados.length} miembro(s) agregado(s).`);
      } else {
        setAviso("Grupo guardado.");
      }
    } catch (err) {
      setError(String(err));
      setAviso("");
    } finally {
      setGuardando(false);
    }
  };

  const eliminarGrupo = async (id: string) => {
    if (
      !confirm(
        "¿Eliminar este grupo? Se borrarán sus miembros pero no los dispositivos monitoreados."
      )
    )
      return;
    try {
      await api.eliminarGrupo(id);
      if (grupoSel?.id === id) {
        volverALista();
      }
      await cargar();
    } catch (err) {
      setError(String(err));
    }
  };

  const verGrupo = async (id: string) => {
    const g = grupos.find((x) => x.id === id) ?? null;
    setGrupoSel(g);
    setEstadoGrupo(null);
    setError("");
    setAviso("");
    cerrarForm();
    setVista("detalle");
    if (g) {
      try {
        const eg = await api.estadoGrupo(id);
        setEstadoGrupo(eg);
      } catch (err) {
        setError(String(err));
      }
    }
  };

  const agregarMiembro = async (deviceId: string) => {
    if (!grupoSel) return;
    try {
      await api.agregarMiembroGrupo(grupoSel.id, deviceId);
      const eg = await api.estadoGrupo(grupoSel.id);
      setEstadoGrupo(eg);
    } catch (err) {
      setError(String(err));
    }
  };

  const quitarMiembro = async (deviceId: string) => {
    if (!grupoSel) return;
    try {
      await api.quitarMiembroGrupo(grupoSel.id, deviceId);
      const eg = await api.estadoGrupo(grupoSel.id);
      setEstadoGrupo(eg);
    } catch (err) {
      setError(String(err));
    }
  };

  const miembrosIds = new Set(
    (estadoGrupo?.miembros ?? []).map((m) => m.device_id)
  );
  const noMiembros = dispositivos.filter((d) => !miembrosIds.has(d.id));

  const n = grupos.length;
  const nDown = grupos.filter((g) => g.activo && g.estado === "down").length;
  const nDeg = grupos.filter((g) => g.activo && g.estado === "degradado").length;

  const formulario = form.abierto ? (
        <div className="mb-4 border border-edge bg-panel p-4 tick">
          <h3 className="mb-3 font-mono text-xs font-semibold uppercase tracking-[0.2em] text-fg">
            {form.inicial ? "editar grupo" : "nuevo grupo"}
          </h3>
          <form
            onSubmit={(ev) => {
              ev.preventDefault();
              const formData = new FormData(ev.currentTarget);
              const tipo = (formData.get("tipo") as TipoGrupo) || "manual";
              const cidr = ((formData.get("cidr") as string) || "").trim();
              if (tipo !== "manual" && !cidr) {
                setError(
                  "El CIDR es obligatorio para grupos LAN dinámica o híbridos (ej. 192.168.10.0/24)."
                );
                setAviso("");
                return;
              }
              const data: GrupoIn = {
                nombre: formData.get("nombre") as string,
                descripcion:
                  (formData.get("descripcion") as string) || null,
                tipo,
                cidr: cidr || null,
                regla_estado:
                  (formData.get("regla_estado") as ReglaEstadoGrupo) ||
                  "cualquiera_down",
                umbral_pct:
                  formData.get("umbral_pct") == null ||
                  formData.get("umbral_pct") === ""
                  ? null
                  : Number(formData.get("umbral_pct")),
                activo: formData.get("activo") === "on",
              };
              guardar(data);
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div className="lg:col-span-2">
                <label className="block mb-1 font-mono text-[10px] uppercase tracking-[0.2em] text-dim">
                  nombre
                </label>
                <input
                  name="nombre"
                  className="inp"
                  defaultValue={form.inicial?.nombre ?? ""}
                  required
                />
              </div>
              <div>
                <label className="block mb-1 font-mono text-[10px] uppercase tracking-[0.2em] text-dim">
                  descripcion
                </label>
                <input
                  name="descripcion"
                  className="inp"
                  defaultValue={form.inicial?.descripcion ?? ""}
                />
              </div>
              <div>
                <label className="block mb-1 font-mono text-[10px] uppercase tracking-[0.2em] text-dim">
                  tipo
                </label>
                <select
                  name="tipo"
                  className="inp"
                  value={tipoForm}
                  onChange={(e) => setTipoForm(e.target.value as TipoGrupo)}
                >
                  {TIPOS_GRUPO.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="lg:col-span-2">
                <label className="block mb-1 font-mono text-[10px] uppercase tracking-[0.2em] text-dim">
                  cidr (ej. 192.168.10.0/24)
                </label>
                <input
                  name="cidr"
                  className="inp"
                  placeholder="192.168.10.0/24"
                  defaultValue={form.inicial?.cidr ?? ""}
                  required={tipoForm !== "manual"}
                />
                <p className="mt-1 font-mono text-[9px] text-mut">
                  {tipoForm === "manual"
                    ? "opcional en grupos manuales"
                    : "obligatorio: los dispositivos con IP dentro de este rango se agregan automáticamente"}
                </p>
              </div>
              <div>
                <label className="block mb-1 font-mono text-[10px] uppercase tracking-[0.2em] text-dim">
                  regla de estado
                </label>
                <select name="regla_estado" className="inp">
                  {REGLAS_ESTADO.map((r) => (
                    <option
                      key={r.value}
                      value={r.value}
                      selected={form.inicial?.regla_estado === r.value}
                    >
                      {r.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block mb-1 font-mono text-[10px] uppercase tracking-[0.2em] text-dim">
                  umbral %
                </label>
                <input
                  name="umbral_pct"
                  type="number"
                  min="1"
                  max="100"
                  className="inp"
                  defaultValue={
                    form.inicial?.umbral_pct != null
                      ? String(form.inicial.umbral_pct)
                      : ""
                  }
                />
                <p className="mt-1 font-mono text-[9px] text-mut">
                  solo regla porcentaje
                </p>
              </div>
              <div className="lg:col-span-2 flex items-end gap-2">
                <label className="flex items-center gap-2 cursor-pointer text-[10px] text-mut">
                  <input
                    name="activo"
                    type="checkbox"
                    defaultChecked={form.inicial?.activo ?? true}
                    className="rounded accent-acc"
                  />
                  grupo activo
                </label>
              </div>
            </div>
            <div className="mt-6 border border-edge bg-panel p-4 tick">
              <h3 className="mb-3 font-mono text-xs font-semibold uppercase tracking-[0.2em] text-fg">
                dispositivos monitoreados
              </h3>
              {tipoForm === "lan_dinamica" ? (
                <p className="font-mono text-[10px] text-mut">
                  los miembros se calculan automáticamente: se incluirán todos los
                  dispositivos monitoreados cuya IP esté dentro del CIDR indicado.
                </p>
              ) : (
                <>
                  <p className="mb-3 font-mono text-[10px] text-mut">
                    {tipoForm === "hibrido"
                      ? "marca miembros manuales adicionales (los que caen dentro del CIDR se agregan solos)"
                      : "marca los que pertenecen a este grupo"}
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                    {dispositivos.map((d) => {
                      const sel = miembrosSeleccionados.includes(d.id);
                      return (
                        <label
                          key={d.id}
                          className={`flex items-center gap-2 border rounded p-2 cursor-pointer transition-colors ${
                            sel
                              ? "border-blood bg-blood/10"
                              : "border-edge/50 hover:bg-panel2/50"
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={sel}
                            onChange={() => {
                              setMiembrosSeleccionados((prev) =>
                                prev.includes(d.id)
                                  ? prev.filter((i) => i !== d.id)
                                  : [...prev, d.id]
                              );
                            }}
                            className="rounded accent-acc"
                          />
                          {sel && (
                            <span className="text-[10px] text-blood font-bold">✓</span>
                          )}
                          <span className="font-mono text-[10px] text-fg truncate">
                            {d.nombre}
                          </span>
                          <span className="ml-auto text-[9px] text-mut truncate max-w-[14rem]">
                            {d.host}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                  {dispositivos.length === 0 && (
                    <p className="mt-2 font-mono text-[10px] text-mut">
                      sin dispositivos monitoreados
                    </p>
                  )}
                  {dispositivos.length > 0 && (
                    <p className="mt-2 font-mono text-[10px] text-mut">
                      {miembrosSeleccionados.length} de {dispositivos.length} seleccionado(s)
                    </p>
                  )}
                </>
              )}
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={cerrarForm}
                disabled={guardando || cargandoMiembros}
                className={`border border-edge bg-panel px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.2em] text-mut transition-colors hover:bg-panel2 ${guardando || cargandoMiembros ? "opacity-50 cursor-not-allowed" : ""}`}
              >
                cancelar
              </button>
              <button
                type="submit"
                disabled={guardando || cargandoMiembros}
                className={`border border-blood bg-blood px-4 py-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.15em] text-fg transition-colors hover:bg-blood/90 active:bg-blood/70 ${guardando || cargandoMiembros ? "opacity-50 cursor-not-allowed" : ""}`}
              >
                {guardando ? "guardando…" : cargandoMiembros ? "cargando…" : "guardar"}
              </button>
            </div>
          </form>
        </div>
  ) : null;

  if (vista === "detalle" && grupoSel) {
    const eg = estadoGrupo;
    return (
      <div className="mb-6 border-b border-edge pb-3">
        <div className="flex items-center justify-between gap-3 mb-3">
          <button
            onClick={volverALista}
            className="font-mono text-[10px] uppercase tracking-[0.2em] text-mut transition-colors hover:text-fg"
          >
            ← grupos
          </button>
          <h2 className="font-mono text-xs font-semibold uppercase tracking-[0.2em] text-fg">
            Grupo · {grupoSel.nombre}
          </h2>
          <div className="flex items-center gap-2">
            <button
              onClick={() => abrirForm(grupoSel)}
              className="border border-edge bg-panel px-3 py-1 font-mono text-[10px] uppercase tracking-[0.2em] text-mut transition-colors hover:border-acc/60"
            >
              editar
            </button>
            <button
              onClick={() => eliminarGrupo(grupoSel!.id)}
              className="border border-crit/40 bg-crit/5 px-3 py-1 font-mono text-[10px] uppercase tracking-[0.2em] text-crit transition-colors hover:bg-crit/15"
            >
              eliminar
            </button>
          </div>
        </div>

        {formulario}

        {error && (
          <p className="mb-3 tick border border-crit/40 bg-crit/10 p-3 font-mono text-xs text-crit">
            ▲ {error}
          </p>
        )}
        {aviso && (
          <p className="mb-3 tick border border-ok/40 bg-ok/10 p-3 font-mono text-xs text-ok">
            ✓ {aviso}
          </p>
        )}

        {/* tarjeta del grupo */}
        <div className="mb-4 border border-edge bg-panel p-4 tick">
          <div className="mb-3">
            <span className="font-mono text-[10px] uppercase tracking-[0.25em] text-dim">
              nombre
            </span>
            <h1 className="mt-0.5 font-mono text-lg text-fg">
              {grupoSel.nombre}
              {!grupoSel.activo && (
                <span className="ml-2 border border-mut/40 px-1.5 py-0.5 align-middle font-mono text-[9px] uppercase tracking-[0.15em] text-mut">
                  inactivo
                </span>
              )}
            </h1>
            {grupoSel.descripcion && (
              <p className="mt-1 font-mono text-xs text-mut">{grupoSel.descripcion}</p>
            )}
          </div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 text-[10px]">
            <div>
              <span className="block text-mut uppercase tracking-[0.2em]">tipo</span>
              <span className="font-mono text-fg">
                {TIPOS_GRUPO.find((t) => t.value === grupoSel.tipo)?.label}
              </span>
            </div>
            {grupoSel.cidr && (
              <div>
                <span className="block text-mut uppercase tracking-[0.2em]">cidr</span>
                <span className="flex items-center gap-1.5 font-mono text-fg">
                  {grupoSel.cidr}
                  <BotonCopiar texto={grupoSel.cidr} />
                </span>
              </div>
            )}
            <div>
              <span className="block text-mut uppercase tracking-[0.2em]">regla</span>
              <span className="font-mono text-fg">
                {REGLAS_ESTADO.find((r) => r.value === grupoSel.regla_estado)?.label}
              </span>
            </div>
            {grupoSel.umbral_pct != null && (
              <div>
                <span className="block text-mut uppercase tracking-[0.2em]">umbral</span>
                <span className="font-mono text-fg">{grupoSel.umbral_pct}%</span>
              </div>
            )}
          </div>
        </div>

        {/* estado agregado */}
        <div className="mb-4 border border-edge bg-panel p-4 tick">
          <div className="flex items-center justify-between gap-4 mb-3">
            <div>
              <span className="block text-mut uppercase tracking-[0.2em] text-xs">
                estado del grupo
              </span>
              <div className="flex items-center gap-3">
                <span
                  className={`h-3 w-3 rounded-full ${LED[eg?.estado ?? "sin_datos"]}`}
                />
                <span className={`font-mono text-sm font-semibold ${BADGE[eg?.estado ?? "sin_datos"]}`}>
                  {ESTADO_TXT[eg?.estado ?? "sin_datos"]}
                </span>
              </div>
            </div>
            <div className="text-right">
              <div className="font-mono text-2xl font-bold text-fg">
                {eg?.n_total ?? 0}
              </div>
              <div className="font-mono text-xs text-mut uppercase tracking-[0.2em]">
                miembros
              </div>
            </div>
          </div>
          <div className="grid grid-cols-5 gap-3 text-[10px]">
            <div className="border border-edge p-2 rounded text-center">
              <div className="font-mono text-xs text-ok">{eg?.n_ok ?? 0}</div>
              <div className="font-mono text-[10px] uppercase tracking-[0.15em] text-dim">
                ok
              </div>
            </div>
            <div className="border border-edge p-2 rounded text-center">
              <div className="font-mono text-xs text-warn">{eg?.n_degradado ?? 0}</div>
              <div className="font-mono text-[10px] uppercase tracking-[0.15em] text-dim">
                degradados
              </div>
            </div>
            <div className="border border-edge p-2 rounded text-center">
              <div className="font-mono text-xs text-crit">{eg?.n_down ?? 0}</div>
              <div className="font-mono text-[10px] uppercase tracking-[0.15em] text-dim">
                caídos
              </div>
            </div>
            <div className="border border-edge p-2 rounded text-center">
              <div className="font-mono text-xs text-mut">{eg?.n_sin_acceso ?? 0}</div>
              <div className="font-mono text-[10px] uppercase tracking-[0.15em] text-dim">
                sin acceso
              </div>
            </div>
            <div className="border border-edge p-2 rounded text-center">
              <div className="font-mono text-xs text-mut">{eg?.n_sin_datos ?? 0}</div>
              <div className="font-mono text-[10px] uppercase tracking-[0.15em] text-dim">
                sin datos
              </div>
            </div>
          </div>
        </div>

        {/* miembros */}
        <div className="mb-4 border border-edge bg-panel p-4 tick">
          <div className="flex items-center justify-between gap-3 mb-3">
            <h3 className="font-mono text-xs font-semibold uppercase tracking-[0.2em] text-fg">
              miembros ({eg?.miembros.length ?? 0})
            </h3>
            {grupoSel.tipo !== "lan_dinamica" && noMiembros.length > 0 && (
              <div className="flex items-center gap-2">
                <select
                  id="nuevo-miembro"
                  className="inp w-64"
                  defaultValue=""
                >
                  <option value="">agregar dispositivo…</option>
                  {noMiembros.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.nombre} · {d.host}
                    </option>
                  ))}
                </select>
                <button
                  onClick={() => {
                    const el = document.getElementById(
                      "nuevo-miembro"
                    ) as HTMLSelectElement | null;
                    if (el?.value) agregarMiembro(el.value);
                    if (el) el.value = "";
                  }}
                  className="border border-edge bg-panel px-3 py-1.5 font-mono text-[10px] uppercase tracking-[0.2em] text-mut transition-colors hover:border-acc/60"
                >
                  agregar
                </button>
              </div>
            )}
          </div>
          {(grupoSel.tipo === "lan_dinamica" || grupoSel.tipo === "hibrido") && (
            <p className="mb-3 font-mono text-[10px] text-mut">
              {grupoSel.tipo === "lan_dinamica"
                ? `se incluyen automáticamente los dispositivos con IP dentro de ${grupoSel.cidr ?? "el CIDR"}`
                : `los dispositivos con IP dentro de ${grupoSel.cidr ?? "el CIDR"} se incluyen automáticamente; el resto se agrega manualmente`}
            </p>
          )}
          {(eg?.miembros.length ?? 0) === 0 && (
            <div className="py-4 text-center text-mut font-mono text-xs uppercase tracking-[0.2em]">
              {grupoSel.tipo === "lan_dinamica"
                ? "sin dispositivos dentro del CIDR"
                : "sin miembros aún"}
            </div>
          )}
          <div className="divide-y divide-edge">
            {(eg?.miembros ?? []).map((d) => {
              const est = d.estado;
              return (
                <div
                  key={d.device_id}
                  className="grid grid-cols-[1fr_8rem_9rem_8rem] items-center gap-x-4 border-b border-edge px-3 py-2.5 font-mono text-[10px]"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className={`h-2 w-2 rounded-full ${LED[est]}`} />
                    <span className="truncate font-medium text-fg">{d.nombre}</span>
                    {d.origen === "cidr" && (
                      <span
                        title="miembro automático por CIDR"
                        className="shrink-0 border border-acc/40 px-1 py-0.5 text-[8px] uppercase tracking-[0.1em] text-acc"
                      >
                        cidr
                      </span>
                    )}
                    <span className="ml-auto text-[9px] text-mut truncate max-w-[14rem]">
                      {d.host}
                      <BotonCopiar texto={d.host} />
                    </span>
                  </div>
                  <span className={`w-20 border px-2 py-0.5 text-right font-mono text-[9px] font-medium ${BADGE[est]}`}>
                    {ESTADO_TXT[est]}
                  </span>
                  <span className={`text-[9px] text-mut italic truncate`}>
                    {est === "sin_acceso" && d.depende_de
                      ? `sin acceso por ${d.depende_de}`
                      : ""}
                  </span>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      onClick={() => onVerDevice(d.device_id)}
                      className="text-mut hover:text-fg transition-colors"
                      title="ver dispositivo"
                    >
                      ●
                    </button>
                    {d.origen !== "cidr" && (
                      <button
                        onClick={() => quitarMiembro(d.device_id)}
                        className="text-crit hover:bg-crit/10 p-1 transition-colors"
                        title="quitar del grupo"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  // ---------- lista ----------
  return (
    <div>
      <div className="mb-4 border-b border-edge pb-3">
        <div className="flex items-center justify-between gap-3">
          <button
            onClick={onVolver}
            className="font-mono text-[10px] uppercase tracking-[0.2em] text-mut transition-colors hover:text-fg"
          >
            ← panel
          </button>
          <h1 className="font-mono text-xs font-semibold uppercase tracking-[0.2em] text-fg">
            grupos de dispositivos
          </h1>
          <button
            onClick={() => abrirForm(null)}
            className="border border-acc/50 bg-acc/10 px-3 py-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.15em] text-acc transition-colors hover:bg-acc/20"
          >
            <span className="ico">+</span> grupo
          </button>
        </div>
      </div>

      {error && (
        <p className="mb-3 tick border border-crit/40 bg-crit/10 p-3 font-mono text-xs text-crit">
          ▲ {error}
        </p>
      )}
      {aviso && (
        <p className="mb-3 tick border border-ok/40 bg-ok/10 p-3 font-mono text-xs text-ok">
          ✓ {aviso}
        </p>
      )}

      <div className="mb-3 flex flex-wrap gap-x-6 gap-y-1 font-mono text-xs text-mut">
        <span>grupos <span className="text-fg">{n}</span></span>
        <span>caídos <span className="text-crit">{nDown}</span></span>
        <span>degradados <span className="text-warn">{nDeg}</span></span>
      </div>

      {formulario}

      {grupos.length === 0 && (
        <div className="mt-4 border border-dashed border-edgehi p-8 text-center">
          <p className="font-mono text-xs uppercase tracking-[0.25em] text-mut">
            sector sin asignar
          </p>
          <p className="mt-2 text-sm text-dim">
            Crea el primer grupo con «+ grupo».
          </p>
        </div>
      )}

      <div className="divide-y divide-edge">
        {grupos.map((g) => {
          return (
            <button
              key={g.id}
              onClick={() => verGrupo(g.id)}
              className={`grid w-full grid-cols-[1fr_8rem_10rem] items-center gap-x-4 border-b border-edge bg-panel px-4 py-3 text-left transition-colors hover:bg-panel2/40`}
            >
              <div className="min-w-0">
                <span className="font-mono text-xs font-semibold text-fg truncate block">
                  {g.nombre}
                </span>
                {g.descripcion && (
                  <span className="font-mono text-[9px] text-mut truncate block">
                    {g.descripcion}
                  </span>
                )}
                <span className="font-mono text-[9px] text-mut mt-0.5 block">
                  {!g.activo && (
                    <span className="mr-1.5 text-warn uppercase tracking-[0.1em]">inactivo ·</span>
                  )}
                  {TIPOS_GRUPO.find((t) => t.value === g.tipo)?.label} ·
                  {REGLAS_ESTADO.find((r) => r.value === g.regla_estado)?.label}
                </span>
              </div>
              <span className={`w-24 border px-2 py-0.5 text-right font-mono text-[9px] font-medium tracking-[0.12em] ${BADGE[g.estado ?? "sin_datos"]}`}>
                {ESTADO_TXT[g.estado ?? "sin_datos"]}
              </span>
              <div className="text-right font-mono text-xs">
                <div className="text-fg">{g.n_miembros} miembros</div>
                {g.n_down > 0 ? (
                  <div className="text-crit">{g.n_down} caído(s)</div>
                ) : (
                  <div className="text-dim">sin caídas</div>
                )}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
