<#
.SYNOPSIS
    Generates tray/windows/agentmux.ico (16–256 px)
    using System.Drawing, matching the vector artwork in MuxMark.cs.
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Drawing

$windowsDir = Split-Path -Path $PSScriptRoot -Parent
$outputPath = Join-Path -Path $windowsDir -ChildPath 'agentmux.ico'
$sizes = @(16, 20, 24, 32, 40, 48, 64, 128, 256)
$source = Get-Content -LiteralPath (Join-Path $windowsDir 'MuxMark.cs') -Raw
$source = $source.Replace('internal static class MuxMark', 'public static class MuxMark')
$refs = @('System.Drawing')
if ($PSVersionTable.PSEdition -eq 'Core') {
    $refs += @('System.Drawing.Common', 'System.Drawing.Primitives', 'System.ComponentModel.Primitives')
    $refs += @(Get-ChildItem -LiteralPath $PSHOME -Filter 'System.Private.Windows.*.dll' | ForEach-Object FullName)
}
Add-Type -TypeDefinition $source -ReferencedAssemblies $refs

function Convert-BitmapToDibBytes {
    param(
        [System.Drawing.Bitmap]$Bitmap,
        [int]$Size
    )

    $xorStride = $Size * 4
    $xorSize = $xorStride * $Size
    $andStride = ([int][Math]::Ceiling($Size / 32.0)) * 4
    $andSize = $andStride * $Size

    $ms = New-Object System.IO.MemoryStream
    $bw = New-Object System.IO.BinaryWriter($ms)
    try {
        # BITMAPINFOHEADER (40 bytes)
        $bw.Write([uint32]40)
        $bw.Write([int32]$Size)
        $bw.Write([int32]($Size * 2))
        $bw.Write([uint16]1)
        $bw.Write([uint16]32)
        $bw.Write([uint32]0)
        $bw.Write([uint32]($xorSize + $andSize))
        $bw.Write([int32]0)
        $bw.Write([int32]0)
        $bw.Write([uint32]0)
        $bw.Write([uint32]0)

        # Bottom-up BGRA XOR mask
        $andMask = New-Object byte[] $andSize
        for ($y = $Size - 1; $y -ge 0; $y--) {
            $andRowOffset = ($Size - 1 - $y) * $andStride
            for ($x = 0; $x -lt $Size; $x++) {
                $px = $Bitmap.GetPixel($x, $y)
                $bw.Write([byte]$px.B)
                $bw.Write([byte]$px.G)
                $bw.Write([byte]$px.R)
                $bw.Write([byte]$px.A)
                if ($px.A -eq 0) {
                    $byteIndex = $andRowOffset + [int][Math]::Floor($x / 8)
                    $bitMask = [byte](1 -shl (7 - ($x % 8)))
                    $andMask[$byteIndex] = [byte]($andMask[$byteIndex] -bor $bitMask)
                }
            }
        }

        $bw.Write($andMask)
        $bw.Flush()
        return , ([byte[]]$ms.ToArray())
    }
    finally {
        $bw.Dispose()
        $ms.Dispose()
    }
}

function Convert-BitmapToPngBytes {
    param([System.Drawing.Bitmap]$Bitmap)

    $ms = New-Object System.IO.MemoryStream
    try {
        $Bitmap.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        return , ([byte[]]$ms.ToArray())
    }
    finally {
        $ms.Dispose()
    }
}

$entries = New-Object System.Collections.ArrayList
foreach ($size in $sizes) {
    $bmp = [AgentMux.Tray.MuxMark]::Render($size, $true, $false, $false, [Drawing.Color]::Empty)
    try {
        if ($size -ge 256) {
            $payload = Convert-BitmapToPngBytes -Bitmap $bmp
        }
        else {
            $payload = Convert-BitmapToDibBytes -Bitmap $bmp -Size $size
        }
        if (-not ($payload -is [byte[]])) {
            throw "Expected byte[] payload for size $size."
        }
        [void]$entries.Add(@{ Size = $size; Payload = $payload })
    }
    finally {
        $bmp.Dispose()
    }
}

$icoStream = New-Object System.IO.MemoryStream
$writer = New-Object System.IO.BinaryWriter($icoStream)
try {
    # ICONDIR
    $writer.Write([uint16]0)
    $writer.Write([uint16]1)
    $writer.Write([uint16]$entries.Count)

    $offset = 6 + (16 * $entries.Count)
    foreach ($entry in $entries) {
        $s = [int]$entry.Size
        [byte[]]$payload = $entry.Payload
        $dim = if ($s -ge 256) { [byte]0 } else { [byte]$s }

        $writer.Write($dim)
        $writer.Write($dim)
        $writer.Write([byte]0)
        $writer.Write([byte]0)
        $writer.Write([uint16]1)
        $writer.Write([uint16]32)
        $writer.Write([uint32]$payload.Length)
        $writer.Write([uint32]$offset)

        $offset += $payload.Length
    }

    foreach ($entry in $entries) {
        [byte[]]$payload = $entry.Payload
        $writer.Write($payload)
    }

    $writer.Flush()
    [System.IO.File]::WriteAllBytes($outputPath, $icoStream.ToArray())
}
finally {
    $writer.Dispose()
    $icoStream.Dispose()
}

Write-Host "Generated $outputPath with sizes: $($sizes -join ', ')"
