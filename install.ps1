# Installs Moondrive for this Windows account. No administrator rights needed.
# In PowerShell:  irm https://raw.githubusercontent.com/innoce9t/Moondrive/main/install.ps1 | iex
& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $setup = $null
    try {
        if (-not [Environment]::Is64BitOperatingSystem) { throw 'Moondrive needs 64-bit Windows.' }
        Write-Host 'Finding the latest Moondrive...'
        $release = Invoke-RestMethod 'https://api.github.com/repos/innoce9t/Moondrive/releases/latest' -Headers @{ 'User-Agent' = 'moondrive-install' }
        $asset = $release.assets | Where-Object { $_.name -like '*-setup.exe' } | Select-Object -First 1
        if (-not $asset) { throw 'The latest release has no installer yet.' }

        Write-Host "Downloading Moondrive $($release.tag_name)..."
        $setup = Join-Path $env:TEMP $asset.name
        Invoke-WebRequest $asset.browser_download_url -OutFile $setup -UseBasicParsing
        # GitHub publishes a SHA-256 for every release file.
        if ($asset.digest -and "sha256:$((Get-FileHash $setup -Algorithm SHA256).Hash)" -ne $asset.digest) {
            throw 'The download is damaged. Please try again.'
        }

        Write-Host 'Installing...'
        $run = Start-Process $setup '/S' -PassThru -Wait
        if ($run.ExitCode -ne 0) { throw "The installer stopped with code $($run.ExitCode)." }
        $exe = Join-Path $env:LOCALAPPDATA 'Moondrive\moondrive.exe'
        if (Test-Path $exe) { Start-Process $exe }
        Write-Host 'Moondrive is installed. You will find it in the Start menu; it updates itself from now on.' -ForegroundColor Green
    } catch {
        Write-Host "Moondrive was not installed: $($_.Exception.Message)" -ForegroundColor Red
    } finally {
        if ($setup -and (Test-Path $setup)) { Remove-Item $setup -Force -ErrorAction SilentlyContinue }
    }
}
