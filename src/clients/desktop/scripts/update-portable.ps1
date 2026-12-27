param([int]$DesktopPid)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$package = Join-Path $PSScriptRoot "package"
$backup = Join-Path $PSScriptRoot "backup"
$desktop = Get-Process -Id $DesktopPid
$executable = Join-Path $root "agw-desktop.exe"
if ($desktop.Path -ne $executable) { throw "Unexpected Desktop installation." }
New-Item -ItemType Directory -Path $backup | Out-Null
$entries = Get-ChildItem -LiteralPath $package -Force
$installed = @()
[Console]::WriteLine("ready")
if (!$desktop.WaitForExit(120000)) { exit 1 }

# 只替换更新包包含的项目，保留便携目录中的其他文件。
# Replace only entries present in the update, preserving unrelated portable files.
try {
    foreach ($entry in $entries) {
        $target = Join-Path $root $entry.Name
        if (Test-Path -LiteralPath $target) {
            Move-Item -LiteralPath $target -Destination $backup
        }
        Move-Item -LiteralPath $entry.FullName -Destination $root
        $installed += $target
    }
    Start-Process -FilePath $executable -WorkingDirectory $root
} catch {
    foreach ($target in $installed) {
        Move-Item -LiteralPath $target -Destination $package
    }
    Get-ChildItem -LiteralPath $backup -Force | Move-Item -Destination $root
    Start-Process -FilePath $executable -WorkingDirectory $root
}
Remove-Item -LiteralPath $PSScriptRoot -Force -Recurse
