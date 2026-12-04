/**
 * 真正启动 / 结束 Windows 进程。
 *
 * 设计要点：
 *  - 启动一律脱离父进程（detached + unref），DSH 退出不会顺手关掉用户的应用；
 *  - .exe 直接 CreateProcess；.lnk / .url / 文档 / 目录 / 协议 URI 走 `cmd /c start`；
 *  - 商店应用（AUMID）走 `explorer.exe shell:AppsFolder\...`；
 *  - 「启动请求发出去了」才算成功；进程复核只作为补充信息，慢应用不会被误报成失败。
 */

import { spawn, execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

import { schemeOf } from './catalog.mjs'

export const SHELL_HOST_EXES = [
  'cmd',
  'powershell',
  'pwsh',
  'wscript',
  'cscript',
  'mshta',
  'regedit',
  'regedt32',
  'mmc',
  'rundll32',
  'wmic',
  'certutil',
  'bitsadmin',
]

/** 名称 / 目标里出现这些，就当成命令行或系统管理工具（含 AUMID 与 .msc 控制台）。 */
const SHELL_HOST_PATTERN =
  /(\bcmd\.exe\b|\\cmd\.exe\b|\\powershell(\.exe)?\b|powershell_?ise|\bpwsh(\.exe)?\b|\\wscript|\\cscript|\\mshta|\\regedit|\\regedt32|\\mmc(\.exe)?\b|\.msc\b|WindowsTerminal|RunDialog|\bmsconfig\b|\\reg\.exe\b|certutil|bitsadmin|wmic)/i

const BLOCKED_SCHEMES = new Set(['javascript', 'data', 'vbscript', 'file'])

/** 卸载 / 修复类程序会真的删软件或改注册表，默认不从聊天里直接拉起来。 */
const UNINSTALL_PATTERN = /(卸载|uninstall|uninst|移除工具|修复工具)/i

export const PROTECTED_PROCESSES = [
  'system',
  'idle',
  'registry',
  'smss',
  'csrss',
  'wininit',
  'winlogon',
  'services',
  'lsass',
  'svchost',
  'dwm',
  'explorer',
  'spoolsv',
  'audiodg',
  'fontdrvhost',
  'sihost',
  'taskhostw',
  'msmpeng',
  'securityhealthservice',
  'wudfhost',
]

export const RUNNING_SCRIPT = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Sort-Object ProcessName -Unique | ForEach-Object { $_.ProcessName + [char]9 + $_.MainWindowTitle }`

/** 结束进程时跳过宿主自己（DSH 主进程），否则一句「关掉」就会自断联系。 */
export const CLOSE_SCRIPT = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$name = $env:APP_LAUNCHER_PROC
$self = 0
if ($env:APP_LAUNCHER_PID) { $self = [int]$env:APP_LAUNCHER_PID }
$procs = @(Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne $self })
if ($procs.Count -eq 0) { 'NONE'; exit 0 }
$procs | Stop-Process -Force
'CLOSED ' + $procs.Count`

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)))
}

function runText(command, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { windowsHide: true, timeout: options.timeoutMs ?? 15000, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({ ok: !error, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), error })
      },
    )
  })
}

/** 启动一个进程并立刻交还控制权；只把「压根没起来」的错误带回来。 */
function startDetached(command, args, options = {}) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    let child
    try {
      child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: options.windowsHide !== false,
        ...(options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
      })
    } catch (error) {
      resolve({ ok: false, error })
      return
    }
    const timer = setTimeout(() => finish({ ok: true }), options.fallbackMs ?? 5000)
    timer.unref?.()
    child.once('error', (error) => finish({ ok: false, error }))
    child.once('spawn', () => {
      child.unref()
      finish({ ok: true })
    })
  })
}

function quoteForCmd(target) {
  return `"${String(target).replace(/"/g, '""')}"`
}

async function cmdStart(target, cwd) {
  const comspec = process.env.ComSpec || 'cmd.exe'
  return startDetached(comspec, ['/d', '/c', 'start', '""', quoteForCmd(target)], {
    windowsHide: true,
    windowsVerbatimArguments: true,
    cwd,
  })
}

async function explorerOpen(target) {
  return startDetached('explorer.exe', [target], { windowsHide: true })
}

export function processNameOf(entry) {
  if (entry.exe) return entry.exe
  if (entry.kind === 'uri') return ''
  return path.win32.basename(String(entry.target ?? ''))
}

/** tasklist 自己出错时返回 null，不要冒充「没在运行」。 */
export async function isProcessRunning(exeName) {
  const base = String(exeName ?? '').trim()
  if (!base) return null
  const image = base.toLowerCase().endsWith('.exe') ? base : `${base}.exe`
  const result = await runText('tasklist.exe', ['/FI', `IMAGENAME eq ${image}`, '/NH', '/FO', 'CSV'])
  if (!result.ok) return null
  return result.stdout.toLowerCase().includes(`"${image.toLowerCase()}"`)
}

