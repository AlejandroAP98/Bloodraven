import uuid
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.database import SesionLocal
from app.grupos_util import dispositivo_en_red, parse_cidr
from app.models import Dispositivo, Grupo, GrupoDispositivo, MuestraPing, Outage
from app.schemas import (
    EstadoGrupo,
    EstadoMiembro,
    GrupoIn,
    GrupoMiembroIn,
    GrupoMiembroOut,
    GrupoOut,
    dispositivo_out,
)

router = APIRouter(prefix="/api/grupos", tags=["grupos"])


async def get_db() -> AsyncSession:
    async with SesionLocal() as sesion:
        yield sesion


async def _obtener_grupo(db: AsyncSession, grupo_id: uuid.UUID) -> Grupo:
    g = await db.get(Grupo, grupo_id)
    if not g:
        raise HTTPException(404, "Grupo no encontrado")
    return g


def _estado_miembro_por_outage_y_ultima(
    outage_abierto: bool, ultima: MuestraPing | None
) -> str:
    """ok | degradado | down | sin_datos para un miembro a partir de su
    outage abierto y su última muestra de ping."""
    if outage_abierto:
        return "down"
    if ultima is None:
        return "sin_datos"
    if not ultima.ok:
        return "degradado"
    return "ok"


async def _tiene_ancestro_down(
    db: AsyncSession, device_id: uuid.UUID
) -> tuple[bool, str | None]:
    """Sube por la cadena de padres y verifica si algún ancestro tiene
    outage abierto. Devuelve (tiene_ancestro_down, nombre_del_ancestro)."""
    res_d = await db.execute(
        select(Dispositivo.padre_id).where(Dispositivo.id == device_id)
    )
    row_d = res_d.first()
    actual: uuid.UUID | None = row_d[0] if row_d is not None else None
    visitados: set[uuid.UUID] = {device_id}
    while actual is not None and actual not in visitados:
        visitados.add(actual)
        res = await db.execute(
            select(Dispositivo.padre_id, Dispositivo.nombre).where(
                Dispositivo.id == actual
            )
        )
        row = res.first()
        if row is None:
            break
        padre_id, nombre = row
        # verificar outage abierto de este ancestro (puede haber más de uno)
        res_o = await db.execute(
            select(Outage.id)
            .where(Outage.device_id == actual, Outage.fin.is_(None))
            .limit(1)
        )
        if res_o.scalar_one_or_none() is not None:
            return True, nombre
        actual = padre_id
    return False, None


def _estado_agregado(
    estados: list[str], regla: str, umbral_pct: int | None
) -> str:
    """ok | degradado | down | sin_acceso | sin_datos a partir de los
    estados de los miembros y la regla del grupo."""
    if not estados:
        return "sin_datos"
    n = len(estados)
    n_down = estados.count("down")
    n_deg = estados.count("degradado")
    n_sin_acc = estados.count("sin_acceso")
    n_sin = estados.count("sin_datos")

    if regla == "todos_down":
        down = n_down == n and n_down > 0
    elif regla == "porcentaje":
        if n == 0 or umbral_pct is None:
            down = False
        else:
            down = (100 * n_down) / n >= umbral_pct
    else:  # cualquiera_down
        down = n_down > 0

    if down:
        return "down"
    if n_deg > 0:
        return "degradado"
    if n_sin_acc > 0:
        return "sin_acceso"
    if n_sin == n:
        return "sin_datos"
    return "ok"


def _validar_cidr(data: GrupoIn) -> str | None:
    """Valida el CIDR según el tipo de grupo y devuelve el CIDR normalizado."""
    cidr = (data.cidr or "").strip()
    if data.tipo in ("lan_dinamica", "hibrido"):
        if not cidr:
            raise HTTPException(
                400,
                "El CIDR es obligatorio para grupos LAN dinámica o híbridos (ej. 192.168.10.0/24)",
            )
        red = parse_cidr(cidr)
        if red is None:
            raise HTTPException(
                400, "CIDR inválido (ej. 192.168.10.0/24)"
            )
        return str(red)
    if cidr:
        red = parse_cidr(cidr)
        if red is None:
            raise HTTPException(
                400, "CIDR inválido (ej. 192.168.10.0/24)"
            )
        return str(red)
    return None


