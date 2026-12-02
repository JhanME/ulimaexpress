<#
.SYNOPSIS
  [SOLO DESARROLLO] Consola del encargado de cafeteria para la demo manual (via API Gateway).

.DESCRIPTION
  Usa solo la API publica (/api/v1). No toca PostgreSQL.
  Cuenta de demo: encargado@ulima.edu.pe / Demo1234!  (encargado asignado a caf-central)

.EXAMPLE
  .\scripts\demo\encargado.ps1 -Accion listar
  .\scripts\demo\encargado.ps1 -Accion preparar              # el PAGADO mas antiguo
  .\scripts\demo\encargado.ps1 -Accion listo                 # el EN_PREPARACION mas antiguo
  .\scripts\demo\encargado.ps1 -Accion preparar -PedidoId ord-...
  .\scripts\demo\encargado.ps1 -Accion listo -PedidoId ord-...
  .\scripts\demo\encargado.ps1 -Accion login                 # solo valida credenciales
#>
param(
  [ValidateSet('login', 'listar', 'preparar', 'listo')]
  [string]$Accion = 'listar',
  [string]$PedidoId,
  [string]$Base = 'http://localhost:3001/api/v1',
  [string]$Cafeteria = 'caf-central',
  [string]$Email = 'encargado@ulima.edu.pe',
  [string]$Password = 'Demo1234!'
)

$ErrorActionPreference = 'Stop'

function Invoke-Api {
  param([string]$Method, [string]$Path, $Body, [string]$Token)
  $headers = @{}
  if ($Token) { $headers['Authorization'] = "Bearer $Token" }
  $params = @{ Method = $Method; Uri = "$Base$Path"; Headers = $headers; ContentType = 'application/json' }
  if ($null -ne $Body) { $params['Body'] = ($Body | ConvertTo-Json -Depth 5) }
  try {
    return Invoke-RestMethod @params
  } catch {
    $detail = $_.ErrorDetails.Message
    if (-not $detail -and $_.Exception.Response) {
      $reader = New-Object System.IO.StreamReader($_.Exception.Response.GetResponseStream())
      $detail = $reader.ReadToEnd()
    }
    throw "HTTP $Method $Path fallo: $detail"
  }
}

function Get-Token {
  $res = Invoke-Api -Method POST -Path '/auth/login' -Body @{ email = $Email; password = $Password }
  if ($res.user.roles -notcontains 'CAFETERIA_STAFF' -and $res.user.roles -notcontains 'ADMIN') {
    throw "La cuenta $Email no tiene rol CAFETERIA_STAFF."
  }
  return $res.accessToken
}

function Get-Pedidos([string]$Token, [string]$Estados) {
  $q = ''
  if ($Estados) { $q = "?status=$Estados" }
  return (Invoke-Api -Method GET -Path "/cafeterias/$Cafeteria/orders$q" -Token $Token).items
}

function Show-Pedidos($Items) {
  if (-not $Items -or $Items.Count -eq 0) { Write-Host '  (sin pedidos activos)'; return }
  $Items | Sort-Object createdAt | ForEach-Object {
    [pscustomobject]@{
      Pedido  = $_.id
      Estado  = $_.status
      Modo    = $_.deliveryMode
      Total   = ('S/ {0:N2}' -f $_.breakdown.total.amount)
      Destino = $(if ($_.dropoff) { $_.dropoff.label } else { '(recojo en cafeteria)' })
      Creado  = $_.createdAt
    }
  } | Format-Table -AutoSize | Out-String | Write-Host
}

function Set-Estado([string]$Token, [string]$Id, [string]$Estado) {
  $o = Invoke-Api -Method PATCH -Path "/orders/$Id/kitchen-status" -Body @{ status = $Estado } -Token $Token
  Write-Host "  OK  $Id -> $($o.status)"
  return $o
}

$token = Get-Token
Write-Host "[DEMO DEV] Encargado $Email autenticado ($Cafeteria)"

switch ($Accion) {
  'login' { Write-Host '  Credenciales validas.' }
  'listar' {
    Show-Pedidos (Get-Pedidos $token $null)
  }
  'preparar' {
    if (-not $PedidoId) {
      $p = Get-Pedidos $token 'PAGADO' | Sort-Object createdAt | Select-Object -First 1
      if (-not $p) { throw 'No hay pedidos PAGADO.' }
      $PedidoId = $p.id
    }
    [void](Set-Estado $token $PedidoId 'EN_PREPARACION')
  }
  'listo' {
    if (-not $PedidoId) {
      $p = Get-Pedidos $token 'EN_PREPARACION' | Sort-Object createdAt | Select-Object -First 1
      if (-not $p) { throw 'No hay pedidos EN_PREPARACION.' }
      $PedidoId = $p.id
    } else {
      $p = Invoke-Api -Method GET -Path "/orders/$PedidoId" -Token $token
    }
    $estado = 'LISTO_PARA_REPARTO'
    if ($p.deliveryMode -eq 'PICK-UP') { $estado = 'LISTO_PARA_RECOJO' }
    [void](Set-Estado $token $PedidoId $estado)
    if ($estado -eq 'LISTO_PARA_REPARTO') {
      Write-Host '  Se publico order.ready_for_delivery: la oferta aparecera al repartidor en segundos.'
    }
  }
}
