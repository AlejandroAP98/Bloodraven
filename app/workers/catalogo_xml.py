"""Importador del XML de catálogo exportado por GmpRed.

Formato esperado::

    <?xml version="1.0" encoding="utf-8"?>
    <catalogo version="1" generado="...">
      <equipo ip="10.0.0.1" nombre="Router Cruces" rol="router/agregador" notas="..." />
    </catalogo>

La reconciliación es por IP: los equipos nuevos se crean, los existentes solo
cambian si nombre/rol/notas difieren. Los equipos ausentes del XML no se
eliminan (se reportan como «solo en Bloodraven»).
"""

from __future__ import annotations

import ipaddress
import xml.etree.ElementTree as ET
from typing import Any

from app.schemas import ROLES_RED

MAX_BODY = 50 * 1024 * 1024
MAX_DETALLE = 500


def normalizar_ip(valor: str) -> str | None:
    try:
        return str(ipaddress.ip_address(valor.strip()))
    except ValueError:
        return None


def parsear_catalogo_gmpred(data: bytes) -> dict[str, Any]:
    """Parsea y valida el XML de GmpRed sin tocar la base de datos."""
    if not data or not data.strip():
        raise ValueError("El XML está vacío")
    try:
        root = ET.fromstring(data)
    except ET.ParseError as exc:
        raise ValueError(f"XML inválido: {exc}") from exc
    if root.tag != "catalogo":
        raise ValueError(
            "El XML no es un catálogo de GmpRed (se esperaba <catalogo>)"
        )

    equipos: list[dict[str, Any]] = []
    invalidos: list[dict[str, Any]] = []
    vistos: set[str] = set()
    duplicados = 0
    n_xml = 0

    for idx, elem in enumerate(root.findall("equipo"), start=1):
        n_xml += 1
        ip_cruda = (elem.get("ip") or "").strip()
        ip = normalizar_ip(ip_cruda)
        if not ip:
            invalidos.append(
                {"fila": idx, "ip": ip_cruda, "motivo": "IP inválida"}
            )
            continue
        if ip in vistos:
            duplicados += 1
            continue

        nombre = (elem.get("nombre") or "").strip()
        if not nombre:
            invalidos.append(
                {"fila": idx, "ip": ip, "motivo": "Falta el nombre"}
            )
            continue

        rol = (elem.get("rol") or "").strip()
        if rol not in ROLES_RED:
            invalidos.append(
                {
                    "fila": idx,
                    "ip": ip,
                    "motivo": f"Rol desconocido: {rol or '(vacío)'}",
                }
            )
            continue

        notas = (elem.get("notas") or "").strip()
        notas = notas[:255] or None
        vistos.add(ip)
        equipos.append(
            {
                "ip": ip,
                "nombre": nombre[:100],
                "rol": rol,
                "notas": notas,
            }
        )

    return {
        "equipos": equipos,
        "n_xml": n_xml,
        "invalidos": invalidos,
        "duplicados": duplicados,
    }


def _notas_existentes(valor: Any) -> str | None:
    if not isinstance(valor, str):
        return None
    texto = valor.strip()[:255]
    return texto or None


def reconciliar_catalogo(
    equipos: list[dict[str, Any]],
    existentes: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Compara por IP los equipos del XML contra el catálogo local.

    ``existentes`` mapea ip -> {nombre, rol, notas}. No modifica nada.
    """
    nuevos: list[dict[str, Any]] = []
    modificados: list[dict[str, Any]] = []
    sin_cambios = 0
    presentes: set[str] = set()

    for eq in equipos:
        ip = eq["ip"]
        presentes.add(ip)
        actual = existentes.get(ip)
        if not actual:
            nuevos.append(eq)
            continue

        cambios: dict[str, dict[str, Any]] = {}
        for campo in ("nombre", "rol", "notas"):
            anterior = actual.get(campo)
            if campo == "notas":
                anterior = _notas_existentes(anterior)
            else:
                anterior = (anterior or "").strip() or None
            nuevo = eq.get(campo)
            if anterior != nuevo:
                cambios[campo] = {"anterior": anterior, "nuevo": nuevo}

        if cambios:
            modificados.append(
                {"ip": ip, "nombre": eq["nombre"], "cambios": cambios}
            )
        else:
            sin_cambios += 1

    solo_en_bloodraven = [
        {
            "ip": ip,
            "nombre": datos.get("nombre"),
            "rol": datos.get("rol"),
        }
        for ip, datos in sorted(existentes.items())
        if ip not in presentes
    ]

    return {
        "nuevos": nuevos,
        "modificados": modificados,
        "sin_cambios": sin_cambios,
        "solo_en_bloodraven": solo_en_bloodraven,
    }