async def _miembros_grupo(
    db: AsyncSession, g: Grupo
) -> list[tuple[Dispositivo, str]]:
    """Devuelve los miembros efectivos del grupo como (dispositivo, origen),
    donde origen es "manual" o "cidr"."""
    res_m = await db.execute(
        select(GrupoDispositivo).where(GrupoDispositivo.grupo_id == g.id)
    )
    membresias = res_m.scalars().all()
    manual_ids = {str(m.device_id) for m in membresias}

    if g.tipo == "manual":
        if not manual_ids:
            return []
        res_d = await db.execute(
            select(Dispositivo)
            .where(Dispositivo.id.in_([m.device_id for m in membresias]))
            .order_by(Dispositivo.nombre)
        )
        return [(d, "manual") for d in res_d.scalars().all()]

    red = parse_cidr(g.cidr)
    res_d = await db.execute(select(Dispositivo).order_by(Dispositivo.nombre))
    salida: list[tuple[Dispositivo, str]] = []
    for d in res_d.scalars().all():
        en_red = dispositivo_en_red(d, red)
        if g.tipo == "lan_dinamica":
            if en_red:
                salida.append((d, "cidr"))
        else:  # hibrido: CIDR + manuales
            if en_red:
                salida.append((d, "cidr"))
            elif str(d.id) in manual_ids:
                salida.append((d, "manual"))
    return salida


async def _calcular_estado_grupo(
    db: AsyncSession, g: Grupo
) -> tuple[str, int, int, int, int, int, list[dict]]:
    """Devuelve (estado, n_total, n_ok, n_degradado, n_down, n_sin_acceso,
    miembros_info)."""
    miembros = await _miembros_grupo(db, g)

    if not miembros:
        return "sin_datos", 0, 0, 0, 0, 0, []

    estados: list[str] = []
    n_ok = n_deg = n_down = n_sin = n_sin_acc = 0
    miembros_info: list[dict] = []

    for d, origen in miembros:
        # ¿tiene algún ancestro (padre, abuelo…) con outage abierto?
        ancestro_down, nombre_ancestro = await _tiene_ancestro_down(db, d.id)
        if ancestro_down:
            est = "sin_acceso"
            estados.append(est)
            n_sin_acc += 1
            miembros_info.append(
                {
                    "grupo_id": str(g.id),
                    "device_id": str(d.id),
                    "agregado_en": None,
                    "agregado_por": None,
                    "dispositivo": dispositivo_out(d),
                    "estado": est,
                    "depende_de": nombre_ancestro,
                    "origen": origen,
                }
            )
            continue

        # outage abierto propio (puede haber más de uno)
        res_o = await db.execute(
            select(Outage.id)
            .where(Outage.device_id == d.id, Outage.fin.is_(None))
            .limit(1)
        )
        outage_abierto = res_o.scalar_one_or_none() is not None

        # última muestra de ping
        res_p = await db.execute(
            select(MuestraPing)
            .where(MuestraPing.device_id == d.id)
            .order_by(MuestraPing.ts.desc())
            .limit(1)
        )
        ultima = res_p.scalar_one_or_none()

        est = _estado_miembro_por_outage_y_ultima(outage_abierto, ultima)
        estados.append(est)
        if est == "ok":
            n_ok += 1
        elif est == "degradado":
            n_deg += 1
        elif est == "down":
            n_down += 1
        else:
            n_sin += 1

        miembros_info.append(
            {
                "grupo_id": str(g.id),
                "device_id": str(d.id),
                "agregado_en": None,
                "agregado_por": None,
                "dispositivo": dispositivo_out(d),
                "estado": est,
                "origen": origen,
            }
        )

    estado = _estado_agregado(estados, g.regla_estado, g.umbral_pct)
    return (
        estado,
        len(estados),
        n_ok,
        n_deg,
        n_down,
        n_sin_acc,
        miembros_info,
    )


def _grupo_out(
    g: Grupo,
    n_miembros: int = 0,
    n_down: int = 0,
    estado: str | None = None,
) -> GrupoOut:
    return GrupoOut(
        id=str(g.id),
        nombre=g.nombre,
        descripcion=g.descripcion,
        tipo=g.tipo,
        cidr=g.cidr,
        regla_estado=g.regla_estado,
        umbral_pct=g.umbral_pct,
        activo=g.activo,
        creado_en=g.creado_en,
        n_miembros=n_miembros,
        n_down=n_down,
        estado=estado,
    )


