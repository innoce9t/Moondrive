$ErrorActionPreference = 'SilentlyContinue'

function Test-Disabled($bytes) {
  if (-not $bytes) { return $false }
  # Task Manager marks disabled entries with an odd first byte (3, 11, ...).
  return (($bytes[0] -band 1) -eq 1)
}

$approved = @{}
$approvedPaths = @(
  @{ Scope='user';    Kind='Run';           Path='HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run' },
  @{ Scope='machine'; Kind='Run';           Path='HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run' },
  @{ Scope='machine'; Kind='Run';           Path='HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32' },
  @{ Scope='user';    Kind='StartupFolder'; Path='HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder' },
  @{ Scope='machine'; Kind='StartupFolder'; Path='HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder' }
)
foreach ($ap in $approvedPaths) {
  $key = Get-Item -LiteralPath $ap.Path -ErrorAction SilentlyContinue
  if ($key) {
    foreach ($valName in $key.GetValueNames()) {
      $bytes = $key.GetValue($valName)
      $approved[$valName] = @{ disabled = (Test-Disabled $bytes); kind = $ap.Kind; scope = $ap.Scope }
    }
  }
}

$items = Get-CimInstance Win32_StartupCommand -ErrorAction SilentlyContinue | ForEach-Object {
  $name = $_.Name
  $status = $approved[$name]
  $disabled = if ($status) { $status.disabled } else { $false }
  [pscustomobject]@{
    name     = $name
    command  = $_.Command
    location = $_.Location
    user     = $_.User
    enabled  = -not $disabled
    known    = [bool]$status
  }
}

$items | ConvertTo-Json -Depth 4 -Compress
