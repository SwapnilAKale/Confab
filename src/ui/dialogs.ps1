# Confab tray windows: Connect agents, Diagnose, Custom words and Uninstall. Started by the tray (src/pc/resident.cjs)
# with no console window. All work is done by the app's own scripts, run with Confab's Node.js runtime.
param([ValidateSet('agents', 'diagnose', 'uninstall', 'vocabulary')][string]$Mode = 'agents', [string]$Node, [string]$Root, [string]$Profile = '')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$font = New-Object System.Drawing.Font('Segoe UI', 9.5)
$bold = New-Object System.Drawing.Font('Segoe UI', 10, [System.Drawing.FontStyle]::Bold)

# Runs one of the app's scripts and returns its standard output (UTF-8).
function Invoke-App([string[]]$arguments) {
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $Node
    $info.Arguments = (@((Join-Path $Root $arguments[0])) + $arguments[1..($arguments.Count - 1)] | ForEach-Object { '"' + $_ + '"' }) -join ' '
    $info.UseShellExecute = $false; $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8; $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    $info.WorkingDirectory = $env:TEMP
    $p = [System.Diagnostics.Process]::Start($info)
    $errTask = $p.StandardError.ReadToEndAsync()
    $out = $p.StandardOutput.ReadToEnd(); $p.WaitForExit()
    if (-not $out.Trim() -and $errTask.Result) { return $errTask.Result }
    return $out
}
function New-Form([string]$title, [int]$w, [int]$h) {
    $f = New-Object System.Windows.Forms.Form
    $f.Text = $title; $f.Font = $font; $f.StartPosition = 'CenterScreen'; $f.TopMost = $true
    $f.ClientSize = New-Object System.Drawing.Size($w, $h); $f.MinimizeBox = $false; $f.MaximizeBox = $false
    $f.FormBorderStyle = 'FixedDialog'
    $iconFile = Join-Path $Root 'assets\app.ico'
    if (Test-Path -LiteralPath $iconFile) { try { $f.Icon = New-Object System.Drawing.Icon $iconFile } catch { } }
    # The tray starts PowerShell with a hidden console, and Windows applies that "hidden" to the first window shown.
    # Opening minimized and restoring once shown makes the form visible.
    $f.Add_Load({ $this.WindowState = 'Minimized' })
    $f.Add_Shown({ $this.WindowState = 'Normal'; $this.Activate(); $this.TopMost = $false })
    return $f
}
function New-Button([string]$text, [int]$x, [int]$y, [int]$w = 110) {
    $b = New-Object System.Windows.Forms.Button
    $b.Text = $text; $b.Location = New-Object System.Drawing.Point($x, $y); $b.Size = New-Object System.Drawing.Size($w, 30)
    return $b
}

