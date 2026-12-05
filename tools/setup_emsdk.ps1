param([switch]$BuildWasm)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$version = '3.1.74'
$sdk = if ($env:EMSDK) { $env:EMSDK } else { Join-Path $root '.toolchains\emsdk' }
function Invoke-Checked($program, [string[]]$arguments) {
    & $program @arguments
    if ($LASTEXITCODE -ne 0) { throw "$program exited with $LASTEXITCODE" }
}
if (!(Test-Path -LiteralPath (Join-Path $sdk 'emsdk.bat'))) {
    if ($env:EMSDK) { throw "Missing emsdk.bat in EMSDK directory $sdk" }
    Invoke-Checked git @('clone', '--depth', '1', '--branch', $version, 'https://github.com/emscripten-core/emsdk.git', $sdk)
}
# Upstream Windows .bat drivers expand their path unquoted. Give only the
# build process a path without cmd.exe metacharacters. Never replace a drive.
$aliases = [ordered]@{}
function Get-BuildPath([string]$path) {
    $path = [IO.Path]::GetFullPath($path)
    if ($path -notmatch '[&()!^%]') { return $path }
    foreach ($entry in $aliases.GetEnumerator()) {
        if ($path -eq $entry.Value) { return "$($entry.Key)\" }
        if ($path.StartsWith($entry.Value + '\', [StringComparison]::OrdinalIgnoreCase)) {
            return $entry.Key + $path.Substring($entry.Value.Length)
        }
    }
    foreach ($code in 90..68) {
        $drive = "$([char]$code):"
        if ([IO.Directory]::GetLogicalDrives() -contains ($drive + '\')) { continue }
        & subst.exe $drive $path
        if ($LASTEXITCODE -eq 0) {
            $aliases[$drive] = $path
            return "$drive\"
        }
    }
    throw "No free drive for Emscripten path $path"
}
Push-Location -LiteralPath $sdk
try {
    # emsdk.bat can mask install errors when it performs its environment cleanup.
    $python = (Get-Command python -CommandType Application | Select-Object -First 1).Source
    Invoke-Checked $python @('emsdk.py', 'install', $version)
    Invoke-Checked $python @('emsdk.py', 'activate', $version)
    if ($BuildWasm) {
        $vs = & "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.CMake.Project -property installationPath
        if (!$vs) { throw 'Visual Studio CMake and Ninja are required' }
        $cmakeRoot = Join-Path $vs 'Common7\IDE\CommonExtensions\Microsoft\CMake'
        $env:PATH = "$cmakeRoot\CMake\bin;$cmakeRoot\Ninja;$env:PATH"
        $buildRoot = Get-BuildPath $root
        $buildSdk = Get-BuildPath $sdk
        & .\emsdk_env.ps1
        $env:EM_CONFIG = Join-Path $buildSdk '.emscripten'
        $env:EMSDK = $buildSdk
        if ($sdk -match '[&()!^%]') {
            # emcc resolves its cache to the physical drive even when its sources use subst.
            $env:EM_CACHE = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) "ArenaEmscripten\$version\cache"
            $env:EMCC_BATCH_BUILD = '0'
        }
        $env:EMSDK_PYTHON = $python
        $env:EMSDK_NODE = $env:EMSDK_NODE.Replace($sdk, $buildSdk.TrimEnd('\'))
        $compiler = Join-Path $buildSdk 'upstream\emscripten'
        $buildName = if ($aliases.Count) { 'wasm-' + $buildRoot.Substring(0,1) } else { 'wasm' }
        $build = Join-Path $buildRoot "engine\build\$buildName"
        $cmake = Join-Path $cmakeRoot 'CMake\bin\cmake.exe'
        $ninja = Join-Path $cmakeRoot 'Ninja\ninja.exe'
        $toolchain = Join-Path $compiler 'cmake\Modules\Platform\Emscripten.cmake'
        Invoke-Checked $cmake @('-S', (Join-Path $buildRoot 'engine'), '-B', $build, '-G', 'Ninja',
            '-DCMAKE_BUILD_TYPE=Release', '-DBUILD_TESTING=OFF', "-DCMAKE_MAKE_PROGRAM=$ninja",
            "-DCMAKE_TOOLCHAIN_FILE=$toolchain", "-DEMSCRIPTEN_ROOT_PATH=$compiler")
        Invoke-Checked $cmake @('--build', $build)
        # Emscripten's Windows launcher includes a whitespace-only line.
        $launcher = Join-Path $root 'viewer\wasm\arena_sim.js'
        $source = [IO.File]::ReadAllText($launcher)
        $normalized = ($source -replace '\r\n', "`n") -replace '(?m)[ \t]+$', ''
        if ($source -cne $normalized) {
            [IO.File]::WriteAllText($launcher, $normalized, (New-Object Text.UTF8Encoding($false)))
        }
    }
} finally {
    Pop-Location
    foreach ($drive in $aliases.Keys) { & subst.exe $drive /D }
}
