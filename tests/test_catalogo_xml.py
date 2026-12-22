import unittest

from app.workers.catalogo_xml import parsear_catalogo_gmpred, reconciliar_catalogo


XML_EJEMPLO = b"""<?xml version="1.0" encoding="utf-8"?>
<catalogo version="1" generado="2026-12-18T12:00:00.000Z">
  <equipo ip="10.0.0.1" nombre="Router Cruces" rol="router/agregador" notas="Torre norte" />
  <equipo ip="10.0.0.2" nombre="Radio Nueva" rol="radio/antena" notas="" />
  <equipo ip="10.0.0.3" nombre="Switch Cambiado" rol="switch" notas="nueva nota" />
  <equipo ip="10.0.0.3" nombre="Duplicado" rol="switch" notas="" />
  <equipo ip="10.0.0.999" nombre="IP mala" rol="switch" notas="" />
  <equipo ip="10.0.0.4" nombre="" rol="switch" notas="" />
  <equipo ip="10.0.0.5" nombre="Rol malo" rol="inventado" notas="" />
</catalogo>
"""


class TestParsearCatalogoGmpRed(unittest.TestCase):
    def test_parsea_validos_y_reporta_invalidos(self):
        lote = parsear_catalogo_gmpred(XML_EJEMPLO)
        self.assertEqual(lote["n_xml"], 7)
        self.assertEqual(
            lote["equipos"],
            [
                {
                    "ip": "10.0.0.1",
                    "nombre": "Router Cruces",
                    "rol": "router/agregador",
                    "notas": "Torre norte",
                },
                {
                    "ip": "10.0.0.2",
                    "nombre": "Radio Nueva",
                    "rol": "radio/antena",
                    "notas": None,
                },
                {
                    "ip": "10.0.0.3",
                    "nombre": "Switch Cambiado",
                    "rol": "switch",
                    "notas": "nueva nota",
                },
            ],
        )
        self.assertEqual(lote["duplicados"], 1)
        self.assertEqual(len(lote["invalidos"]), 3)
        motivos = " | ".join(i["motivo"] for i in lote["invalidos"])
        self.assertIn("IP inválida", motivos)
        self.assertIn("Falta el nombre", motivos)
        self.assertIn("Rol desconocido", motivos)

    def test_normaliza_ipv6_y_recorta_campos(self):
        nombre_largo = "N" * 150
        notas_largas = "x" * 300
        xml = (
            '<?xml version="1.0"?><catalogo>'
            f'<equipo ip="2001:0db8::1" nombre="{nombre_largo}" rol="servidor" notas="{notas_largas}" />'
            "</catalogo>"
        ).encode()
        lote = parsear_catalogo_gmpred(xml)
        eq = lote["equipos"][0]
        self.assertEqual(eq["ip"], "2001:db8::1")
        self.assertEqual(len(eq["nombre"]), 100)
        self.assertEqual(len(eq["notas"]), 255)

    def test_rechaza_xml_invalido_o_raiz_incorrecta(self):
        with self.assertRaises(ValueError):
            parsear_catalogo_gmpred(b"<catalogo><equipo")
        with self.assertRaises(ValueError):
            parsear_catalogo_gmpred(b"<otra><equipo ip='10.0.0.1'/></otra>")
        with self.assertRaises(ValueError):
            parsear_catalogo_gmpred(b"")


class TestReconciliarCatalogo(unittest.TestCase):
    def test_clasifica_nuevos_modificados_sin_cambios_y_ausentes(self):
        equipos = [
            {
                "ip": "10.0.0.1",
                "nombre": "Router Cruces",
                "rol": "router/agregador",
                "notas": "Torre norte",
            },
            {
                "ip": "10.0.0.2",
                "nombre": "Radio Nueva",
                "rol": "radio/antena",
                "notas": None,
            },
            {
                "ip": "10.0.0.3",
                "nombre": "Switch Cambiado",
                "rol": "switch",
                "notas": "nueva nota",
            },
        ]
        existentes = {
            "10.0.0.1": {
                "nombre": "Router Cruces",
                "rol": "router/agregador",
                "notas": "Torre norte",
            },
            "10.0.0.3": {
                "nombre": "Switch Viejo",
                "rol": "switch",
                "notas": "nota vieja",
            },
            "10.0.0.9": {
                "nombre": "Solo Bloodraven",
                "rol": "otro",
                "notas": None,
            },
        }
        recon = reconciliar_catalogo(equipos, existentes)
        self.assertEqual(len(recon["nuevos"]), 1)
        self.assertEqual(recon["nuevos"][0]["ip"], "10.0.0.2")
        self.assertEqual(recon["sin_cambios"], 1)
        self.assertEqual(len(recon["modificados"]), 1)
        mod = recon["modificados"][0]
        self.assertEqual(mod["ip"], "10.0.0.3")
        self.assertEqual(
            mod["cambios"],
            {
                "nombre": {"anterior": "Switch Viejo", "nuevo": "Switch Cambiado"},
                "notas": {"anterior": "nota vieja", "nuevo": "nueva nota"},
            },
        )
        self.assertEqual(
            recon["solo_en_bloodraven"],
            [{"ip": "10.0.0.9", "nombre": "Solo Bloodraven", "rol": "otro"}],
        )

    def test_notas_nulas_y_vacias_equivalentes(self):
        equipos = [
            {
                "ip": "10.0.0.1",
                "nombre": "Router",
                "rol": "otro",
                "notas": None,
            }
        ]
        existentes = {
            "10.0.0.1": {"nombre": "Router", "rol": "otro", "notas": ""}
        }
        recon = reconciliar_catalogo(equipos, existentes)
        self.assertEqual(recon["modificados"], [])
        self.assertEqual(recon["sin_cambios"], 1)


if __name__ == "__main__":
    unittest.main()
