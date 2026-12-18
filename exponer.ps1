# Bloodraven - exponer el servidor en LAN (opcional, decision explicita)
#
# Uso:
#   .\exponer.ps1                                     # interactivo
#   .\exponer.ps1 -Subredes "10.200.200.0/28"         # exponer con lista inicial
#   .\exponer.ps1 -Permitir "10.200.5.20,10.200.5.0/24"  # AGREGAR orígenes
#   .\exponer.ps1 -Revocar "10.200.5.20"              # QUITAR orígenes
#   .\exponer.ps1 -Lista                              # ver los permitidos
#   .\exponer.ps1 -Quitar                             # rollback (regla + HOST)
#
# Modelo: la regla de firewall "Bloodraven LAN" es una lista de orígenes
# autorizados que este script administra. Sin regla, el firewall bloquea el
# puerto entrante para todos (default de Windows); con regla, solo entran los
# orígenes de la lista. IPs sueltas y rangos CIDR son válidos por igual.
#
# La regla deja pasar la conexión SOLO SI LLEGA: la alcanzabilidad depende del
# ruteo. Para probarla desde el equipo a autorizar:
#   Test-NetConnection <ip-del-servidor> -Port <puerto>

[CmdletBinding()]
param(
    [string]$Subredes = "",
    [string]$Permitir = "",
    [string]$Revocar  = "",
    [switch]$Lista,
    [switch]$Quitar
)

$ErrorActionPreference = "Stop"
$raiz = $PSScriptRoot
Set-Location $raiz

$regla = "Bloodraven LAN"

# --- leer .env (mismo criterio que run.ps1) ---
$envFile = Join-Path $raiz ".env"
$hostSrv = "127.0.0.1"
$puerto  = "8080"
if (Test-Path $envFile) {
    foreach ($linea in Get-Content $envFile) {
        if ($linea -match "^\s*HOST\s*=\s*(.+?)\s*$") { $hostSrv = $Matches[1].Trim('"') }
        if ($linea -match "^\s*PORT\s*=\s*(.+?)\s*$") { $puerto = $Matches[1].Trim('"') }
    }
}

function Leer-ListaVigente {
    # rangos actuales de la regla, o $null si no existe
    $r = Get-NetFirewallRule -DisplayName $regla -ErrorAction SilentlyContinue
    if (-not $r) { return $null }
    return @($r | Get-NetFirewallAddressFilter | Select-Object -ExpandProperty RemoteAddress)
}

function Guardar-Lista {
    param([string[]]$lista)
    Get-NetFirewallRule -DisplayName $regla -ErrorAction SilentlyContinue |
        Remove-NetFirewallRule -ErrorAction SilentlyContinue
    New-NetFirewallRule -DisplayName $regla `
        -Direction Inbound -Protocol TCP -LocalPort $puerto `
        -RemoteAddress $lista -Action Allow | Out-Null
}

function Cambiar-Host {
    param([string]$nuevo)
    if (-not (Test-Path $envFile)) {
        Write-Warning "no hay .env en $raiz (copia .env.example primero)"; return $false
    }
    $contenido = Get-Content $envFile
    $salida = foreach ($linea in $contenido) {
        if ($linea -match "^\s*HOST\s*=") { "HOST=$nuevo" } else { $linea }
    }
    Set-Content -Path $envFile -Value $salida
    return $true
}

# --- modo consulta: -Lista (no requiere admin) ---
if ($Lista) {
    $vigente = Leer-ListaVigente
    if ($null -eq $vigente) {
        Write-Output "no hay regla '$regla': el puerto $puerto esta cerrado para todos"
    } else {
        Write-Output "permitidos en '$regla' (puerto $puerto):"
        $vigente | ForEach-Object { Write-Output "  - $_" }
    }
    Write-Output "HOST=$hostSrv  (0.0.0.0 = escucha en todas las interfaces)"
    return
}

# --- los cambios de firewall exigen admin, sin auto-elevacion ---
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host "este cambio de firewall requiere PowerShell como administrador." -ForegroundColor Yellow
    Write-Host "abre una consola 'Ejecutar como administrador' y vuelve a correr el comando."
    exit 1
}