/** 安全策略判定：返回 { code, message } 或 null。 */
export function policyVerdict(
  entry,
  { allowShellHosts = false, allowScripts = false, allowUninstallers = false } = {},
) {
  const label = String(entry.exe || path.win32.basename(String(entry.target ?? '')))
  const base = label.toLowerCase().replace(/\.exe$/, '')
  const haystack = `${entry.name ?? ''} ${label} ${entry.target ?? ''}`
  if (!allowShellHosts) {
    if (SHELL_HOST_EXES.includes(base) || SHELL_HOST_PATTERN.test(haystack)) {
      return { code: 'shell-host', message: '它是命令行或系统管理工具，默认不允许远程启动' }
    }
  }
  if (!allowUninstallers && UNINSTALL_PATTERN.test(`${entry.name ?? ''} ${label}`)) {
    return {
      code: 'uninstaller',
      message: '它看起来是卸载 / 修复类程序，会改动已安装的软件，默认不从聊天里直接启动',
    }
  }
  if (!allowScripts && entry.kind === 'script') {
    return { code: 'script', message: '它是要执行的脚本，默认不允许远程执行' }
  }
  if (entry.kind === 'uri') {
    const scheme = schemeOf(entry.target)
    if (BLOCKED_SCHEMES.has(scheme)) return { code: 'scheme', message: `不支持的协议 ${scheme}:` }
  }
  if (entry.kind === 'shellns') {
    return { code: 'unsupported', message: '这个开始菜单条目的启动方式不受支持' }
  }
  if (entry.kind === 'exe' && !existsSync(String(entry.target))) {
    return { code: 'missing', message: '目标文件已经不在了' }
  }
  if (entry.kind === 'unknown') {
    return { code: 'unsupported', message: '无法判断这个目标该怎么启动' }
  }
  return null
}

/** 兼容旧调用：只要拒绝原因。 */
export function policyDenial(entry, options) {
  return policyVerdict(entry, options)?.message ?? null
}

/** 把 CreateProcess 的原始错误翻成人话，EACCES 基本就是「要管理员权限」。 */
export function friendlyLaunchError(error) {
  const code = String(error?.code ?? '')
  const message = String(error?.message || error)
  if (code === 'EACCES' || code === 'EPERM') return `系统拒绝启动，多半需要管理员权限（${message}）`
  if (code === 'ENOENT') return '找不到可执行文件'
  if (code === 'UNKNOWN') return `Windows 拒绝启动（${message}）`
  return message
}

/**
 * 启动一条目录记录。
 * ok 只表示「启动请求确实发出去了」；running 是复核结果：true / false / null（无法判断）。
 */
export async function launchEntry(entry, options = {}) {
  const waitMs = Math.max(0, Number(options.waitMs ?? 2500))
  const denial = policyDenial(entry, options)
  if (denial) return { ok: false, mode: 'denied', reason: denial }

  const wasRunning = entry.kind === 'exe' ? await isProcessRunning(entry.exe) : null

  if (entry.kind === 'exe') {
    const started = await startDetached(String(entry.target), [], {
      windowsHide: false,
      cwd: path.win32.dirname(String(entry.target)),
    })
    if (!started.ok) {
      return { ok: false, mode: 'exe', wasRunning, error: friendlyLaunchError(started.error) }
    }
    await sleep(waitMs)
    const running = await isProcessRunning(entry.exe)
    return { ok: true, mode: 'exe', wasRunning, running }
  }

  if (entry.kind === 'appsfolder' || entry.kind === 'uwp') {
    const started = await explorerOpen(`shell:AppsFolder\\${entry.target}`)
    if (!started.ok) {
      return { ok: false, mode: 'appsfolder', error: friendlyLaunchError(started.error) }
    }
    await sleep(Math.min(waitMs, 800))
    return { ok: true, mode: 'appsfolder', running: null }
  }

  if (entry.kind === 'shell') {
    const started = await explorerOpen(String(entry.target))
    if (!started.ok) {
      return { ok: false, mode: 'shell', error: friendlyLaunchError(started.error) }
    }
    await sleep(Math.min(waitMs, 800))
    return { ok: true, mode: 'shell', running: null }
  }

  if (['uri', 'lnk', 'urlfile', 'file', 'script'].includes(entry.kind)) {
    const started = await cmdStart(String(entry.target))
    if (!started.ok) {
      return { ok: false, mode: entry.kind, error: friendlyLaunchError(started.error) }
    }
    await sleep(Math.min(waitMs, 800))
    return { ok: true, mode: entry.kind, running: null }
  }

  return { ok: false, mode: entry.kind, reason: '不认识的启动方式' }
}

export function parseRunningApps(text) {
  const rows = []
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.replace(/\uFEFF/g, '').trim()
    if (!line) continue
    const [name, ...rest] = line.split('\t')
    const title = rest.join('\t').trim()
    if (!name) continue
    rows.push({ name: name.trim(), title })
  }
  return rows
}

/**
 * 结束进程。
 * 返回 { ok: true, count } 或 { ok: false, code, reason }，
 * code ∈ protected | not-running | invalid | error
 */
export async function closeProcesses({ processName, runPowerShell, protectedNames = [] }) {
  const raw = String(processName ?? '').trim()
  if (!raw) return { ok: false, code: 'invalid', reason: '没有给出进程名' }
  // 传完整路径时只取文件名
  const name = path.win32.basename(raw).replace(/\.exe$/i, '')
  if (!/^[\p{L}\p{N}._ -]{2,60}$/u.test(name)) {
    return { ok: false, code: 'invalid', reason: '进程名里含有不支持的字符' }
  }
  const lower = name.toLowerCase()
  const protectedList = new Set([
    ...PROTECTED_PROCESSES,
    ...protectedNames.map((item) => String(item).toLowerCase().replace(/\.exe$/i, '')),
  ])
  if (protectedList.has(lower)) {
    return { ok: false, code: 'protected', reason: `${name}.exe 是系统关键进程或宿主自己，不能从这里结束` }
  }
  const output = await runPowerShell(CLOSE_SCRIPT, {
    env: { APP_LAUNCHER_PROC: name, APP_LAUNCHER_PID: String(process.pid) },
  })
  const text = String(output ?? '').trim()
  if (text.startsWith('CLOSED')) {
    const count = Number(text.split(/\s+/)[1]) || 1
    return { ok: true, count }
  }
  return { ok: false, code: 'not-running', reason: `没有名为 ${name}.exe 的进程在运行` }
}