# --- Connect agents ------------------------------------------------------------------------------------------------
function Show-Agents {
    $form = New-Form 'Confab - Connect agents' 700 560
    $intro = New-Object System.Windows.Forms.Label
    $intro.Text = 'Connect Confab to your coding agents so that replies to messages you dictate with talk-back (Ctrl+Shift+7) are read aloud. Dictation itself works in every app without connecting anything.'
    $intro.Location = New-Object System.Drawing.Point(16, 12); $intro.Size = New-Object System.Drawing.Size(668, 40)
    $form.Controls.Add($intro)
    $panel = New-Object System.Windows.Forms.FlowLayoutPanel
    $panel.Location = New-Object System.Drawing.Point(12, 58); $panel.Size = New-Object System.Drawing.Size(676, 446)
    $panel.FlowDirection = 'TopDown'; $panel.WrapContents = $false; $panel.AutoScroll = $true; $panel.BorderStyle = 'FixedSingle'
    $form.Controls.Add($panel)
    $refresh = New-Button 'Refresh' 16 516; $form.Controls.Add($refresh)
    $close = New-Button 'Close' 578 516; $close.DialogResult = 'Cancel'; $form.Controls.Add($close); $form.CancelButton = $close
    $status = New-Object System.Windows.Forms.Label
    $status.Location = New-Object System.Drawing.Point(136, 522); $status.Size = New-Object System.Drawing.Size(430, 24); $status.ForeColor = [System.Drawing.Color]::DimGray
    $form.Controls.Add($status)

    $labels = @{ 'not-installed' = @('Not installed', 'Gray'); 'not-connected' = @('Installed - not connected', 'DimGray'); 'connected' = @('Connected', 'ForestGreen'); 'needs-restart' = @('Connected - needs restart', 'DarkOrange'); 'needs-action' = @('Needs action', 'Firebrick') }
    $script:act = $null
    $load = {
        $status.Text = 'Checking which agents are on this PC...'; $form.Cursor = 'WaitCursor'; [System.Windows.Forms.Application]::DoEvents()
        $raw = Invoke-App @('scripts\agents.cjs', 'list', '--json')
        $form.Cursor = 'Default'; $status.Text = ''
        $panel.SuspendLayout(); $panel.Controls.Clear()
        try { $list = $raw | ConvertFrom-Json } catch { $status.Text = 'Could not list agents: ' + $raw; $panel.ResumeLayout(); return }
        # Agents found on this PC first, then the others.
        $ordered = @($list | Where-Object { $_.installed -or $_.connected }) + @($list | Where-Object { -not ($_.installed -or $_.connected) })
        foreach ($a in $ordered) {
            $row = New-Object System.Windows.Forms.Panel
            $row.Size = New-Object System.Drawing.Size(650, 10); $row.Margin = New-Object System.Windows.Forms.Padding(4, 4, 4, 4)
            $name = New-Object System.Windows.Forms.Label
            $name.Text = $a.name; $name.Font = $bold; $name.Location = New-Object System.Drawing.Point(6, 6); $name.Size = New-Object System.Drawing.Size(150, 22)
            $state = New-Object System.Windows.Forms.Label
            $state.Text = $labels[$a.state][0]; $state.ForeColor = [System.Drawing.Color]::FromName($labels[$a.state][1])
            $state.Location = New-Object System.Drawing.Point(160, 7); $state.Size = New-Object System.Drawing.Size(250, 22)
            $row.Controls.AddRange(@($name, $state))
            $details = @()
            # A connected agent shows its detail only when it runs the hook of another Confab copy.
            if ($a.state -ne 'not-installed' -and $a.state -ne 'not-connected' -and ($a.state -ne 'connected' -or $a.elsewhere) -and $a.detail) { $details += $a.detail }
            if ($a.state -eq 'needs-restart' -and $a.restart) { $details += $a.restart }
            $height = 36
            if ($details.Count) {
                $info = New-Object System.Windows.Forms.Label
                $info.Text = $details -join "`r`n"; $info.Location = New-Object System.Drawing.Point(6, 32)
                $info.MaximumSize = New-Object System.Drawing.Size(630, 0); $info.AutoSize = $true; $info.Font = $font
                $row.Controls.Add($info); $height = 40 + $info.GetPreferredSize((New-Object System.Drawing.Size(630, 0))).Height
            }
            # A step the user must take inside the agent (Codex: trust the hook, when Connect could not have Codex do it)
            # gets its own highlighted box, with a button to check again once it is done.
            if ($a.step) {
                $box = New-Object System.Windows.Forms.Panel
                $box.BackColor = [System.Drawing.Color]::FromArgb(255, 244, 214); $box.BorderStyle = 'FixedSingle'
                $box.Location = New-Object System.Drawing.Point(6, $height); $box.Width = 636
                $head = New-Object System.Windows.Forms.Label
                $head.Text = 'One more step in ' + $a.name + ', or talk-back stays silent'; $head.Font = $bold; $head.ForeColor = [System.Drawing.Color]::FromArgb(138, 74, 0)
                $head.Location = New-Object System.Drawing.Point(10, 8); $head.AutoSize = $true
                $body = New-Object System.Windows.Forms.Label
                $body.Text = $a.step -replace '\. (?=[A-Z])', ".`r`n"; $body.Location = New-Object System.Drawing.Point(10, 34)
                $body.MaximumSize = New-Object System.Drawing.Size(610, 0); $body.AutoSize = $true
                # Measured in the window's font at the box width (before it joins the window it would measure in the default font).
                $body.Font = $font
                $bodyHeight = $body.GetPreferredSize((New-Object System.Drawing.Size(610, 0))).Height
                $again = New-Button 'Done - check again' 10 (44 + $bodyHeight) 150
                $again.BackColor = [System.Drawing.SystemColors]::Control; $again.Add_Click({ $timer.Start() })
                $box.Controls.AddRange(@($head, $body, $again)); $box.Height = 86 + $bodyHeight
                $row.Controls.Add($box); $height += $box.Height + 8
            }
            $buttons = @()
            # Connect repairs every "needs action" (for Codex it also has Codex trust the hooks).
            if ($a.state -eq 'not-connected' -or $a.state -eq 'needs-action') { $buttons += ,@('Connect', 'connect') }
            if ($a.connected) { $buttons += ,@('Disconnect', 'disconnect') }
            $x = 540
            foreach ($spec in $buttons) {
                $b = New-Button $spec[0] $x 2 100; $b.Tag = @($spec[1], $a.id, $a.name)
                $b.Add_Click({ $script:act = $this.Tag; $form.Tag = 'act' ; $timer.Start() })
                $row.Controls.Add($b); $x -= 106
            }
            if ($a.state -eq 'not-installed') { $name.ForeColor = [System.Drawing.Color]::Gray }
            $row.Height = $height
            $panel.Controls.Add($row)
        }
        $panel.ResumeLayout()
    }
    # Work runs from a timer tick, so the click returns and the window repaints first.
    $timer = New-Object System.Windows.Forms.Timer; $timer.Interval = 50
    $timer.Add_Tick({
        $timer.Stop()
        if ($script:act) {
            $what, $id, $label = $script:act; $script:act = $null
            $verb = 'Connecting'; if ($what -eq 'disconnect') { $verb = 'Disconnecting' }
            $status.Text = $verb + ' ' + $label + '...'; $form.Cursor = 'WaitCursor'; $panel.Enabled = $false; [System.Windows.Forms.Application]::DoEvents()
            $raw = Invoke-App @('scripts\agents.cjs', $what, $id, '--json')
            $form.Cursor = 'Default'; $panel.Enabled = $true
            try { $r = $raw | ConvertFrom-Json } catch { $r = [pscustomobject]@{ error = $raw } }
            if ($r -is [array]) { $r = $r[0] }
            if ($r.error) { [void][System.Windows.Forms.MessageBox]::Show($form, $r.error, 'Confab - ' + $label, 'OK', 'Warning') }
            # A step still left inside the agent (Codex: trust the hook) is shown in its own box in the list, with why
            # Connect could not do it.
            elseif ($what -eq 'connect' -and $r.step) {
                if ($r.trustError) { [void][System.Windows.Forms.MessageBox]::Show($form, ($label + ' is connected, but Codex could not be asked to trust its hooks:' + "`r`n" + $r.trustError + "`r`n`r`n" + 'Trust them in Codex as the window shows.'), 'Confab - ' + $label, 'OK', 'Warning') }
            }
            elseif ($what -eq 'connect') {
                $message = $label + ' is connected.'
                if ($r.state -eq 'needs-restart' -and $r.restart) { $message += "`r`n`r`n" + $label + ' is running and loads the hook only after a restart:' + "`r`n" + $r.restart }
                else { $message += "`r`n`r`nNew conversations in " + $label + ' use it. Dictate with Ctrl+Shift+7 to hear the reply.' }
                [void][System.Windows.Forms.MessageBox]::Show($form, $message, 'Confab - ' + $label, 'OK', 'Information')
            } else {
                $message = $label + ' is disconnected; its settings are back as they were.'
                if ($r.ok -eq $false) { $message = $label + ': the hook was removed, but the file differs from the copy saved before Confab changed it. That copy was kept beside it (.confab.bak).' }
                [void][System.Windows.Forms.MessageBox]::Show($form, $message, 'Confab - ' + $label, 'OK', 'Information')
            }
        }
        & $load
    })
    $refresh.Add_Click({ $timer.Start() })
    $form.Add_Shown({ $timer.Start() })
    [void]$form.ShowDialog()
}

