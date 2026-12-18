import ipaddress
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.database import SesionLocal
from app.grupos_util import dispositivo_en_red, parse_cidr
from app.models import (
    AggDia,
    AggHora,
    AggMin,
    CambioRuta,
    Dispositivo,
    Grupo,
    GrupoDispositivo,
    HopSample,
    MuestraPing,
    Outage,
    ReglaAlerta,
    TopoAristaGuardada,
    TopoNodoGuardado,
)
from app.schemas import DispositivoIn, DispositivoOut, ReglaIn, SilencioIn, TopologiaIn, dispositivo_out
from app.workers.probes import notificar_cambio, reiniciar_estado_device

router = APIRouter(prefix="/api/devices", tags=["dispositivos"])


async def get_db() -> AsyncSession:
    async with SesionLocal() as sesion:
        yield sesion


async def _grupos_efectivos(
    db: AsyncSession, dispositivos: list[Dispositivo]
) -> dict[str, tuple[str, str]]:
    """Resuelve el grupo efectivo de cada dispositivo: primero membresías
    manuales explícitas, luego coincidencias por CIDR (LAN dinámica/híbrida)."""
    res_g = await db.execute(
        select(Grupo).where(Grupo.activo == True).order_by(Grupo.nombre)  # noqa: E712
    )
    grupos = res_g.scalars().all()
    res_m = await db.execute(
        select(GrupoDispositivo.device_id, GrupoDispositivo.grupo_id).join(
            Grupo, Grupo.id == GrupoDispositivo.grupo_id
        )
    )
    manual_por_device: dict[str, set[str]] = {}
    for device_id, grupo_id in res_m.all():
        manual_por_device.setdefault(str(device_id), set()).add(str(grupo_id))

    redes = {
        str(g.id): parse_cidr(g.cidr)
        for g in grupos
        if g.tipo in ("lan_dinamica", "hibrido")
    }
    resultado: dict[str, tuple[str, str]] = {}
    for d in dispositivos:
        did = str(d.id)
        manual_gids = manual_por_device.get(did, set())
        # 1) membresía manual explícita (los grupos puramente dinámicos la ignoran)
        for g in grupos:
            if g.tipo in ("manual", "hibrido") and str(g.id) in manual_gids:
                resultado[did] = (str(g.id), g.nombre)
                break
        if did in resultado:
            continue
        # 2) coincidencia automática por CIDR
        for g in grupos:
            if g.tipo in ("lan_dinamica", "hibrido") and dispositivo_en_red(
                d, redes.get(str(g.id))
            ):
                resultado[did] = (str(g.id), g.nombre)
                break
    return resultado


@router.get("", response_model=list[DispositivoOut])
async def listar(db: AsyncSession = Depends(get_db)) -> list[DispositivoOut]:
    res = await db.execute(
        select(Dispositivo)
        .options(selectinload(Dispositivo.padre))
        .order_by(Dispositivo.nombre)
    )
    dispositivos = list(res.scalars().all())
    grupos_por_device = await _grupos_efectivos(db, dispositivos)
    return [
        dispositivo_out(
            d,
            padre_nombre=d.padre.nombre if d.padre else None,
            grupo_id=grupos_por_device.get(str(d.id), (None, None))[0],
            grupo_nombre=grupos_por_device.get(str(d.id), (None, None))[1],
        )
        for d in dispositivos
    ]


async def _verificar_no_ciclo(
    db: AsyncSession, device_id: uuid.UUID, nuevo_padre_id: uuid.UUID | None
) -> None:
    """Evita que un dispositivo sea su propio ancestro (ciclo en la jerarquía)."""
    if nuevo_padre_id is None:
        return
    if nuevo_padre_id == device_id:
        raise HTTPException(409, "Un dispositivo no puede ser su propio padre")
    actual = nuevo_padre_id
    visitados: set[uuid.UUID] = set()
    while actual is not None and actual not in visitados:
        visitados.add(actual)
        res = await db.execute(select(Dispositivo.padre_id).where(Dispositivo.id == actual))
        row = res.first()
        if row is None:
            break
        actual = row[0]
        if actual == device_id:
            raise HTTPException(409, "Elegir ese padre crearía un ciclo en la jerarquía")


