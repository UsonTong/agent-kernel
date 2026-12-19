# Schedule this outer guard. A missing Node installation must also wake Orca.
$ErrorActionPreference = 'Stop'
try {
    $entry = Join-Path $PSScriptRoot 'token-precheck.mjs'
    $node = (Get-Command node.exe -CommandType Application).Source
    $info = [System.Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $node
    $info.Arguments = '"' + $entry + '"'
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $process = [System.Diagnostics.Process]::Start($info)
    if (!$process.WaitForExit(30000)) {
        $process.Kill()
        exit 0
    }
    if ($process.ExitCode -eq 42) { exit 42 }
} catch { exit 0 }
exit 0