# --- Diagnose ------------------------------------------------------------------------------------------------------
function Show-Diagnose {
    $form = New-Form 'Confab - Diagnose' 720 520
    $box = New-Object System.Windows.Forms.TextBox
    $box.Multiline = $true; $box.ReadOnly = $true; $box.ScrollBars = 'Vertical'; $box.WordWrap = $true
    $box.Font = New-Object System.Drawing.Font('Consolas', 9.5); $box.BackColor = [System.Drawing.Color]::White
    $box.Location = New-Object System.Drawing.Point(12, 12); $box.Size = New-Object System.Drawing.Size(696, 452)
    $form.Controls.Add($box)
    $again = New-Button 'Check again' 12 476; $copy = New-Button 'Copy' 128 476
    $close = New-Button 'Close' 598 476; $close.DialogResult = 'Cancel'; $form.CancelButton = $close
    $form.Controls.AddRange(@($again, $copy, $close))
    $timer = New-Object System.Windows.Forms.Timer; $timer.Interval = 50
    $timer.Add_Tick({
        $timer.Stop(); $box.Text = 'Checking the models, the service, the hotkeys and each connected agent...'; $form.Cursor = 'WaitCursor'; [System.Windows.Forms.Application]::DoEvents()
        $box.Text = ((Invoke-App @('scripts\diagnose.cjs')) -replace "`r?`n", "`r`n"); $box.SelectionStart = 0; $form.Cursor = 'Default'
    })
    $again.Add_Click({ $timer.Start() }); $copy.Add_Click({ [System.Windows.Forms.Clipboard]::SetText($box.Text) })
    $form.Add_Shown({ $timer.Start() })
    [void]$form.ShowDialog()
}