@router.post("", response_model=DispositivoOut, status_code=201)
async def crear(
    data: DispositivoIn, db: AsyncSession = Depends(get_db)
) -> DispositivoOut:
    res = await db.execute(
        select(Dispositivo).where(Dispositivo.nombre == data.nombre)
    )
    if res.scalar_one_or_none():
        raise HTTPException(409, "Ya existe un dispositivo con ese nombre")
    d = Dispositivo(**data.model_dump())
    db.add(d)
    await db.flush()
    await _verificar_no_ciclo(db, d.id, d.padre_id)
    await db.commit()
    await db.refresh(d)
    await notificar_cambio()
    return dispositivo_out(d)


@router.get("/{device_id}", response_model=DispositivoOut)
async def obtener(
    device_id: uuid.UUID, db: AsyncSession = Depends(get_db)
) -> DispositivoOut:
    res = await db.execute(
        select(Dispositivo)
        .options(selectinload(Dispositivo.padre))
        .where(Dispositivo.id == device_id)
    )
    d = res.scalar_one_or_none()
    if not d:
        raise HTTPException(404, "Dispositivo no encontrado")
    grupos_por_device = await _grupos_efectivos(db, [d])
    grupo_id, grupo_nombre = grupos_por_device.get(str(d.id), (None, None))
    return dispositivo_out(
        d,
        padre_nombre=d.padre.nombre if d.padre else None,
        grupo_id=grupo_id,
        grupo_nombre=grupo_nombre,
    )


@router.put("/{device_id}", response_model=DispositivoOut)
async def actualizar(
    device_id: uuid.UUID,
    data: DispositivoIn,
    db: AsyncSession = Depends(get_db),
) -> DispositivoOut:
    d = await db.get(Dispositivo, device_id)
    if not d:
        raise HTTPException(404, "Dispositivo no encontrado")
    res = await db.execute(
        select(Dispositivo).where(
            Dispositivo.nombre == data.nombre, Dispositivo.id != device_id
        )
    )
    if res.scalar_one_or_none():
        raise HTTPException(409, "Ya existe un dispositivo con ese nombre")
    host_cambio = d.host != data.host
    for campo, valor in data.model_dump().items():
        setattr(d, campo, valor)
    await _verificar_no_ciclo(db, device_id, d.padre_id)
    if host_cambio:
        await cerrar_outages_abiertos(db, device_id)
    await db.commit()
    await db.refresh(d)
    await notificar_cambio()
    return dispositivo_out(d)


async def cerrar_outages_abiertos(db: AsyncSession, device_id: uuid.UUID) -> None:
    await db.execute(
        update(Outage)
        .where(Outage.device_id == device_id, Outage.fin.is_(None))
        .values(fin=func.now())
    )


@router.delete("/{device_id}", status_code=204)
async def eliminar(
    device_id: uuid.UUID, db: AsyncSession = Depends(get_db)
) -> None:
    d = await db.get(Dispositivo, device_id)
    if not d:
        raise HTTPException(404, "Dispositivo no encontrado")
    await db.execute(delete(Outage).where(Outage.device_id == device_id))
    await db.delete(d)
    await db.commit()
    await notificar_cambio()


@router.post("/{device_id}/reiniciar", status_code=204)
async def reiniciar_historial(
    device_id: uuid.UUID, db: AsyncSession = Depends(get_db)
) -> None:
    """Borra muestras, hops, outages, cambios de ruta y agregados del dispositivo,
    reinicia su estado en memoria y retoma la supervisión desde cero."""
    await _obtener(db, device_id)
    for modelo in (MuestraPing, HopSample, Outage, CambioRuta, AggMin, AggHora, AggDia):
        await db.execute(delete(modelo).where(modelo.device_id == device_id))
    await db.commit()
    await reiniciar_estado_device(str(device_id))


