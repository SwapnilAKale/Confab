# Confab tray windows: Connect agents, Diagnose, Custom words, Voice and Uninstall. Started by the tray (src/pc/resident.cjs)
# with no console window. All work is done by the app's own scripts, run with Confab's Node.js runtime.
param([ValidateSet('agents', 'diagnose', 'uninstall', 'vocabulary', 'voice')][string]$Mode = 'agents', [string]$Node, [string]$Root, [string]$Profile = '')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$font = New-Object System.Drawing.Font('Segoe UI', 9.5)
$bold = New-Object System.Drawing.Font('Segoe UI', 10, [System.Drawing.FontStyle]::Bold)

# Runs one of the app's scripts without freezing the WinForms UI thread (prevents Windows "Not Responding").
$script:activeChildProc = $null
function Invoke-App([string[]]$arguments, [scriptblock]$onTick = $null) {
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $Node
    $info.Arguments = (@((Join-Path $Root $arguments[0])) + $arguments[1..($arguments.Count - 1)] | ForEach-Object { '"' + $_ + '"' }) -join ' '
    $info.UseShellExecute = $false; $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8; $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    $info.WorkingDirectory = $env:TEMP
    $p = [System.Diagnostics.Process]::Start($info)
    $script:activeChildProc = $p
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $lastSec = -1
    try {
        $outTask = $p.StandardOutput.ReadToEndAsync()
        $errTask = $p.StandardError.ReadToEndAsync()
        while (-not ($p.HasExited -and $outTask.IsCompleted -and $errTask.IsCompleted)) {
            [System.Windows.Forms.Application]::DoEvents()
            if ($null -ne $onTick) {
                $sec = [int]$sw.Elapsed.TotalSeconds
                if ($sec -ne $lastSec) {
                    $lastSec = $sec
                    try { & $onTick $sec } catch { }
                }
            }
            [System.Threading.Thread]::Sleep(25)
        }
        $out = $outTask.Result
        $err = $errTask.Result
        if (-not $out.Trim() -and $err) { return $err }
        return $out
    } finally {
        if ($script:activeChildProc -eq $p) { $script:activeChildProc = $null }
        try { $p.Dispose() } catch { }
    }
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
    $f.Add_FormClosing({
        if ($null -ne $script:activeChildProc) {
            try { if (-not $script:activeChildProc.HasExited) { $script:activeChildProc.Kill() } } catch { }
        }
    })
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
    $form = New-Form 'Confab - Custom words' 620 656
    $intro = New-Object System.Windows.Forms.Label
    $intro.Text = 'Improve dictation and read-aloud pronunciation for project names, people, tools or jargon. Saved changes apply right away.'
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
    $txtTerms.Location = New-Object System.Drawing.Point(16, 128); $txtTerms.Size = New-Object System.Drawing.Size(588, 108)
    $form.Controls.Add($txtTerms)

    $lblRep = New-Object System.Windows.Forms.Label
    $lblRep.Text = 'Always fix recurring mishearings (one per line: wrong -> right, or a, b -> right):'
    $lblRep.Font = $bold
    $lblRep.Location = New-Object System.Drawing.Point(16, 246); $lblRep.Size = New-Object System.Drawing.Size(588, 20)
    $form.Controls.Add($lblRep)

    $lblRepHint = New-Object System.Windows.Forms.Label
    $lblRepHint.Text = 'Use this for names or jargon that still transcribe wrong after boosting (e.g. cube vert, q bert -> KubeVirt).'
    $lblRepHint.ForeColor = [System.Drawing.Color]::DimGray
    $lblRepHint.Location = New-Object System.Drawing.Point(16, 267); $lblRepHint.Size = New-Object System.Drawing.Size(588, 20)
    $form.Controls.Add($lblRepHint)

    $txtRep = New-Object System.Windows.Forms.TextBox
    $txtRep.Multiline = $true; $txtRep.ScrollBars = 'Vertical'; $txtRep.AcceptsReturn = $true
    $txtRep.Font = New-Object System.Drawing.Font('Consolas', 9.5)
    $txtRep.Location = New-Object System.Drawing.Point(16, 291); $txtRep.Size = New-Object System.Drawing.Size(588, 108)
    $form.Controls.Add($txtRep)

    $lblPron = New-Object System.Windows.Forms.Label
    $lblPron.Text = 'Read-aloud pronunciations (one per line: written -> how to say it):'
    $lblPron.Font = $bold
    $lblPron.Location = New-Object System.Drawing.Point(16, 410); $lblPron.Size = New-Object System.Drawing.Size(588, 20)
    $form.Controls.Add($lblPron)

    $lblPronHint = New-Object System.Windows.Forms.Label
    $lblPronHint.Text = 'Customises how talk-back speaks terms aloud (e.g. kubectl -> cube control, nginx -> engine X).'
    $lblPronHint.ForeColor = [System.Drawing.Color]::DimGray
    $lblPronHint.Location = New-Object System.Drawing.Point(16, 431); $lblPronHint.Size = New-Object System.Drawing.Size(588, 20)
    $form.Controls.Add($lblPronHint)

    $txtPron = New-Object System.Windows.Forms.TextBox
    $txtPron.Multiline = $true; $txtPron.ScrollBars = 'Vertical'; $txtPron.AcceptsReturn = $true
    $txtPron.Font = New-Object System.Drawing.Font('Consolas', 9.5)
    $txtPron.Location = New-Object System.Drawing.Point(16, 455); $txtPron.Size = New-Object System.Drawing.Size(588, 108)
    $form.Controls.Add($txtPron)

    $status = New-Object System.Windows.Forms.Label
    $status.Location = New-Object System.Drawing.Point(16, 574); $status.Size = New-Object System.Drawing.Size(588, 22)
    $status.ForeColor = [System.Drawing.Color]::Firebrick
    $form.Controls.Add($status)

    $save = New-Button 'Save' 386 606 104; $form.Controls.Add($save)
    $cancel = New-Button 'Cancel' 500 606 104; $cancel.DialogResult = 'Cancel'; $form.Controls.Add($cancel); $form.CancelButton = $cancel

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
        if ($data.pronunciations) {
            $pronLines = @()
            foreach ($prop in $data.pronunciations.PSObject.Properties) {
                $pronLines += ([string]$prop.Name + ' -> ' + [string]$prop.Value)
            }
            $txtPron.Text = ($pronLines -join "`r`n")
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
        $pronunciations = [ordered]@{}
        $pronLineNum = 0
        foreach ($line in ($txtPron.Text -split "`r?`n")) {
            $pronLineNum++
            $s = $line.Trim()
            if (-not $s) { continue }
            $parts = $s -split '\s*(?:->|=>|=)\s*', 2
            if ($parts.Count -ne 2 -or -not $parts[0].Trim() -or -not $parts[1].Trim()) {
                $status.Text = "Line $pronLineNum in pronunciations must use: written -> spoken"
                return
            }
            $pronunciations[$parts[0].Trim()] = $parts[1].Trim()
        }
        $payload = [ordered]@{
            enabled = [bool]$chkEnabled.Checked
            builtins = [bool]$chkBuiltins.Checked
            terms = @($terms)
            replacements = $replacements
            pronunciations = $pronunciations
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

# --- Voice ---------------------------------------------------------------------------------------------------------
function Show-Voice {
    $form = New-Form 'Confab - Voice' 660 356
    $intro = New-Object System.Windows.Forms.Label
    $intro.Text = 'Click any voice to hear a sample sentence, then click Use on the right to switch to it. Changes apply right away.'
    $intro.Location = New-Object System.Drawing.Point(16, 12); $intro.Size = New-Object System.Drawing.Size(628, 34)
    $form.Controls.Add($intro)

    $sampleLabel = New-Object System.Windows.Forms.Label
    $sampleLabel.Location = New-Object System.Drawing.Point(16, 50); $sampleLabel.Size = New-Object System.Drawing.Size(446, 22)
    $sampleLabel.ForeColor = [System.Drawing.Color]::DimGray
    $form.Controls.Add($sampleLabel)

    $speedText = New-Object System.Windows.Forms.Label
    $speedText.Text = 'Speed:'; $speedText.Font = $bold
    $speedText.Location = New-Object System.Drawing.Point(474, 50); $speedText.Size = New-Object System.Drawing.Size(54, 22)
    $form.Controls.Add($speedText)

    $speedBox = New-Object System.Windows.Forms.ComboBox
    $speedBox.DropDownStyle = 'DropDownList'
    $speedBox.Location = New-Object System.Drawing.Point(532, 46); $speedBox.Size = New-Object System.Drawing.Size(112, 26)
    $form.Controls.Add($speedBox)

    $panel = New-Object System.Windows.Forms.FlowLayoutPanel
    $panel.Location = New-Object System.Drawing.Point(12, 80); $panel.Size = New-Object System.Drawing.Size(636, 214)
    $panel.FlowDirection = 'TopDown'; $panel.WrapContents = $false; $panel.AutoScroll = $true; $panel.BorderStyle = 'FixedSingle'
    $form.Controls.Add($panel)

    $status = New-Object System.Windows.Forms.Label
    $status.Location = New-Object System.Drawing.Point(16, 314); $status.Size = New-Object System.Drawing.Size(506, 24)
    $status.ForeColor = [System.Drawing.Color]::DimGray
    $form.Controls.Add($status)

    $close = New-Button 'Close' 538 308; $close.DialogResult = 'Cancel'; $form.Controls.Add($close); $form.CancelButton = $close

    $profileArgs = @(); if ($Profile) { $profileArgs = @('--profile', $Profile) }
    $script:activeVoice = 'ljspeech'
    $script:activeSpeed = 1.0
    $script:previewingVoice = $null
    $script:rowsById = @{}
    $script:speedValues = @()
    $script:loadingSpeed = $true

    $refreshRowStates = {
        foreach ($id in $script:rowsById.Keys) {
            $item = $script:rowsById[$id]
            $isActive = ($id -eq $script:activeVoice)
            $isPreview = ($id -eq $script:previewingVoice)
            if ($isActive) {
                $item.Row.BackColor = [System.Drawing.Color]::FromArgb(236, 248, 238)
                $item.Badge.Text = 'In use'
                $item.Badge.ForeColor = [System.Drawing.Color]::ForestGreen
                $item.Button.Text = 'In use'
                $item.Button.Enabled = $false
            } elseif ($isPreview) {
                $item.Row.BackColor = [System.Drawing.Color]::FromArgb(236, 243, 255)
                $item.Badge.Text = 'Playing...'
                $item.Badge.ForeColor = [System.Drawing.Color]::RoyalBlue
                $item.Button.Text = 'Use'
                $item.Button.Enabled = $true
            } else {
                $item.Row.BackColor = [System.Drawing.SystemColors]::Window
                $item.Badge.Text = ''
                $item.Button.Text = 'Use'
                $item.Button.Enabled = $true
            }
        }
    }

    $playVoice = {
        param([string]$voiceId, [string]$voiceTitle)
        $script:previewingVoice = $voiceId
        & $refreshRowStates
        $status.ForeColor = [System.Drawing.Color]::DimGray
        $status.Text = 'Playing ' + $voiceTitle + '...'
        [System.Windows.Forms.Application]::DoEvents()
        $raw = Invoke-App (@('scripts\voice.cjs', 'preview', '--voice', $voiceId, '--speed', ([string]$script:activeSpeed), '--json') + $profileArgs)
        try { $r = $raw | ConvertFrom-Json } catch { $r = [pscustomobject]@{ ok = $false; error = $raw } }
        if ($r.ok -ne $true) {
            $status.ForeColor = [System.Drawing.Color]::Firebrick
            $status.Text = 'Could not preview voice: ' + ($r.error)
        }
    }

    $useVoice = {
        param([string]$voiceId, [string]$voiceTitle)
        $status.ForeColor = [System.Drawing.Color]::DimGray
        $status.Text = 'Switching to ' + $voiceTitle + '...'
        [System.Windows.Forms.Application]::DoEvents()
        $raw = Invoke-App (@('scripts\voice.cjs', 'set', '--voice', $voiceId, '--speed', ([string]$script:activeSpeed), '--json') + $profileArgs)
        try { $r = $raw | ConvertFrom-Json } catch { $r = [pscustomobject]@{ ok = $false; error = $raw } }
        if ($r.ok -ne $true) {
            $status.ForeColor = [System.Drawing.Color]::Firebrick
            $status.Text = 'Could not save voice: ' + ($r.error)
            return
        }
        $script:activeVoice = [string]$r.tts.voice
        $script:previewingVoice = $null
        & $refreshRowStates
        $status.ForeColor = [System.Drawing.Color]::ForestGreen
        $status.Text = 'Using ' + $voiceTitle + '.'
    }

    $raw = Invoke-App (@('scripts\voice.cjs', 'get', '--json') + $profileArgs)
    try {
        $data = $raw | ConvertFrom-Json
        if ($data.error) { throw $data.error }
        $script:activeVoice = [string]$data.tts.voice
        $script:activeSpeed = [double]$data.tts.speed
        $sampleLabel.Text = 'Sample: "' + $data.sampleText + '"'
        $script:speedValues = @($data.speeds)
        $selIdx = 0
        for ($i = 0; $i -lt $script:speedValues.Count; $i++) {
            $sv = [double]$script:speedValues[$i]
            [void]$speedBox.Items.Add(([string]$sv) + 'x')
            if ([math]::Abs($sv - $script:activeSpeed) -lt 0.001) { $selIdx = $i }
        }
        if ($speedBox.Items.Count -gt 0) { $speedBox.SelectedIndex = $selIdx }
        $script:loadingSpeed = $false

        $panel.SuspendLayout()
        $lastGroup = ''
        foreach ($v in $data.voices) {
            if ($v.group -ne $lastGroup) {
                $lastGroup = [string]$v.group
                $hdr = New-Object System.Windows.Forms.Label
                $hdr.Text = $lastGroup; $hdr.Font = $bold; $hdr.ForeColor = [System.Drawing.Color]::DimGray
                $hdr.Size = New-Object System.Drawing.Size(598, 22); $hdr.Margin = New-Object System.Windows.Forms.Padding(8, 10, 4, 2)
                $panel.Controls.Add($hdr)
            }
            $row = New-Object System.Windows.Forms.Panel
            $row.Size = New-Object System.Drawing.Size(602, 38); $row.Margin = New-Object System.Windows.Forms.Padding(6, 2, 4, 2)
            $row.BorderStyle = 'FixedSingle'; $row.Cursor = [System.Windows.Forms.Cursors]::Hand

            $nameLbl = New-Object System.Windows.Forms.Label
            $nameLbl.Text = [string]$v.name; $nameLbl.Font = $bold
            $nameLbl.Location = New-Object System.Drawing.Point(10, 9); $nameLbl.Size = New-Object System.Drawing.Size(150, 20)
            $nameLbl.Cursor = [System.Windows.Forms.Cursors]::Hand

            $groupLbl = New-Object System.Windows.Forms.Label
            $groupLbl.Text = [string]$v.group; $groupLbl.ForeColor = [System.Drawing.Color]::DimGray
            $groupLbl.Location = New-Object System.Drawing.Point(164, 10); $groupLbl.Size = New-Object System.Drawing.Size(130, 18)
            $groupLbl.Cursor = [System.Windows.Forms.Cursors]::Hand

            $badgeLbl = New-Object System.Windows.Forms.Label
            $badgeLbl.Text = ''; $badgeLbl.Font = $bold
            $badgeLbl.Location = New-Object System.Drawing.Point(306, 10); $badgeLbl.Size = New-Object System.Drawing.Size(176, 18)
            $badgeLbl.Cursor = [System.Windows.Forms.Cursors]::Hand

            $useBtn = New-Button 'Use' 496 4 96
            $useBtn.Cursor = [System.Windows.Forms.Cursors]::Default

            $meta = @([string]$v.id, ([string]$v.name + ' (' + [string]$v.group + ')'))
            $row.Tag = $meta; $nameLbl.Tag = $meta; $groupLbl.Tag = $meta; $badgeLbl.Tag = $meta; $useBtn.Tag = $meta

            $clickPreview = {
                $vid, $vtitle = $this.Tag
                & $playVoice $vid $vtitle
            }
            $row.Add_Click($clickPreview)
            $nameLbl.Add_Click($clickPreview)
            $groupLbl.Add_Click($clickPreview)
            $badgeLbl.Add_Click($clickPreview)
            $useBtn.Add_Click({
                $vid, $vtitle = $this.Tag
                & $useVoice $vid $vtitle
            })

            $row.Controls.AddRange(@($nameLbl, $groupLbl, $badgeLbl, $useBtn))
            $panel.Controls.Add($row)
            $script:rowsById[[string]$v.id] = @{ Row = $row; Badge = $badgeLbl; Button = $useBtn }
        }
        $panel.ResumeLayout()
        & $refreshRowStates
    } catch {
        $status.ForeColor = [System.Drawing.Color]::Firebrick
        $status.Text = 'Could not load voices: ' + $_.Exception.Message
    }

    $speedBox.Add_SelectedIndexChanged({
        if ($script:loadingSpeed -or $speedBox.SelectedIndex -lt 0) { return }
        $script:activeSpeed = [double]$script:speedValues[$speedBox.SelectedIndex]
        $raw = Invoke-App (@('scripts\voice.cjs', 'set', '--speed', ([string]$script:activeSpeed), '--json') + $profileArgs)
        try { $r = $raw | ConvertFrom-Json } catch { $r = [pscustomobject]@{ ok = $false; error = $raw } }
        if ($r.ok -eq $true) {
            $status.ForeColor = [System.Drawing.Color]::DimGray
            $status.Text = 'Speed set to ' + ([string]$script:activeSpeed) + 'x.'
            $targetId = if ($script:previewingVoice) { $script:previewingVoice } else { $script:activeVoice }
            $targetMeta = $script:rowsById[$targetId].Row.Tag
            if ($targetMeta) { & $playVoice $targetMeta[0] $targetMeta[1] }
        } else {
            $status.ForeColor = [System.Drawing.Color]::Firebrick
            $status.Text = 'Could not save speed: ' + ($r.error)
        }
    })

    $form.Add_FormClosed({
        try { [void](Invoke-App (@('scripts\voice.cjs', 'preview', '--stop', '--json') + $profileArgs)) } catch { }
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
    switch ($Mode) { 'agents' { Show-Agents } 'diagnose' { Show-Diagnose } 'uninstall' { Show-Uninstall } 'vocabulary' { Show-Vocabulary } 'voice' { Show-Voice } }
} catch {
    [void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Confab', 'OK', 'Error')
}
