"""Utilidades para resolver la pertenencia a grupos según su tipo.

- manual: solo los miembros agregados a mano (tabla grupo_dispositivos).
- lan_dinamica: dispositivos cuyo host (IP) cae dentro del CIDR del grupo.
- hibrido: unión de los miembros por CIDR y los agregados a mano.
"""

import ipaddress

from app.models import Dispositivo


def parse_cidr(cidr: str | None):
    """Devuelve la red ipaddress o None si el CIDR falta o es inválido."""
    if not cidr or not cidr.strip():
        return None
    try:
        return ipaddress.ip_network(cidr.strip(), strict=False)
    except ValueError:
        return None


def host_en_red(host: str | None, red) -> bool:
    """True si host es una IP válida dentro de la red."""
    if red is None or not host:
        return False
    try:
        ip = ipaddress.ip_address(host.strip())
    except ValueError:
        return False
    if ip.version != red.version:
        return False
    try:
        return ip in red
    except TypeError:
        return False


def dispositivo_en_red(d: Dispositivo, red) -> bool:
    return host_en_red(d.host, red)