# ------------------------------------------------------------------ CRUD


@router.get("", response_model=list[GrupoOut])
async def listar(db: AsyncSession = Depends(get_db)) -> list[GrupoOut]:
    # Se listan también los grupos inactivos para poder editarlos o reactivarlos.
    res = await db.execute(select(Grupo).order_by(Grupo.nombre))
    grupos = res.scalars().all()
    out: list[GrupoOut] = []
    for g in grupos:
        (
            estado,
            n_total,
            _ok,
            _deg,
            n_down,
            _sin_acc,
            _miembros,
        ) = await _calcular_estado_grupo(db, g)
        out.append(_grupo_out(g, n_total, n_down, estado))
    return out


@router.post("", response_model=GrupoOut, status_code=201)
async def crear(
    data: GrupoIn, db: AsyncSession = Depends(get_db)
) -> GrupoOut:
    res = await db.execute(select(Grupo).where(Grupo.nombre == data.nombre))
    if res.scalar_one_or_none():
        raise HTTPException(409, "Ya existe un grupo con ese nombre")
    datos = data.model_dump()
    datos["cidr"] = _validar_cidr(data)
    g = Grupo(**datos)
    db.add(g)
    await db.commit()
    await db.refresh(g)
    (
        estado,
        n_total,
        _ok,
        _deg,
        n_down,
        _sin_acc,
        _miembros,
    ) = await _calcular_estado_grupo(db, g)
    return _grupo_out(g, n_total, n_down, estado)


@router.get("/{grupo_id}", response_model=dict)
async def obtener(
    grupo_id: uuid.UUID, db: AsyncSession = Depends(get_db)
) -> dict:
    g = await _obtener_grupo(db, grupo_id)
    (
        estado,
        n_total,
        n_ok,
        n_deg,
        n_down,
        n_sin_acc,
        miembros,
    ) = await _calcular_estado_grupo(db, g)
    return {
        "grupo": _grupo_out(g, n_total, n_down, estado),
        "estado_agregado": {
            "grupo_id": str(g.id),
            "nombre": g.nombre,
            "estado": estado,
            "n_total": n_total,
            "n_ok": n_ok,
            "n_degradado": n_deg,
            "n_down": n_down,
            "n_sin_acceso": n_sin_acc,
            "n_sin_datos": n_total - n_ok - n_deg - n_down - n_sin_acc,
            "regla_estado": g.regla_estado,
            "umbral_pct": g.umbral_pct,
            "miembros": [
                {
                    "device_id": str(mi["device_id"]),
                    "nombre": mi["dispositivo"].nombre if mi["dispositivo"] else "",
                    "host": mi["dispositivo"].host if mi["dispositivo"] else "",
                    "estado": mi["estado"],
                    "depende_de": mi.get("depende_de"),
                    "origen": mi.get("origen"),
                }
                for mi in miembros
            ],
        },
    }


@router.put("/{grupo_id}", response_model=GrupoOut)
async def actualizar(
    grupo_id: uuid.UUID,
    data: GrupoIn,
    db: AsyncSession = Depends(get_db),
) -> GrupoOut:
    g = await _obtener_grupo(db, grupo_id)
    res = await db.execute(
        select(Grupo).where(Grupo.nombre == data.nombre, Grupo.id != grupo_id)
    )
    if res.scalar_one_or_none():
        raise HTTPException(409, "Ya existe un grupo con ese nombre")
    datos = data.model_dump()
    datos["cidr"] = _validar_cidr(data)
    for campo, valor in datos.items():
        setattr(g, campo, valor)
    await db.commit()
    await db.refresh(g)
    (
        estado,
        n_total,
        _ok,
        _deg,
        n_down,
        _sin_acc,
        _miembros,
    ) = await _calcular_estado_grupo(db, g)
    return _grupo_out(g, n_total, n_down, estado)


@router.delete("/{grupo_id}", status_code=204)
async def eliminar(
    grupo_id: uuid.UUID, db: AsyncSession = Depends(get_db)
) -> None:
    g = await _obtener_grupo(db, grupo_id)
    await db.delete(g)
    await db.commit()


# -------------------------------------------------------------- miembros


