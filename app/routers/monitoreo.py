from fastapi import APIRouter, status

from app.workers.probes import reiniciar_todos_dispositivos

router = APIRouter(prefix="/api/monitoreo", tags=["monitoreo"])


@router.post("/reiniciar-todos", status_code=status.HTTP_204_NO_CONTENT)
async def reiniciar_todos() -> None:
    """Reinicia la supervisión en memoria de todos los dispositivos y cierra
    los outages abiertos en la base de datos."""
    await reiniciar_todos_dispositivos()
