<#
.SYNOPSIS
    Generates tray/windows/agentmux.ico (multi-size 16, 24, 32, 48, 256)
    using System.Drawing, matching the vector artwork in TrayIcons.cs.
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Drawing

$windowsDir = Split-Path -Path $PSScriptRoot -Parent
$outputPath = Join-Path -Path $windowsDir -ChildPath 'agentmux.ico'
$sizes = @(16, 24, 32, 48, 256)

function New-RoundedRectPath {
    param(
        [single]$X,
        [single]$Y,
        [single]$Width,
        [single]$Height,
        [single]$Radius
    )
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = [single]($Radius * 2.0)
    $path.AddArc($X, $Y, $d, $d, 180.0, 90.0)
    $path.AddArc([single]($X + $Width - $d), $Y, $d, $d, 270.0, 90.0)
    $path.AddArc([single]($X + $Width - $d), [single]($Y + $Height - $d), $d, $d, 0.0, 90.0)
    $path.AddArc($X, [single]($Y + $Height - $d), $d, $d, 90.0, 90.0)
    $path.CloseFigure()
    return $path
}

function New-AgentMuxBitmap {
    param([int]$Size)

    $bitmap = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $path = $null
    $fillBrush = $null
    $borderPen = $null
    $legPen = $null
    $barPen = $null
    $nodeBrush = $null

    try {
        $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $graphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
        $graphics.Clear([System.Drawing.Color]::Transparent)

        $s = [single]$Size
        $margin = [single]($s * 0.06)
        $boxSize = [single]($s - ($margin * 2.0))
        $cornerRadius = [single]($s * 0.22)

        $path = New-RoundedRectPath -X $margin -Y $margin -Width $boxSize -Height $boxSize -Radius $cornerRadius
        $fillColor = [System.Drawing.Color]::FromArgb(255, 31, 111, 235)
        $fillBrush = New-Object System.Drawing.SolidBrush($fillColor)
        $graphics.FillPath($fillBrush, $path)

        if ($Size -ge 24) {
            $borderColor = [System.Drawing.Color]::FromArgb(255, 20, 76, 168)
            $borderWidth = [single][Math]::Max(1.0, $s * 0.03)
            $borderPen = New-Object System.Drawing.Pen($borderColor, $borderWidth)
            $graphics.DrawPath($borderPen, $path)
        }

        # Geometric A-mux symbol: 3 multiplexer nodes joined as an "A".
        $apexX = [single]($s * 0.50)
        $apexY = [single]($s * 0.24)
        $leftX = [single]($s * 0.26)
        $rightX = [single]($s * 0.74)
        $baseY = [single]($s * 0.75)
        $barLeftX = [single]($s * 0.345)
        $barRightX = [single]($s * 0.655)
        $barY = [single]($s * 0.57)

        $legWidth = [single][Math]::Max(1.6, $s * 0.115)
        $legPen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, $legWidth)
        $legPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
        $legPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
        $graphics.DrawLine($legPen, $apexX, $apexY, $leftX, $baseY)
        $graphics.DrawLine($legPen, $apexX, $apexY, $rightX, $baseY)

        $barWidth = [single][Math]::Max(1.4, $s * 0.095)
        $barPen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, $barWidth)
        $barPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
        $barPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
        $graphics.DrawLine($barPen, $barLeftX, $barY, $barRightX, $barY)

        $nodeRadius = [single][Math]::Max(1.5, $s * 0.095)
        $nodeDiameter = [single]($nodeRadius * 2.0)
        $nodeBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
        $graphics.FillEllipse($nodeBrush, [single]($apexX - $nodeRadius), [single]($apexY - $nodeRadius), $nodeDiameter, $nodeDiameter)
        $graphics.FillEllipse($nodeBrush, [single]($leftX - $nodeRadius), [single]($baseY - $nodeRadius), $nodeDiameter, $nodeDiameter)
        $graphics.FillEllipse($nodeBrush, [single]($rightX - $nodeRadius), [single]($baseY - $nodeRadius), $nodeDiameter, $nodeDiameter)

        return $bitmap
    }
    catch {
        $bitmap.Dispose()
        throw
    }
    finally {
        if ($null -ne $nodeBrush) { $nodeBrush.Dispose() }
        if ($null -ne $barPen) { $barPen.Dispose() }
        if ($null -ne $legPen) { $legPen.Dispose() }
        if ($null -ne $borderPen) { $borderPen.Dispose() }
        if ($null -ne $fillBrush) { $fillBrush.Dispose() }
        if ($null -ne $path) { $path.Dispose() }
        $graphics.Dispose()
    }
}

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
    $bmp = New-AgentMuxBitmap -Size $size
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