# --- Custom words --------------------------------------------------------------------------------------------------
function Show-Vocabulary {
    $form = New-Form 'Confab - Custom words' 620 568
    $intro = New-Object System.Windows.Forms.Label
    $intro.Text = 'Improve dictation for project names, people, tools or jargon. Saved changes apply on your next dictation.'
    $intro.Location = New-Object System.Drawing.Point(16, 12); $intro.Size = New-Object System.Drawing.Size(588, 32)
    $form.Controls.Add($intro)

    $chkEnabled = New-Object System.Windows.Forms.CheckBox
    $chkEnabled.Text = 'Enable vocabulary biasing and phrase cleanup'
    $chkEnabled.Location = New-Object System.Drawing.Point(16, 48); $chkEnabled.Size = New-Object System.Drawing.Size(588, 22)
    $chkEnabled.Checked = $true
    $form.Controls.Add($chkEnabled)

    $chkBuiltins = New-Object System.Windows.Forms.CheckBox
    $chkBuiltins.Text = 'Include built-in AI and coding words'
    $chkBuiltins.Location = New-Object System.Drawing.Point(34, 72); $chkBuiltins.Size = New-Object System.Drawing.Size(570, 22)
    $chkBuiltins.Checked = $true
    $form.Controls.Add($chkBuiltins)

    $lblTerms = New-Object System.Windows.Forms.Label
    $lblTerms.Text = 'Words to boost (one per line - helps when dictation is close, e.g. MyProject, KubeVirt):'
    $lblTerms.Font = $bold
    $lblTerms.Location = New-Object System.Drawing.Point(16, 104); $lblTerms.Size = New-Object System.Drawing.Size(588, 20)
    $form.Controls.Add($lblTerms)

    $txtTerms = New-Object System.Windows.Forms.TextBox
    $txtTerms.Multiline = $true; $txtTerms.ScrollBars = 'Vertical'; $txtTerms.AcceptsReturn = $true
    $txtTerms.Font = New-Object System.Drawing.Font('Consolas', 9.5)
    $txtTerms.Location = New-Object System.Drawing.Point(16, 128); $txtTerms.Size = New-Object System.Drawing.Size(588, 148)
    $form.Controls.Add($txtTerms)

    $lblRep = New-Object System.Windows.Forms.Label
    $lblRep.Text = 'Always fix recurring mishearings (one per line: wrong -> right, or a, b -> right):'
    $lblRep.Font = $bold
    $lblRep.Location = New-Object System.Drawing.Point(16, 288); $lblRep.Size = New-Object System.Drawing.Size(588, 20)
    $form.Controls.Add($lblRep)

    $lblRepHint = New-Object System.Windows.Forms.Label
    $lblRepHint.Text = 'Use this for names or jargon that still transcribe wrong after boosting (e.g. cube vert, q bert -> KubeVirt).'
    $lblRepHint.ForeColor = [System.Drawing.Color]::DimGray
    $lblRepHint.Location = New-Object System.Drawing.Point(16, 309); $lblRepHint.Size = New-Object System.Drawing.Size(588, 20)
    $form.Controls.Add($lblRepHint)

    $txtRep = New-Object System.Windows.Forms.TextBox
    $txtRep.Multiline = $true; $txtRep.ScrollBars = 'Vertical'; $txtRep.AcceptsReturn = $true
    $txtRep.Font = New-Object System.Drawing.Font('Consolas', 9.5)
    $txtRep.Location = New-Object System.Drawing.Point(16, 333); $txtRep.Size = New-Object System.Drawing.Size(588, 146)
    $form.Controls.Add($txtRep)

    $status = New-Object System.Windows.Forms.Label
    $status.Location = New-Object System.Drawing.Point(16, 488); $status.Size = New-Object System.Drawing.Size(588, 22)
    $status.ForeColor = [System.Drawing.Color]::Firebrick
    $form.Controls.Add($status)

    $save = New-Button 'Save' 386 520 104; $form.Controls.Add($save)
    $cancel = New-Button 'Cancel' 500 520 104; $cancel.DialogResult = 'Cancel'; $form.Controls.Add($cancel); $form.CancelButton = $cancel

    $syncEnabled = {
        $on = $chkEnabled.Checked
        $chkBuiltins.Enabled = $on; $txtTerms.Enabled = $on; $txtRep.Enabled = $on
    }
    $chkEnabled.Add_CheckedChanged($syncEnabled)

    $profileArgs = @(); if ($Profile) { $profileArgs = @('--profile', $Profile) }
    $raw = Invoke-App (@('scripts\vocabulary.cjs', 'get', '--json') + $profileArgs)
    try {
        $data = $raw | ConvertFrom-Json
        if ($data.error) { throw $data.error }
        $chkEnabled.Checked = ($data.enabled -ne $false)
        $chkBuiltins.Checked = ($data.builtins -ne $false)
        if ($data.builtinCount) { $chkBuiltins.Text = "Include built-in AI and coding words ($($data.builtinCount) terms)" }
        if ($data.terms) { $txtTerms.Text = (@($data.terms) -join "`r`n") }
        if ($data.replacements) {
            # Group aliases sharing the same target value as "wrong 1, wrong 2 -> right".
            $byTarget = [ordered]@{}
            foreach ($prop in $data.replacements.PSObject.Properties) {
                $target = [string]$prop.Value
                if (-not $byTarget.Contains($target)) { $byTarget[$target] = New-Object System.Collections.ArrayList }
                [void]$byTarget[$target].Add([string]$prop.Name)
            }
            $lines = @()
            foreach ($entry in $byTarget.GetEnumerator()) {
                $lines += ((@($entry.Value) -join ', ') + ' -> ' + $entry.Key)
            }
            $txtRep.Text = ($lines -join "`r`n")
        }
    } catch {
        $status.Text = 'Could not load current vocabulary: ' + $_.Exception.Message
    }
    & $syncEnabled

    $save.Add_Click({
        $status.Text = ''
        $terms = @()
        foreach ($line in ($txtTerms.Text -split "`r?`n")) {
            $t = $line.Trim()
            if ($t) { $terms += $t }
        }
        $replacements = [ordered]@{}
        $lineNum = 0
        foreach ($line in ($txtRep.Text -split "`r?`n")) {
            $lineNum++
            $s = $line.Trim()
            if (-not $s) { continue }
            $parts = $s -split '\s*(?:->|=>|=)\s*', 2
            if ($parts.Count -ne 2 -or -not $parts[0].Trim() -or -not $parts[1].Trim()) {
                $status.Text = "Line $lineNum in replacements must use: wrong -> right"
                return
            }
            $right = $parts[1].Trim()
            $aliases = @($parts[0] -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
            if (-not $aliases.Count) {
                $status.Text = "Line $lineNum in replacements must use: wrong -> right"
                return
            }
            foreach ($left in $aliases) { $replacements[$left] = $right }
        }
        $payload = [ordered]@{
            enabled = [bool]$chkEnabled.Checked
            builtins = [bool]$chkBuiltins.Checked
            terms = @($terms)
            replacements = $replacements
        }
        $tmp = Join-Path $env:TEMP ('confab-vocab-' + $PID + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.json')
        try {
            [IO.File]::WriteAllText($tmp, ($payload | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
            $resRaw = Invoke-App (@('scripts\vocabulary.cjs', 'set', '--file', $tmp, '--json') + $profileArgs)
            $res = $resRaw | ConvertFrom-Json
            if ($res.error) { $status.Text = 'Could not save: ' + $res.error; return }
            $form.DialogResult = 'OK'
            $form.Close()
        } catch {
            $status.Text = 'Could not save: ' + $_.Exception.Message
        } finally {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    })
    [void]$form.ShowDialog()
}

# --- Uninstall -----------------------------------------------------------------------------------------------------
# The uninstaller asks, shows its progress and the summary itself, so the tray, Settings > Apps and uninstall.cmd all
# open the same windows. It must run as its own process: it stops the service, which ends this one. The copy that setup
# placed in %LOCALAPPDATA%\Confab\uninstaller is used, the app's own copy only if that is missing.
function Show-Uninstall {
    $script = Join-Path $env:LOCALAPPDATA 'Confab\uninstaller\uninstall.ps1'
    if (-not (Test-Path -LiteralPath $script)) { $script = Join-Path $Root 'scripts\uninstall.ps1' }
    Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList @('-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $script + '"'), '-Gui') -WorkingDirectory $env:TEMP -WindowStyle Hidden
}

try {
    switch ($Mode) { 'agents' { Show-Agents } 'diagnose' { Show-Diagnose } 'uninstall' { Show-Uninstall } 'vocabulary' { Show-Vocabulary } }
} catch {
    [void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Confab', 'OK', 'Error')
}
