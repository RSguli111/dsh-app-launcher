/** Windows 上执行 PowerShell 的帮助函数：固定 UTF-8 输出，避免中文应用名变成乱码。 */

import { execFile } from 'node:child_process'

export function createPowerShellRunner({ timeoutMs = 20000 } = {}) {
  return function runPowerShell(script, options = {}) {
    return new Promise((resolve, reject) => {
      const args = [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        String(script),
      ]
      execFile(
        'powershell.exe',
        args,
        {
          windowsHide: true,
          timeout: options.timeoutMs ?? timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
          encoding: 'utf8',
          env: { ...process.env, ...(options.env ?? {}) },
        },
        (error, stdout, stderr) => {
          if (error) {
            const message = String(stderr ?? '').trim() || String(error.message || error)
            const wrapped = new Error(message)
            wrapped.cause = error
            reject(wrapped)
            return
          }
          resolve(String(stdout ?? ''))
        },
      )
    })
  }
}