@router.get("/{device_id}/reglas")
async def listar_reglas(
    device_id: uuid.UUID, db: AsyncSession = Depends(get_db)
) -> list[dict]:
    await _obtener(db, device_id)
    res = await db.execute(
        select(ReglaAlerta).where(ReglaAlerta.device_id == device_id).order_by(ReglaAlerta.tipo)
    )
    return [
        {
            "id": str(r.id),
            "tipo": r.tipo,
            "umbral": r.umbral,
            "ventana_min": r.ventana_min,
            "activo": r.activo,
        }
        for r in res.scalars().all()
    ]


@router.put("/{device_id}/reglas")
async def guardar_reglas(
    device_id: uuid.UUID,
    reglas: list[ReglaIn],
    db: AsyncSession = Depends(get_db),
) -> list[dict]:
    """Reemplazo completo de las reglas del dispositivo (una por tipo)."""
    await _obtener(db, device_id)
    await db.execute(delete(ReglaAlerta).where(ReglaAlerta.device_id == device_id))
    for r in reglas:
        db.add(ReglaAlerta(device_id=device_id, **r.model_dump()))
    await db.commit()
    await notificar_cambio()
    return await listar_reglas(device_id, db)


@router.post("/{device_id}/silencio")
async def silenciar(
    device_id: uuid.UUID, data: SilencioIn, db: AsyncSession = Depends(get_db)
) -> DispositivoOut:
    d = await _obtener(db, device_id)
    if data.horas <= 0:
        d.silencio_hasta = None
    else:
        d.silencio_hasta = datetime.now(timezone.utc) + timedelta(hours=data.horas)
    await db.commit()
    await db.refresh(d)
    await notificar_cambio()
    return dispositivo_out(d)


@router.put("/{device_id}/topologia")
async def cambiar_topologia(
    device_id: uuid.UUID, data: TopologiaIn, db: AsyncSession = Depends(get_db)
) -> DispositivoOut:
    """Marca (o desmarca) el dispositivo como alimentador de la topología
    general. Al incluirlo, su nodo queda REGISTRADO de forma permanente en el
    grafo (nombre, host, alta): sigue en el mapa aunque deje de observarse,
    se desmarque o luego sea eliminado del monitoreo."""
    d = await _obtener(db, device_id)
    d.en_topologia = data.incluir
    if data.incluir:
        try:
            ip_dev = str(ipaddress.ip_address((d.host or "").strip())).lower()
        except ValueError:
            ip_dev = None  # host por nombre: el nodo llega cuando el traceroute lo aviste
        if ip_dev:
            res = await db.execute(
                select(TopoNodoGuardado).where(TopoNodoGuardado.ip == ip_dev)
            )
            g = res.scalar_one_or_none()
            if g is None:
                db.add(
                    TopoNodoGuardado(
                        ip=ip_dev,
                        nombre=d.nombre,
                        host=d.host,
                        device_id=d.id,
                        dispositivos=[str(d.id)],
                    )
                )
            elif not g.device_id:
                # ya era una ip avistada por hops: se le da identidad de dispositivo
                g.device_id = d.id
                g.host = d.host
                g.dispositivos = sorted(set(g.dispositivos) | {str(d.id)})
    await db.commit()
    await db.refresh(d)
    await notificar_cambio()
    return dispositivo_out(d)


@router.delete("/{device_id}/topologia", status_code=204)
async def quitar_topologia(
    device_id: uuid.UUID, db: AsyncSession = Depends(get_db)
) -> None:
    """Quita del mapa persistido el nodo del dispositivo (y los enlaces que
    toca su ip). Solo acción manual: la persistencia no lo retira nunca."""
    d = await _obtener(db, device_id)
    d.en_topologia = False
    res = await db.execute(select(TopoNodoGuardado).where(TopoNodoGuardado.device_id == d.id))
    g = res.scalar_one_or_none()
    if g:
        await db.execute(delete(TopoAristaGuardada).where(TopoAristaGuardada.de == g.ip))
        await db.execute(delete(TopoAristaGuardada).where(TopoAristaGuardada.a == g.ip))
        await db.delete(g)
    await db.commit()
    await notificar_cambio()


async def _obtener(db: AsyncSession, device_id: uuid.UUID) -> Dispositivo:
    d = await db.get(Dispositivo, device_id)
    if not d:
        raise HTTPException(404, "Dispositivo no encontrado")
    return d
