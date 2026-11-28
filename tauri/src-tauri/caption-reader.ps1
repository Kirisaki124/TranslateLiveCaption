# Reads the text of Windows 11 Live Captions through UI Automation and writes
# one JSON line to stdout every time the caption text changes.
#   {"type":"status","message":"..."}
#   {"type":"text","text":"line1\nline2"}

param([int]$IntervalMs = 250, [switch]$NoAutoReopen)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

function Emit($obj) {
    [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
}

function Find-CaptionElement {
    $proc = Get-Process -Name LiveCaptions -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $proc) { return $null }
    $script:capPid = $proc.Id
    $window = $null
    if ($proc.MainWindowHandle -ne [IntPtr]::Zero) {
        $window = [System.Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
    }
    if (-not $window) {
        $root = [System.Windows.Automation.AutomationElement]::RootElement
        $pidCond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $proc.Id)
        $window = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $pidCond)
    }
    if (-not $window) { return $null }
    $idCond = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'CaptionsTextBlock')
    $el = $window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $idCond)
    if (-not $el) {
        $setupCond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'ContinueButton')
        if ($window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $setupCond)) {
            $script:setupPending = $true
        }
        $readyCond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'ReadyToCaptionTextBlock')
        if ($window.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $readyCond)) {
            $script:readyIdle = $true
        }
    }
    return $el
}

$element = $null
$last = $null
$lastStatus = ''
$lastLaunch = [DateTime]::MinValue
$script:capPid = 0

function Status($msg) {
    if ($msg -ne $script:lastStatus) { Emit @{ type = 'status'; message = $msg }; $script:lastStatus = $msg }
}

while ($true) {
    try {
        # A closed Live Captions window does not raise errors on the old element,
        # it just returns empty text, so watch the process itself.
        if ($element -and -not (Get-Process -Id $script:capPid -ErrorAction SilentlyContinue)) {
            $element = $null
            $last = $null
            Emit @{ type = 'text'; text = '' }
            Status 'Live Captions was closed'
        }
        if (-not $element) {
            $script:setupPending = $false
            $script:readyIdle = $false
            $element = Find-CaptionElement
            if (-not $element) {
                $running = Get-Process -Name LiveCaptions -ErrorAction SilentlyContinue
                if (-not $running -and -not $NoAutoReopen -and ([DateTime]::Now - $lastLaunch).TotalSeconds -gt 5) {
                    Start-Process (Join-Path $env:WINDIR 'System32\LiveCaptions.exe') -ErrorAction SilentlyContinue
                    $lastLaunch = [DateTime]::Now
                    Status 'Opening Live Captions...'
                } elseif ($script:setupPending) {
                    Status 'Live Captions needs one-time setup: click Continue in its window'
                } elseif ($script:readyIdle) {
                    Status 'Live Captions is ready, waiting for audio...'
                } elseif ($running) {
                    Status 'Waiting for Live Captions to start...'
                } else {
                    Status 'Live Captions is closed (Win + Ctrl + L to open)'
                }
                Start-Sleep -Milliseconds 700
                continue
            }
            Status 'Connected to Live Captions'
        }
        $text = $element.Current.Name
        if ($null -eq $text) { $text = '' }
        if ($text -ne $last) {
            $last = $text
            Emit @{ type = 'text'; text = $text }
        }
    } catch {
        # Element went stale: look for it again.
        $element = $null
    }
    Start-Sleep -Milliseconds $IntervalMs
}
