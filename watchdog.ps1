# 招聘雷达 · 守护进程
# 作用：服务挂了自己拉起来，适合长期挂着跑。
# 用法：右键「使用 PowerShell 运行」，或
#       powershell -ExecutionPolicy Bypass -File .\watchdog.ps1
#
# 想开机自启：把快捷方式丢进  shell:startup  文件夹即可。

$ErrorActionPreference = 'SilentlyContinue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root

$port = 5188
$checkUrl = "http://127.0.0.1:$port/api/health"
$logFile = Join-Path $root 'data\watchdog.log'
# 服务端「用户主动退出」时写这个标记：watchdog 看到就跳过这一次重启
$exitFlag = Join-Path $root 'data\.user-exit'

function Write-Log($msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
    Add-Content -Path $logFile -Value $line -Encoding UTF8
    Write-Host $line
}

Write-Log "守护启动，监视 $checkUrl"

while ($true) {
    $alive = $false
    try {
        $r = Invoke-WebRequest -Uri $checkUrl -TimeoutSec 4 -UseBasicParsing
        $alive = ($r.StatusCode -eq 200)
    } catch {
        $alive = $false
    }

    if (-not $alive) {
        # 用户主动关掉了工作台页面 / 点了退出：这是预期行为，不要把它拉起来
        if (Test-Path $exitFlag) {
            $age = (Get-Date) - (Get-Item $exitFlag).LastWriteTime
            Remove-Item $exitFlag -Force
            if ($age.TotalMinutes -lt 3) {
                Write-Log "检测到用户主动退出（$([int]$age.TotalSeconds) 秒前），跳过本次重启"
                Start-Sleep -Seconds 5
                continue
            }
            Write-Log "退出标记已过期（$([int]$age.TotalMinutes) 分钟前），按崩溃处理"
        }

        Write-Log "服务无响应，正在重启…"
        $running = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
            Where-Object { $_.CommandLine -like '*server.mjs*' }
        foreach ($p in $running) {
            try { Stop-Process -Id $p.ProcessId -Force } catch {}
        }
        Start-Sleep -Milliseconds 500
        # 优先用项目自带的运行时，别依赖系统 PATH 里的 node
        $node = Join-Path $root 'runtime\node.exe'
        if (-not (Test-Path $node)) { $node = 'node' }
        Start-Process -FilePath $node -ArgumentList "server.mjs" -WorkingDirectory $root -WindowStyle Hidden
        Start-Sleep -Seconds 3
        try {
            $r2 = Invoke-WebRequest -Uri $checkUrl -TimeoutSec 5 -UseBasicParsing
            if ($r2.StatusCode -eq 200) { Write-Log "已恢复" }
        } catch {
            Write-Log "重启失败，15 秒后重试"
        }
    }

    Start-Sleep -Seconds 15
}
