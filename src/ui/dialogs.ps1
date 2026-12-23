# Confab tray windows: Connect agents, Diagnose, Custom words, Voice, Prompt mode, Language and Uninstall. Started by the tray (src/pc/resident.cjs)
# with no console window. All work is done by the app's own scripts, run with Confab's Node.js runtime.
param([ValidateSet('agents', 'diagnose', 'uninstall', 'vocabulary', 'voice', 'prompt', 'language')][string]$Mode = 'agents', [string]$Node, [string]$Root, [string]$Profile = '')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$font = New-Object System.Drawing.Font('Segoe UI', 9.5)
$bold = New-Object System.Drawing.Font('Segoe UI', 10, [System.Drawing.FontStyle]::Bold)

# Runs one of the app's scripts without freezing the WinForms UI thread (prevents Windows "Not Responding" during long local LLM loads/rewrites).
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

# --- Prompt mode ---------------------------------------------------------------------------------------------------
function Show-Prompt {
    $form = New-Form 'Confab - Prompt mode' 660 592
    $intro = New-Object System.Windows.Forms.Label
    $intro.Text = 'Optional: press Ctrl+Shift+9 to speak freely, fix dictation mistakes, and rewrite your thoughts into a clean prompt before pasting. Off by default - nothing leaves your PC unless you enable this and add your own API key.'
    $intro.Location = New-Object System.Drawing.Point(16, 12); $intro.Size = New-Object System.Drawing.Size(628, 38)
    $form.Controls.Add($intro)

    $chkEnabled = New-Object System.Windows.Forms.CheckBox
    $chkEnabled.Text = 'Enable Prompt Engineering Mode (Ctrl+Shift+9)'; $chkEnabled.Font = $bold
    $chkEnabled.Location = New-Object System.Drawing.Point(16, 56); $chkEnabled.Size = New-Object System.Drawing.Size(600, 24)
    $form.Controls.Add($chkEnabled)

    $lblProv = New-Object System.Windows.Forms.Label
    $lblProv.Text = 'Provider:'; $lblProv.Font = $bold
    $lblProv.Location = New-Object System.Drawing.Point(16, 92); $lblProv.Size = New-Object System.Drawing.Size(110, 22)
    $form.Controls.Add($lblProv)

    $cboProvider = New-Object System.Windows.Forms.ComboBox
    $cboProvider.DropDownStyle = 'DropDownList'
    $cboProvider.Location = New-Object System.Drawing.Point(132, 88); $cboProvider.Size = New-Object System.Drawing.Size(506, 26)
    $form.Controls.Add($cboProvider)

    $lblKey = New-Object System.Windows.Forms.Label
    $lblKey.Text = 'API key:'; $lblKey.Font = $bold
    $lblKey.Location = New-Object System.Drawing.Point(16, 126); $lblKey.Size = New-Object System.Drawing.Size(110, 22)
    $form.Controls.Add($lblKey)

    $txtKey = New-Object System.Windows.Forms.TextBox
    $txtKey.UseSystemPasswordChar = $true
    $txtKey.Font = New-Object System.Drawing.Font('Consolas', 9.5)
    $txtKey.Location = New-Object System.Drawing.Point(132, 122); $txtKey.Size = New-Object System.Drawing.Size(364, 24)
    $form.Controls.Add($txtKey)

    $chkClearKey = New-Object System.Windows.Forms.CheckBox
    $chkClearKey.Text = 'Clear saved key'
    $chkClearKey.Location = New-Object System.Drawing.Point(506, 124); $chkClearKey.Size = New-Object System.Drawing.Size(134, 22)
    $form.Controls.Add($chkClearKey)

    $lblKeyHint = New-Object System.Windows.Forms.Label
    $lblKeyHint.ForeColor = [System.Drawing.Color]::DimGray
    $lblKeyHint.Location = New-Object System.Drawing.Point(132, 150); $lblKeyHint.Size = New-Object System.Drawing.Size(506, 20)
    $form.Controls.Add($lblKeyHint)

    $lblModel = New-Object System.Windows.Forms.Label
    $lblModel.Text = 'Model:'; $lblModel.Font = $bold
    $lblModel.Location = New-Object System.Drawing.Point(16, 182); $lblModel.Size = New-Object System.Drawing.Size(110, 22)
    $form.Controls.Add($lblModel)

    $cboModel = New-Object System.Windows.Forms.ComboBox
    $cboModel.DropDownStyle = 'DropDownList'
    $cboModel.DropDownWidth = 440
    $cboModel.Font = New-Object System.Drawing.Font('Consolas', 9.5)
    $cboModel.Location = New-Object System.Drawing.Point(132, 178); $cboModel.Size = New-Object System.Drawing.Size(324, 26)
    $form.Controls.Add($cboModel)

    $btnLoadModels = New-Button 'Connect && load models' 464 176 174
    $form.Controls.Add($btnLoadModels)

    $lblModelHint = New-Object System.Windows.Forms.Label
    $lblModelHint.ForeColor = [System.Drawing.Color]::DimGray
    $lblModelHint.Location = New-Object System.Drawing.Point(132, 208); $lblModelHint.Size = New-Object System.Drawing.Size(506, 48)
    $form.Controls.Add($lblModelHint)

    $lblExtra = New-Object System.Windows.Forms.Label
    $lblExtra.Text = 'Extra instructions (optional - e.g. preferred style, stack, or formatting):'; $lblExtra.Font = $bold
    $lblExtra.Location = New-Object System.Drawing.Point(16, 262); $lblExtra.Size = New-Object System.Drawing.Size(622, 20)
    $form.Controls.Add($lblExtra)

    $txtExtra = New-Object System.Windows.Forms.TextBox
    $txtExtra.Multiline = $true; $txtExtra.ScrollBars = 'Vertical'; $txtExtra.AcceptsReturn = $true
    $txtExtra.Location = New-Object System.Drawing.Point(16, 286); $txtExtra.Size = New-Object System.Drawing.Size(622, 68)
    $form.Controls.Add($txtExtra)

    $lblTest = New-Object System.Windows.Forms.Label
    $lblTest.Text = 'Prompt rewrite preview:'; $lblTest.Font = $bold
    $lblTest.Location = New-Object System.Drawing.Point(16, 364); $lblTest.Size = New-Object System.Drawing.Size(622, 20)
    $form.Controls.Add($lblTest)

    $txtTestOut = New-Object System.Windows.Forms.TextBox
    $txtTestOut.Multiline = $true; $txtTestOut.ReadOnly = $true; $txtTestOut.ScrollBars = 'Vertical'
    $txtTestOut.BackColor = [System.Drawing.SystemColors]::ControlLightLight
    $txtTestOut.Location = New-Object System.Drawing.Point(16, 388); $txtTestOut.Size = New-Object System.Drawing.Size(622, 94)
    $form.Controls.Add($txtTestOut)

    $status = New-Object System.Windows.Forms.Label
    $status.Location = New-Object System.Drawing.Point(16, 490); $status.Size = New-Object System.Drawing.Size(622, 38)
    $status.ForeColor = [System.Drawing.Color]::DimGray
    $form.Controls.Add($status)

    $btnTest = New-Button 'Test prompt' 16 538 126; $form.Controls.Add($btnTest)
    $save = New-Button 'Save' 418 538 104; $form.Controls.Add($save)
    $cancel = New-Button 'Cancel' 532 538 104; $cancel.DialogResult = 'Cancel'; $form.Controls.Add($cancel); $form.CancelButton = $cancel

    $profileArgs = @(); if ($Profile) { $profileArgs = @('--profile', $Profile) }
    $script:providers = @()
    $script:hasKeyMap = @{}
    $script:modelIds = @()
    $script:modelHints = @{}
    $script:savedModelHint = $null
    $script:loadingPrompt = $true
    $script:savedProvider = 'none'
    $script:savedModel = ''
    $script:loadedModelsFor = ''
    $script:lastLoadedList = @()
    $script:SAVED_KEY_SENTINEL = '__CONFAB_SAVED_KEY_PLACEHOLDER__'
    $script:keyModified = $false
    $script:settingKey = $false

    $setKeyBox = {
        param([string]$val, [bool]$modified)
        $script:settingKey = $true
        $txtKey.Text = $val
        $script:keyModified = $modified
        $script:settingKey = $false
    }

    $selectedProvider = {
        $idx = $cboProvider.SelectedIndex
        if ($idx -lt 0 -or $idx -ge $script:providers.Count) { return $null }
        return $script:providers[$idx]
    }

    $selectedModel = {
        $idx = $cboModel.SelectedIndex
        if ($idx -lt 0 -or $idx -ge $script:modelIds.Count) { return '' }
        return [string]$script:modelIds[$idx]
    }

    $populateModels = {
        param([string[]]$models, [string]$preferModel)
        $cboModel.Items.Clear()
        $ids = New-Object System.Collections.Generic.List[string]
        foreach ($m in $models) {
            if ($m) {
                $id = [string]$m
                $ids.Add($id)
                $label = $id
                if ($script:modelHints.ContainsKey($id)) {
                    $badge = [string]$script:modelHints[$id].badge
                    if ($badge) { $label = $id + '  [' + $badge + ']' }
                }
                [void]$cboModel.Items.Add($label)
            }
        }
        $script:modelIds = @($ids.ToArray())
        if ($cboModel.Items.Count -gt 0) {
            $pick = 0
            if ($preferModel) {
                for ($i = 0; $i -lt $script:modelIds.Count; $i++) {
                    if ($script:modelIds[$i] -eq $preferModel) { $pick = $i; break }
                }
            }
            $cboModel.SelectedIndex = $pick
        }
    }

    $syncControls = {
        $on = $chkEnabled.Checked
        $p = & $selectedProvider
        $hasModel = ($cboModel.Items.Count -gt 0 -and $cboModel.SelectedIndex -ge 0)
        $curModel = & $selectedModel
        $cboProvider.Enabled = $on
        $txtExtra.Enabled = $on
        $btnLoadModels.Enabled = $on -and ($null -ne $p)
        $cboModel.Enabled = $on -and $hasModel
        $btnTest.Enabled = $on -and ($null -ne $p) -and $hasModel
        if ($null -ne $p) {
            $hasSaved = ($script:hasKeyMap.ContainsKey([string]$p.id) -and $script:hasKeyMap[[string]$p.id])
            $isLoaded = ($script:loadedModelsFor -eq [string]$p.id)
            $btnLoadModels.Text = if ($isLoaded -or $hasModel) { 'Refresh models' } else { 'Connect && load models' }
            $txtKey.Enabled = $on
            $chkClearKey.Enabled = $on -and $hasSaved
            if (-not $hasSaved) { $chkClearKey.Checked = $false }
            if ($chkClearKey.Checked) {
                $lblKeyHint.ForeColor = [System.Drawing.Color]::Firebrick
                $lblKeyHint.Text = 'Saved API key will be removed when you click Save.'
            } elseif ($hasSaved -and (-not $script:keyModified)) {
                $lblKeyHint.ForeColor = [System.Drawing.Color]::ForestGreen
                $lblKeyHint.Text = 'API key loaded and saved permanently. Type or paste to replace.'
            } elseif ($script:keyModified -and $txtKey.Text.Trim()) {
                $lblKeyHint.ForeColor = [System.Drawing.Color]::DimGray
                $lblKeyHint.Text = 'New API key entered - saved automatically on Connect, Test, or Save.'
            } else {
                $lblKeyHint.ForeColor = [System.Drawing.Color]::DarkGoldenrod
                $lblKeyHint.Text = 'No API key loaded for ' + [string]$p.label + '. Paste your key and click Connect & load models.'
            }
            if ($hasModel) {
                $hintObj = $null
                if ($curModel -and $script:modelHints.ContainsKey($curModel)) {
                    $hintObj = $script:modelHints[$curModel]
                } elseif (-not $isLoaded -and $curModel -eq $script:savedModel -and $null -ne $script:savedModelHint) {
                    $hintObj = $script:savedModelHint
                }
                if ($null -ne $hintObj -and $hintObj.note) {
                    $lblModelHint.Text = [string]$hintObj.note
                    if ([string]$hintObj.level -eq 'best') { $lblModelHint.ForeColor = [System.Drawing.Color]::ForestGreen }
                    elseif ([string]$hintObj.level -eq 'good') { $lblModelHint.ForeColor = [System.Drawing.Color]::FromArgb(20, 95, 165) }
                    elseif ([string]$hintObj.level -eq 'warn') { $lblModelHint.ForeColor = [System.Drawing.Color]::DarkGoldenrod }
                    else { $lblModelHint.ForeColor = [System.Drawing.Color]::DimGray }
                } else {
                    $lblModelHint.ForeColor = [System.Drawing.Color]::DimGray
                    $lblModelHint.Text = if ($isLoaded) { ([string]$cboModel.Items.Count) + ' model(s) loaded. Recommended models are listed first.' } else { 'Using saved model. Click Refresh models to check available models.' }
                }
            } else {
                $lblModelHint.ForeColor = [System.Drawing.Color]::DimGray
                $lblModelHint.Text = 'Click "Connect & load models" to verify your API key and list available models.'
            }
        } else {
            $btnLoadModels.Text = 'Connect && load models'
            $txtKey.Enabled = $false; $chkClearKey.Enabled = $false
            $lblKeyHint.Text = ''; $lblModelHint.Text = ''
        }
    }

    $applyProviderDefaults = {
        $p = & $selectedProvider
        if ($null -eq $p) { return }
        $script:loadedModelsFor = ''
        $script:modelHints = @{}
        $script:lastLoadedList = @()
        if ([string]$p.id -eq $script:savedProvider -and $script:savedModel) {
            & $populateModels @($script:savedModel) $script:savedModel
        } else {
            $script:modelIds = @()
            $cboModel.Items.Clear()
        }
        $hasSaved = ($script:hasKeyMap.ContainsKey([string]$p.id) -and $script:hasKeyMap[[string]$p.id])
        if ($hasSaved) { & $setKeyBox $script:SAVED_KEY_SENTINEL $false }
        else { & $setKeyBox '' $false }
        $chkClearKey.Checked = $false
        $status.Text = ''
        & $syncControls
    }

    $buildPayload = {
        $p = & $selectedProvider
        $provId = if ($null -ne $p) { [string]$p.id } else { 'none' }
        $enteredKey = if ($script:keyModified -and $txtKey.Text.Trim() -ne $script:SAVED_KEY_SENTINEL) { $txtKey.Text.Trim() } else { '' }
        return [ordered]@{
            enabled = [bool]$chkEnabled.Checked
            provider = $provId
            model = (& $selectedModel)
            extraInstructions = $txtExtra.Text.Trim()
            apiKey = $enteredKey
            clearApiKey = [bool]$chkClearKey.Checked
        }
    }

    $raw = Invoke-App (@('scripts\prompt.cjs', 'get', '--json') + $profileArgs)
    try {
        $data = $raw | ConvertFrom-Json
        if ($data.error) { throw $data.error }
        $script:providers = @($data.providers)
        if ($data.hasApiKeyByProvider) {
            foreach ($prop in $data.hasApiKeyByProvider.PSObject.Properties) {
                $script:hasKeyMap[[string]$prop.Name] = [bool]$prop.Value
            }
        }
        foreach ($p in $script:providers) {
            [void]$cboProvider.Items.Add([string]$p.label)
        }
        $script:savedProvider = [string]$data.prompt.provider
        $script:savedModel = [string]$data.prompt.model
        $script:savedModelHint = $data.savedModelHint
        $chkEnabled.Checked = ($data.prompt.enabled -eq $true)
        $txtExtra.Text = [string]$data.prompt.extraInstructions
        $selIdx = -1
        for ($i = 0; $i -lt $script:providers.Count; $i++) {
            if ([string]$script:providers[$i].id -eq $script:savedProvider) { $selIdx = $i; break }
        }
        if ($selIdx -lt 0) {
            for ($i = 0; $i -lt $script:providers.Count; $i++) {
                $pidKey = [string]$script:providers[$i].id
                if ($script:hasKeyMap.ContainsKey($pidKey) -and $script:hasKeyMap[$pidKey]) { $selIdx = $i; break }
            }
        }
        if ($selIdx -lt 0) { $selIdx = 0 }
        if ($cboProvider.Items.Count -gt 0) { $cboProvider.SelectedIndex = $selIdx }
        $script:loadingPrompt = $false
        & $applyProviderDefaults
        $txtTestOut.Text = '1. Pick a provider and enter your API key. 2. Click "Connect & load models". 3. Pick a recommended model and click "Test prompt".'
    } catch {
        $script:loadingPrompt = $false
        $status.ForeColor = [System.Drawing.Color]::Firebrick
        $status.Text = 'Could not load Prompt mode settings: ' + $_.Exception.Message
    }

    $chkEnabled.Add_CheckedChanged($syncControls)
    $cboProvider.Add_SelectedIndexChanged({
        if (-not $script:loadingPrompt) { & $applyProviderDefaults }
    })
    $cboModel.Add_SelectedIndexChanged($syncControls)
    $txtKey.Add_TextChanged({
        if (-not $script:settingKey) {
            $script:keyModified = $true
            if ($chkClearKey.Checked -and $txtKey.Text.Trim()) { $chkClearKey.Checked = $false }
            & $syncControls
        }
    })
    $txtKey.Add_Enter({
        if (-not $script:keyModified -and $txtKey.Text -eq $script:SAVED_KEY_SENTINEL) { $txtKey.SelectAll() }
    })
    $txtKey.Add_Click({
        if (-not $script:keyModified -and $txtKey.Text -eq $script:SAVED_KEY_SENTINEL) { $txtKey.SelectAll() }
    })
    $chkClearKey.Add_CheckedChanged({
        if ($script:loadingPrompt) { return }
        $p = & $selectedProvider
        if ($chkClearKey.Checked) {
            & $setKeyBox '' $true
        } elseif (-not $txtKey.Text.Trim() -and $null -ne $p -and $script:hasKeyMap.ContainsKey([string]$p.id) -and $script:hasKeyMap[[string]$p.id]) {
            & $setKeyBox $script:SAVED_KEY_SENTINEL $false
        }
        & $syncControls
    })

    $btnLoadModels.Add_Click({
        $p = & $selectedProvider
        if ($null -eq $p) { return }
        $wasLoaded = ($script:loadedModelsFor -eq [string]$p.id)
        $prevList = @($script:lastLoadedList)
        $status.ForeColor = [System.Drawing.Color]::DimGray
        $status.Text = if ($wasLoaded) { 'Refreshing models from ' + [string]$p.label + '...' } else { 'Connecting to ' + [string]$p.label + ' and loading models...' }
        $btnLoadModels.Enabled = $false; $btnTest.Enabled = $false; $save.Enabled = $false
        [System.Windows.Forms.Application]::DoEvents()
        $payload = & $buildPayload
        $payload.enabled = $true
        $payload.provider = [string]$p.id
        $prefer = if (& $selectedModel) { & $selectedModel } elseif ([string]$p.id -eq $script:savedProvider -and $script:savedModel) { $script:savedModel } else { '' }
        $tmp = Join-Path $env:TEMP ('confab-prompt-models-' + $PID + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.json')
        try {
            [IO.File]::WriteAllText($tmp, ($payload | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
            $resRaw = Invoke-App (@('scripts\prompt.cjs', 'models', '--file', $tmp, '--json') + $profileArgs)
            $res = $resRaw | ConvertFrom-Json
            if ($res.ok -eq $true -and $res.models -and @($res.models).Count -gt 0) {
                $modelsArr = @($res.models | ForEach-Object { [string]$_ })
                $script:modelHints = @{}
                if ($res.modelHints) {
                    foreach ($prop in $res.modelHints.PSObject.Properties) {
                        $script:modelHints[[string]$prop.Name] = $prop.Value
                    }
                }
                $newOnes = @()
                if ($wasLoaded -and $prevList.Count -gt 0) {
                    $newOnes = @($modelsArr | Where-Object { $prevList -notcontains $_ })
                }
                $script:loadedModelsFor = [string]$p.id
                $script:lastLoadedList = $modelsArr
                if ($res.keySaved -eq $true) {
                    $script:hasKeyMap[[string]$p.id] = $true
                    $chkClearKey.Checked = $false
                    & $setKeyBox $script:SAVED_KEY_SENTINEL $false
                }
                $pickModel = if ($newOnes.Count -eq 1) { $newOnes[0] } else { $prefer }
                & $populateModels $modelsArr $pickModel
                $status.ForeColor = [System.Drawing.Color]::ForestGreen
                $verb = if ($wasLoaded) { 'Refreshed ' } else { 'Connected to ' }
                $extraNew = if ($newOnes.Count -gt 0) { ' (+' + ([string]$newOnes.Count) + ' new: ' + ($newOnes -join ', ') + ')' } else { '' }
                $recNote = if ($res.recommendedModel) { ' Recommended: ' + [string]$res.recommendedModel + '.' } else { '' }
                $status.Text = $verb + [string]$p.label + ' (' + ([string]$res.ms) + ' ms) - ' + ([string]$modelsArr.Count) + ' model(s)' + $extraNew + '.' + $recNote
            } else {
                $script:loadedModelsFor = ''
                $script:modelIds = @()
                $script:modelHints = @{}
                $script:lastLoadedList = @()
                $cboModel.Items.Clear()
                $status.ForeColor = [System.Drawing.Color]::Firebrick
                $status.Text = [string]$res.error
            }
        } catch {
            $script:loadedModelsFor = ''
            $script:modelIds = @()
            $script:modelHints = @{}
            $script:lastLoadedList = @()
            $cboModel.Items.Clear()
            $status.ForeColor = [System.Drawing.Color]::Firebrick
            $status.Text = 'Connection failed: ' + $_.Exception.Message
        } finally {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
            $save.Enabled = $true
            & $syncControls
        }
    })

    $btnTest.Add_Click({
        $p = & $selectedProvider
        $m = & $selectedModel
        if ($null -eq $p -or -not $m) {
            $status.ForeColor = [System.Drawing.Color]::Firebrick
            $status.Text = 'Click "Connect & load models" and select a model first.'
            return
        }
        $btnLoadModels.Enabled = $false; $btnTest.Enabled = $false; $save.Enabled = $false
        $payload = & $buildPayload
        $payload.enabled = $true
        $payload.provider = [string]$p.id
        $tmp = Join-Path $env:TEMP ('confab-prompt-test-' + $PID + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.json')
        try {
            $status.ForeColor = [System.Drawing.Color]::DimGray
            $status.Text = 'Testing ' + [string]$p.label + ' (' + $m + ')...'
            $txtTestOut.Text = 'Sending sample dictation...'
            [System.Windows.Forms.Application]::DoEvents()
            [IO.File]::WriteAllText($tmp, ($payload | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
            $baseRewriteMsg = $status.Text
            $resRaw = Invoke-App (@('scripts\prompt.cjs', 'test', '--file', $tmp, '--json') + $profileArgs) {
                param($sec)
                if ($sec -ge 1) { $status.Text = $baseRewriteMsg + ' ' + ([string]$sec) + 's' }
            }
            if ($form.IsDisposed) { return }
            $res = $resRaw | ConvertFrom-Json
            if ($res.ok -eq $true) {
                if ($res.keySaved -eq $true) {
                    $script:hasKeyMap[[string]$p.id] = $true
                    $chkClearKey.Checked = $false
                    & $setKeyBox $script:SAVED_KEY_SENTINEL $false
                }
                $genSec = [math]::Round(([double]$res.ms) / 1000.0, 1)
                $status.ForeColor = [System.Drawing.Color]::ForestGreen
                $status.Text = 'Prompt rewrite succeeded in ' + ([string]$genSec) + 's.'
                $txtTestOut.Text = ([string]$res.text) -replace "`r?`n", "`r`n"
            } else {
                $status.ForeColor = [System.Drawing.Color]::Firebrick
                $status.Text = 'Test failed: ' + [string]$res.error
                $txtTestOut.Text = ''
            }
        } catch {
            $status.ForeColor = [System.Drawing.Color]::Firebrick
            $status.Text = 'Test failed: ' + $_.Exception.Message
            $txtTestOut.Text = ''
        } finally {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
            $save.Enabled = $true
            & $syncControls
        }
    })

    $save.Add_Click({
        $status.Text = ''
        $payload = & $buildPayload
        if ($payload.enabled -and -not $payload.model) {
            $status.ForeColor = [System.Drawing.Color]::Firebrick
            $status.Text = 'Click "Connect & load models" and select a model before saving.'
            return
        }
        $tmp = Join-Path $env:TEMP ('confab-prompt-' + $PID + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.json')
        try {
            [IO.File]::WriteAllText($tmp, ($payload | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
            $resRaw = Invoke-App (@('scripts\prompt.cjs', 'set', '--file', $tmp, '--json') + $profileArgs)
            $res = $resRaw | ConvertFrom-Json
            if ($res.ok -ne $true) {
                $status.ForeColor = [System.Drawing.Color]::Firebrick
                $status.Text = 'Could not save: ' + [string]$res.error
                return
            }
            $form.DialogResult = 'OK'
            $form.Close()
        } catch {
            $status.ForeColor = [System.Drawing.Color]::Firebrick
            $status.Text = 'Could not save: ' + $_.Exception.Message
        } finally {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    })

    [void]$form.ShowDialog()
}

# --- Language ------------------------------------------------------------------------------------------------------
function Invoke-AppProgress([string[]]$arguments, [scriptblock]$onProgress = $null) {
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $Node
    $info.Arguments = (@((Join-Path $Root $arguments[0])) + $arguments[1..($arguments.Count - 1)] | ForEach-Object { '"' + $_ + '"' }) -join ' '
    $info.UseShellExecute = $false; $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8; $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    $info.WorkingDirectory = $env:TEMP
    $p = [System.Diagnostics.Process]::Start($info)
    $script:activeChildProc = $p
    try {
        $outTask = $p.StandardOutput.ReadToEndAsync()
        $errTask = $p.StandardError.ReadLineAsync()
        $errLines = New-Object System.Collections.Generic.List[string]
        while (-not ($p.HasExited -and $outTask.IsCompleted -and $errTask.IsCompleted)) {
            [System.Windows.Forms.Application]::DoEvents()
            if ($errTask.IsCompleted) {
                $line = $errTask.Result
                if ($null -ne $line) {
                    if ($line.Trim()) {
                        $errLines.Add($line.Trim())
                        if ($null -ne $onProgress) { try { & $onProgress $line.Trim() } catch { } }
                    }
                    $errTask = $p.StandardError.ReadLineAsync()
                }
            }
            [System.Threading.Thread]::Sleep(25)
        }
        $out = $outTask.Result
        if (-not $out.Trim() -and $errLines.Count -gt 0) { return ($errLines -join "`n") }
        return $out
    } finally {
        if ($script:activeChildProc -eq $p) { $script:activeChildProc = $null }
        try { $p.Dispose() } catch { }
    }
}

function Show-Language {
    $form = New-Form 'Confab - Language' 680 420
    $intro = New-Object System.Windows.Forms.Label
    $intro.Text = 'Choose the language for both dictation and talk-back read-aloud. Downloading a language installs its dictation model and read-aloud TTS voices (verified by SHA-256); switch voices anytime in Read-aloud > Voice...'
    $intro.Location = New-Object System.Drawing.Point(16, 12); $intro.Size = New-Object System.Drawing.Size(648, 44)
    $form.Controls.Add($intro)

    $panel = New-Object System.Windows.Forms.FlowLayoutPanel
    $panel.Location = New-Object System.Drawing.Point(12, 64); $panel.Size = New-Object System.Drawing.Size(656, 286)
    $panel.FlowDirection = 'TopDown'; $panel.WrapContents = $false; $panel.AutoScroll = $true; $panel.BorderStyle = 'FixedSingle'
    $form.Controls.Add($panel)

    $status = New-Object System.Windows.Forms.Label
    $status.Location = New-Object System.Drawing.Point(16, 366); $status.Size = New-Object System.Drawing.Size(530, 38)
    $status.ForeColor = [System.Drawing.Color]::DimGray
    $form.Controls.Add($status)

    $close = New-Button 'Close' 558 366; $close.DialogResult = 'Cancel'; $form.Controls.Add($close); $form.CancelButton = $close

    $profileArgs = @(); if ($Profile) { $profileArgs = @('--profile', $Profile) }
    $script:langAction = $null
    $script:langBusy = $false

    $load = {
        $status.ForeColor = [System.Drawing.Color]::DimGray
        $status.Text = 'Checking installed language models...'
        $form.Cursor = 'WaitCursor'; [System.Windows.Forms.Application]::DoEvents()
        $raw = Invoke-App (@('scripts\language.cjs', 'list', '--json') + $profileArgs)
        $form.Cursor = 'Default'
        $panel.SuspendLayout(); $panel.Controls.Clear()
        try {
            $data = $raw | ConvertFrom-Json
            if ($data.error) { throw $data.error }
        } catch {
            $status.ForeColor = [System.Drawing.Color]::Firebrick
            $status.Text = 'Could not load languages: ' + $raw
            $panel.ResumeLayout()
            return
        }
        $status.Text = 'Tip: switch read-aloud TTS voices (e.g. Brazilian / European Portuguese) in Read-aloud > Voice...'
        foreach ($lang in $data.languages) {
            $isActive = ([string]$lang.id -eq [string]$data.active)
            $isInstalled = ($lang.installed -eq $true)
            $canRemove = ($lang.optional -eq $true) -and ($isInstalled -or ($lang.hasFiles -eq $true))
            $mbMissing = [math]::Ceiling(([double]$lang.missingBytes) / 1048576)
            $mbRemove = [math]::Ceiling(([double]$lang.removableBytes) / 1048576)

            $row = New-Object System.Windows.Forms.Panel
            $row.Size = New-Object System.Drawing.Size(626, 86); $row.Margin = New-Object System.Windows.Forms.Padding(6, 4, 4, 4)
            $row.BorderStyle = 'FixedSingle'
            if ($isActive) { $row.BackColor = [System.Drawing.Color]::FromArgb(236, 248, 238) }

            $title = [string]$lang.name
            if ($lang.nativeName -and ([string]$lang.nativeName -ne $title)) { $title += ' (' + [string]$lang.nativeName + ')' }
            $nameLbl = New-Object System.Windows.Forms.Label
            $nameLbl.Text = $title; $nameLbl.Font = $bold
            $nameLbl.Location = New-Object System.Drawing.Point(10, 8); $nameLbl.Size = New-Object System.Drawing.Size(260, 22)

            $stateLbl = New-Object System.Windows.Forms.Label
            $stateLbl.Font = $bold
            $stateLbl.Location = New-Object System.Drawing.Point(276, 9); $stateLbl.Size = New-Object System.Drawing.Size(200, 20)
            if ($isActive) {
                $stateLbl.Text = 'Active'
                $stateLbl.ForeColor = [System.Drawing.Color]::ForestGreen
            } elseif ($isInstalled) {
                $stateLbl.Text = 'Installed'
                $stateLbl.ForeColor = [System.Drawing.Color]::DimGray
            } else {
                $stateLbl.Text = "Not downloaded (~$mbMissing MB)"
                $stateLbl.ForeColor = [System.Drawing.Color]::DarkOrange
            }

            $descLbl = New-Object System.Windows.Forms.Label
            $descLbl.Text = [string]$lang.description
            $descLbl.ForeColor = [System.Drawing.Color]::DimGray
            $descLbl.Location = New-Object System.Drawing.Point(10, 34); $descLbl.Size = New-Object System.Drawing.Size(460, 42)

            $btnText = if ($isActive) { 'In use' } elseif ($isInstalled) { 'Use' } else { 'Download & Use' }
            $btnY = if ($canRemove) { 10 } else { 26 }
            $btn = New-Button $btnText 482 $btnY 132
            $btn.Enabled = (-not $isActive)
            $btn.Tag = @('use', [string]$lang.id, [string]$lang.name, $isInstalled, $isActive, $mbRemove)
            $btn.Add_Click({
                if ($script:langBusy) { return }
                $script:langAction = $this.Tag
                $timer.Start()
            })

            $row.Controls.AddRange(@($nameLbl, $stateLbl, $descLbl, $btn))
            if ($canRemove) {
                $rmBtn = New-Button 'Remove' 482 46 132
                $rmBtn.Tag = @('remove', [string]$lang.id, [string]$lang.name, $isInstalled, $isActive, $mbRemove)
                $rmBtn.Add_Click({
                    if ($script:langBusy) { return }
                    $op, $lid, $lname, $inst, $act, $mb = $this.Tag
                    $sizeNote = if ($mb -gt 0) { " (~$mb MB)" } else { '' }
                    $prompt = "Remove $lname models$sizeNote from this PC?`r`n`r`n"
                    if ($act) {
                        $prompt += "Confab will switch back to English and delete the downloaded $lname speech and voice models. You can download them again anytime."
                    } else {
                        $prompt += "This deletes the downloaded $lname speech and voice models to free disk space. You can download them again anytime."
                    }
                    $confirm = [System.Windows.Forms.MessageBox]::Show(
                        $form,
                        $prompt,
                        "Remove $lname",
                        [System.Windows.Forms.MessageBoxButtons]::YesNo,
                        [System.Windows.Forms.MessageBoxIcon]::Warning,
                        [System.Windows.Forms.MessageBoxDefaultButton]::Button2
                    )
                    if ($confirm -ne [System.Windows.Forms.DialogResult]::Yes) { return }
                    $script:langAction = $this.Tag
                    $timer.Start()
                })
                $row.Controls.Add($rmBtn)
            }
            $panel.Controls.Add($row)
        }
        $panel.ResumeLayout()
    }

    $timer = New-Object System.Windows.Forms.Timer; $timer.Interval = 50
    $timer.Add_Tick({
        $timer.Stop()
        if ($null -ne $script:langAction) {
            $op, $lid, $lname, $installed, $wasActive, $mb = $script:langAction
            $script:langAction = $null
            $script:langBusy = $true
            $panel.Enabled = $false
            $form.Cursor = 'WaitCursor'
            $status.ForeColor = [System.Drawing.Color]::RoyalBlue
            if ($op -eq 'remove') {
                $status.Text = "Removing $lname models..."
                [System.Windows.Forms.Application]::DoEvents()
                $raw = Invoke-App (@('scripts\language.cjs', 'remove', $lid, '--json') + $profileArgs)
                $script:langBusy = $false
                $panel.Enabled = $true
                $form.Cursor = 'Default'
                try { $r = $raw | ConvertFrom-Json } catch { $r = [pscustomobject]@{ ok = $false; error = $raw } }
                if ($r.ok -ne $true) {
                    $status.ForeColor = [System.Drawing.Color]::Firebrick
                    $status.Text = 'Could not remove language: ' + [string]$r.error
                    [void][System.Windows.Forms.MessageBox]::Show($form, ('Could not remove ' + $lname + ":`r`n`r`n" + [string]$r.error), 'Confab - Language', 'OK', 'Warning')
                    & $load
                    return
                }
                $freedMb = [math]::Round(([double]$r.freedBytes) / 1048576)
                & $load
                $status.ForeColor = [System.Drawing.Color]::ForestGreen
                $switched = if ($r.switchedTo) { ' Switched back to English.' } else { '' }
                $status.Text = "Removed $lname models (freed ~$freedMb MB).$switched"
                return
            }
            if ($installed) {
                $status.Text = "Switching to $lname..."
            } else {
                $status.Text = "Downloading $lname dictation model & read-aloud TTS voices (SHA-256 verified)..."
            }
            [System.Windows.Forms.Application]::DoEvents()
            $raw = Invoke-AppProgress (@('scripts\language.cjs', 'use', $lid, '--json') + $profileArgs) {
                param($line)
                $status.Text = $line
            }
            $script:langBusy = $false
            $panel.Enabled = $true
            $form.Cursor = 'Default'
            try { $r = $raw | ConvertFrom-Json } catch { $r = [pscustomobject]@{ ok = $false; error = $raw } }
            if ($r.ok -ne $true) {
                $status.ForeColor = [System.Drawing.Color]::Firebrick
                $status.Text = 'Could not switch language: ' + [string]$r.error
                [void][System.Windows.Forms.MessageBox]::Show($form, ('Could not switch to ' + $lname + ":`r`n`r`n" + [string]$r.error), 'Confab - Language', 'OK', 'Warning')
                & $load
                return
            }
            & $load
            $status.ForeColor = [System.Drawing.Color]::ForestGreen
            $status.Text = "Switched to $lname (TTS voice: $($r.tts.voice)). Change voices in Read-aloud > Voice..."
            return
        }
        & $load
    })

    $form.Add_Shown({ $timer.Start() })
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
    switch ($Mode) { 'agents' { Show-Agents } 'diagnose' { Show-Diagnose } 'uninstall' { Show-Uninstall } 'vocabulary' { Show-Vocabulary } 'voice' { Show-Voice } 'prompt' { Show-Prompt } 'language' { Show-Language } }
} catch {
    [void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Confab', 'OK', 'Error')
}