@router.post("/{grupo_id}/miembros", response_model=GrupoMiembroOut, status_code=201)
async def agregar_miembro(
    grupo_id: uuid.UUID,
    data: GrupoMiembroIn,
    db: AsyncSession = Depends(get_db),
) -> GrupoMiembroOut:
    g = await _obtener_grupo(db, grupo_id)
    if g.tipo == "lan_dinamica":
        raise HTTPException(
            409,
            "Los grupos LAN dinámica se llenan automáticamente según su CIDR",
        )
    try:
        device_id = uuid.UUID(data.device_id)
    except (ValueError, AttributeError):
        raise HTTPException(400, "device_id inválido")
    d = await db.get(Dispositivo, device_id)
    if not d:
        raise HTTPException(404, "Dispositivo no encontrado")
    existe = await db.execute(
        select(GrupoDispositivo).where(
            GrupoDispositivo.grupo_id == g.id,
            GrupoDispositivo.device_id == device_id,
        )
    )
    if existe.scalar_one_or_none():
        raise HTTPException(409, "El dispositivo ya es miembro del grupo")
    md = GrupoDispositivo(
        grupo_id=g.id,
        device_id=device_id,
        agregado_en=datetime.now(timezone.utc),
    )
    db.add(md)
    await db.commit()
    await db.refresh(md)
    return GrupoMiembroOut(
        grupo_id=str(md.grupo_id),
        device_id=str(md.device_id),
        agregado_en=md.agregado_en,
        agregado_por=md.agregado_por,
        dispositivo=dispositivo_out(d),
    )


@router.delete("/{grupo_id}/miembros/{device_id}", status_code=204)
async def quitar_miembro(
    grupo_id: uuid.UUID, device_id: uuid.UUID, db: AsyncSession = Depends(get_db)
) -> None:
    await _obtener_grupo(db, grupo_id)
    res = await db.execute(
        delete(GrupoDispositivo).where(
            GrupoDispositivo.grupo_id == grupo_id,
            GrupoDispositivo.device_id == device_id,
        )
    )
    if res.rowcount == 0:
        raise HTTPException(404, "El dispositivo no es miembro de este grupo")
    await db.commit()


# -------------------------------------------------------------- acciones


@router.post("/{grupo_id}/silencio")
async def silenciar_grupo(
    grupo_id: uuid.UUID,
    horas: int,
    db: AsyncSession = Depends(get_db),
) -> dict:
    """Pone en silencio a todos los miembros activos del grupo."""
    g = await _obtener_grupo(db, grupo_id)
    if horas < 0 or horas > 720:
        raise HTTPException(400, "horas debe estar entre 0 y 720")
    miembros = await _miembros_grupo(db, g)
    ahora = datetime.now(timezone.utc)
    hasta = None if horas <= 0 else ahora + timedelta(hours=horas)
    n = 0
    for d, _origen in miembros:
        if d.activo:
            d.silencio_hasta = hasta
            n += 1
    await db.commit()
    return {"silenciados": n, "silencio_hasta": hasta.isoformat() if hasta else None}


@router.get("/{grupo_id}/estado", response_model=EstadoGrupo)
async def estado(
    grupo_id: uuid.UUID, db: AsyncSession = Depends(get_db)
) -> EstadoGrupo:
    g = await _obtener_grupo(db, grupo_id)
    (
        estado,
        n_total,
        n_ok,
        n_deg,
        n_down,
        n_sin_acc,
        miembros,
    ) = await _calcular_estado_grupo(db, g)
    return EstadoGrupo(
        grupo_id=str(g.id),
        nombre=g.nombre,
        estado=estado,
        n_total=n_total,
        n_ok=n_ok,
        n_degradado=n_deg,
        n_down=n_down,
        n_sin_acceso=n_sin_acc,
        n_sin_datos=n_total - n_ok - n_deg - n_down - n_sin_acc,
        regla_estado=g.regla_estado,
        umbral_pct=g.umbral_pct,
        miembros=[
            EstadoMiembro(
                device_id=str(mi["device_id"]),
                nombre=mi["dispositivo"].nombre if mi["dispositivo"] else "",
                host=mi["dispositivo"].host if mi["dispositivo"] else "",
                estado=mi["estado"],
                depende_de=mi.get("depende_de"),
                origen=mi.get("origen"),
            )
            for mi in miembros
        ],
    )
