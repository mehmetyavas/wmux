# beyin-bridge

Logs every finished agent turn in wmux into a MehmetOS (Obsidian) vault, and
files a beyin receipt for agents that have no beyin hook of their own.

- **Reads only.** Declares `events.subscribe:agent.lifecycle`, `workspace.read`
  and `pane.read`. It never writes pane metadata or terminal input.
- **Turn log:** one line per finished turn in
  `📊 700-Reports/wmux/YYYY-MM-DD.md` with time, agent, workspace, cwd, branch,
  status (finished / asks a question / failed) and the last message (≤600 chars,
  only when the agent's hook supplies it).
- **Receipts:** `beyin.py receipt` for `codex`, `agy` (antigravity), `opencode`,
  `omp` and `hermes`. Claude is skipped because Claude Code sessions in the
  vault already file their own receipt from the Stop hook.
- Only turns with `decision: "emit"` and `kind` `agent.stop` or
  `agent.stop_failure` are logged. The bridge starts at the current event
  watermark, so it does not replay old turns.
- **One line per turn:** detector (screen-read) stops are held 30 s per PTY.
  A hook stop from the same PTY replaces them; otherwise only the last one is
  written. After a PTY's first hook stop, its detector stops are ignored.

## Run

```powershell
node integrations/beyin/beyin-bridge.mjs            # live
node integrations/beyin/beyin-bridge.mjs --dry      # print, write nothing
```

### Start at logon (Windows)

`supervise.ps1` keeps exactly one live bridge running while wmux is open
(checks every 30 s; a mutex keeps a single supervisor). Register it once:

```powershell
$ps1 = "$PWD\integrations\beyin\supervise.ps1"
$a = New-ScheduledTaskAction -Execute powershell.exe -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$ps1`""
$t = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName "wmux beyin-bridge" -Action $a -Trigger $t -Settings $s
```

Output goes to `~/.wmux/beyin-bridge.log`. Remove with
`Unregister-ScheduledTask -TaskName "wmux beyin-bridge"`.

On first run wmux shows an approval prompt for `mehmetos.beyin-bridge`; approve
it once. A denial is sticky: edit `~/.wmux/plugin-trust.json` to retry.

| Option | Default |
|---|---|
| `--vault <path>` / `BEYIN_VAULT` | `~/Documents/GitHub/MehmetOS` |
| `--receipt-agents a,b` | `codex,agy,opencode,omp,hermes` |
| `--interval <ms>` | `2000` |
| `BEYIN_PYTHON` | `py -3` on Windows, `python3` elsewhere |

Claude turns carry their last message only after `wmux setup-hooks`; without
it, detector-sourced stops are logged without message text.