# --- modo rollback: -Quitar ---
if ($Quitar) {
    $vigente = Leer-ListaVigente
    if ($vigente) {
        Get-NetFirewallRule -DisplayName $regla -ErrorAction SilentlyContinue |
            Remove-NetFirewallRule
        Write-Output "regla '$regla' eliminada: el puerto $puerto vuelve a estar cerrado para todos"
    } else {
        Write-Output "no habia regla '$regla' que quitar"
    }
    if ($hostSrv -eq "0.0.0.0") {
        $ok = Read-Host "restaurar HOST=127.0.0.1 en .env? (S/n)"
        if ($ok -notmatch "^[nN]") {
            if (Cambiar-Host "127.0.0.1") { Write-Output "HOST restaurado a 127.0.0.1 (reinicia con iniciar.vbs para aplicar)" }
        }
    }
    return
}

# --- calcular la lista nueva ---
$vigente = Leer-ListaVigente
if ($null -eq $vigente) { $vigente = @() }

if ($Subredes -ne "") {
    $lista = $Subredes.Split(",") | ForEach-Object { $_.Trim() } | Where-Object { $_ }
    $operacion = "exponer"
} elseif ($Permitir -ne "") {
    $lista = $vigente + ($Permitir.Split(",") | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    $operacion = "permitir"
} elseif ($Revocar -ne "") {
    $quitar = $Revocar.Split(",") | ForEach-Object { $_.Trim() } | Where-Object { $_ }
    $lista = $vigente | Where-Object { $_ -notin $quitar }
    $operacion = "revocar"
    if (-not $lista) {
        Write-Output "la lista quedo vacia. Si quieres volver todo a local, usa: .\exponer.ps1 -Quitar"
    }
} else {
    # interactivo
    Write-Host "Bloodraven - exposicion LAN" -ForegroundColor Cyan
    Write-Host "regla actual: $(if ($vigente) { ($vigente -join ', ') } else { 'sin regla (puerto cerrado para todos)' })"
    Write-Host "HOST actual: $hostSrv"
    $entrada = Read-Host "subredes/IPs a permitir (coma para separar, vacio = solo cambiar HOST)"
    if ($entrada.Trim() -eq "") {
        $lista = $null
        $operacion = "solo-host"
    } else {
        $lista = $entrada.Split(",") | ForEach-Object { $_.Trim() } | Where-Object { $_ }
        $operacion = "exponer"
    }
}

# --- validar entradas: no crear la regla si algo no parsea ---
if ($lista) {
    foreach ($rango in $lista) {
        $temp = New-NetFirewallRule -DisplayName "prueba-temporal-bloodraven" `
            -Direction Inbound -Protocol TCP -LocalPort 0 `
            -RemoteAddress $rango -Action Allow -ErrorAction Stop
        $temp | Remove-NetFirewallRule
    }
}

# --- cambiar HOST si hace falta para exponer ---
if ($operacion -in @("exponer","solo-host") -and $hostSrv -eq "127.0.0.1") {
    Write-Host "el servidor solo escucha en 127.0.0.1 (solo local)." -ForegroundColor Yellow
    $ok = Read-Host "cambiar HOST=0.0.0.0 en .env para que escuche en la LAN? (S/n)"
    if ($ok -match "^[nN]") { Write-Output "abortado: HOST queda como esta"; exit 1 }
    if (Cambiar-Host "0.0.0.0") {
        $hostSrv = "0.0.0.0"
        Write-Output "HOST cambiado a 0.0.0.0 en .env (reinicia con iniciar.vbs para aplicar)"
    }
}

# --- aplicar la regla ---
if ($lista) {
    $lista = $lista | Select-Object -Unique
    Guardar-Lista $lista
    Write-Output "regla '$regla' (TCP $puerto) actualizada. Permitidos:"
    $lista | ForEach-Object { Write-Output "  - $_" }
} elseif ($operacion -eq "solo-host") {
    Write-Output "sin regla de firewall: con 0.0.0.0 el puerto $puerto queda ARMADO Y CERRADO"
    Write-Output "(nadie entra hasta el primer -Permitir)"
}

# --- recordatorio de verificacion ---
Write-Output ""
Write-Output "verifica desde el equipo autorizado (la regla deja pasar la conexion solo si llega):"
Write-Output "  Test-NetConnection <ip-del-servidor> -Port $puerto"
if ($hostSrv -eq "0.0.0.0") {
    Write-Output "nota: con 0.0.0.0 el icono de bandeja y run.ps1 abren http://127.0.0.1:$puerto/"
}
