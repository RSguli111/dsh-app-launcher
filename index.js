/**
 * 应用启动器 · Host 半边
 *
 *  - app_list：列出本机可启动的应用（开始菜单 + Steam + 配置里的额外条目）；
 *  - app_launch：按中文名 / 英文名 / 完整路径 / 协议 URI / 商店应用名启动；
 *  - app_close：按名字结束正在运行的进程（系统关键进程和宿主自己都有护栏）。
 *
 * 微信、飞书等 IM 通道接进来的会话用的是同一套 Host 工具，
 * 所以在微信里说一句「打开微信」就能直接启动。
 *
 * 本插件只依赖 Node 内置模块，不引入 @deepseek-ai/* 运行时包，
 * 这样用本地目录（link）安装也能正常加载。
 */

import path from 'node:path'

import { classifyTarget, createCatalog, decideMatch, displayTarget, rankEntries } from './lib/catalog.mjs'
import {
  closeProcesses,
  launchEntry,
  parseRunningApps,
  policyDenial,
  policyVerdict,
  RUNNING_SCRIPT,
} from './lib/launcher.mjs'
import { createPowerShellRunner } from './lib/powershell.mjs'

export const name = 'app-launcher'
export const inject = ['tools']

export const DEFAULT_CONFIG = {
  /** 开始菜单里没有的应用，例如绿色版 exe、Epic / 战网游戏启动器。写法：{ "我的世界": "D:\\game\\minecraft.exe" } */
  extraApps: {},
  /** 是否把 Steam 已安装游戏也列进启动项（用 steam://rungameid/<appid> 启动）。 */
  includeSteam: true,
  /** 是否允许启动 cmd / powershell / regedit 这类系统工具。 */
  allowShellHosts: false,
  /** 是否允许启动 .bat / .ps1 / .vbs 等脚本。 */
  allowScripts: false,
  /** 是否允许启动「卸载 / 修复」类程序。 */
  allowUninstallers: false,
  /** 应用目录缓存秒数，默认 10 分钟。 */
  cacheSeconds: 600,
}

const DEFAULT_WAIT_MS = 2500
const LIST_LIMIT = 60
const IS_WINDOWS = process.platform === 'win32'

const HIDDEN_LABEL = {
  'shell-host': '命令行 / 系统工具',
  uninstaller: '卸载 / 修复程序',
  script: '脚本',
  missing: '目标已失效',
  scheme: '被拦的协议',
  unsupported: '不支持的条目',
}

/** 配置来自 cordis.patch.yml 的这一行；这里做一次宽松的归一化，写错类型不会让插件起不来。 */
export function normalizeConfig(input) {
  const source = input && typeof input === 'object' ? input : {}
  const extraApps = {}
  if (source.extraApps && typeof source.extraApps === 'object' && !Array.isArray(source.extraApps)) {
    for (const [key, value] of Object.entries(source.extraApps)) {
      if (typeof value === 'string' && value.trim() && String(key).trim()) extraApps[String(key).trim()] = value.trim()
    }
  }
  const number = Number(source.cacheSeconds)
  return {
    extraApps,
    includeSteam: source.includeSteam !== false,
    allowShellHosts: source.allowShellHosts === true,
    allowScripts: source.allowScripts === true,
    allowUninstallers: source.allowUninstallers === true,
    cacheSeconds: Number.isFinite(number) && number >= 0 ? number : DEFAULT_CONFIG.cacheSeconds,
  }
}

function textOutput() {
  return {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        text: { type: 'string' },
      },
      required: ['ok', 'text'],
      additionalProperties: false,
    },
    render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
  }
}

function oneLine(entry) {
  return `- ${entry.name}｜${displayTarget(entry)}`
}

/** 被安全策略挡住的条目，按原因计数，说明里带上放开的键名。 */
function hiddenSummary(entries, policy) {
  const counts = new Map()
  for (const entry of entries) {
    const verdict = policyVerdict(entry, policy)
    if (!verdict) continue
    counts.set(verdict.code, (counts.get(verdict.code) ?? 0) + 1)
  }
  const total = [...counts.values()].reduce((left, right) => left + right, 0)
  if (!total) return ''
  const parts = [...counts.entries()].map(([code, count]) => `${HIDDEN_LABEL[code] ?? code} ${count}`)
  return `另有 ${total} 个条目按安全策略隐藏（${parts.join('、')}）；要放开就改插件配置里的 allowShellHosts / allowScripts / allowUninstallers，保存后重启 Host。`
}

/**
 * 用户直接给了路径 / URI / AUMID 时，不必走名称匹配。
 * 单段英文名（obs、steam、notepad）不算 AUMID，必须先交给目录匹配，否则会「假成功」。
 */
export function manualEntry(input) {
  const target = String(input ?? '').trim()
  if (!target) return null
  const kind = classifyTarget(target)
  if (kind === 'unknown') return null
  if (kind === 'appsfolder' && !/[!{]/.test(target) && !target.startsWith('Microsoft.')) return null
  const name =
    kind === 'exe' || kind === 'lnk' || kind === 'script' || kind === 'file' || kind === 'urlfile'
      ? path.win32.basename(target)
      : kind === 'appsfolder'
        ? '商店应用'
        : target.length > 60
          ? path.win32.basename(target) || target
          : target
  const exe = kind === 'exe' ? path.win32.basename(target) : ''
  return { name, target, source: 'manual', kind, exe, keys: [] }
}

export function apply(ctx, configInput) {
  const config = normalizeConfig(configInput)
  const logger = ctx.logger ?? console
  const runPowerShell = createPowerShellRunner()
  const run = (script, options) => {
    if (!IS_WINDOWS) throw new Error('这个插件只能在 Windows 上启动应用')
    return runPowerShell(script, options)
  }
  const catalog = createCatalog({ config, run, logger })
  const gate = () => ({
    allowShellHosts: config.allowShellHosts,
    allowScripts: config.allowScripts,
    allowUninstallers: config.allowUninstallers,
  })

  function visibleEntries(snapshot) {
    const policy = gate()
    return snapshot.entries.filter((entry) => policyVerdict(entry, policy) === null)
  }

  async function snapshotWithRetry(refresh) {
    let snapshot = await catalog.load(refresh === true)
    let visible = visibleEntries(snapshot)
    if (!visible.length && refresh !== true) {
      catalog.reset()
      snapshot = await catalog.load(true)
      visible = visibleEntries(snapshot)
    }
    return { snapshot, visible }
  }

  async function finishLaunch(entry, waitMs) {
    let result
    try {
      result = await launchEntry(entry, { ...gate(), waitMs })
    } catch (error) {
      return { ok: false, text: `启动「${entry.name}」时出错：${String(error?.message || error)}` }
    }

    if (!result.ok) {
      const reason = result.reason || result.error || '未知原因'
      return { ok: false, text: `没有启动「${entry.name}」：${reason}。` }
    }

    const target = displayTarget(entry)
    if (result.mode === 'exe') {
      if (result.running === true && result.wasRunning) {
        return { ok: true, text: `「${entry.name}」本来就在运行，又拉起了一次（多实例的应用可能会多开一个窗口）。` }
      }
      if (result.running === true) {
        return { ok: true, text: `已启动「${entry.name}」（${target}），${entry.exe} 已经在运行。` }
      }
      if (result.running === false) {
        return {
          ok: true,
          text: `已经发出启动请求：${entry.name}（${target}）。${entry.exe} 还没出现在进程列表里，慢启动的应用等几秒再看。`,
        }
      }
      return { ok: true, text: `已经发出启动请求：${entry.name}（${target}），进程状态暂时查不到。` }
    }

    if (result.mode === 'appsfolder' || result.mode === 'shell') {
      return {
        ok: true,
        text: `已请求 Windows 打开「${entry.name}」（商店 / 系统应用）。这类应用没法复核进程，几秒后没看到窗口就用 app_list 再确认一次名称。`,
      }
    }

    return { ok: true, text: `已发出启动请求：「${entry.name}」（${target}）。` }
  }

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'app_list',
        description:
          '列出这台电脑上可以启动的应用：开始菜单里的桌面应用和商店应用、Steam 已安装游戏，以及插件配置里额外登记的程序。不确定一个应用叫什么、或者 app_launch 没找到时用它按关键词查；结果里的名称可以直接交给 app_launch。被安全策略挡住的条目不会列出来，但会说明挡了几条、为什么。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '按名称过滤，支持中文名、英文名、exe 名（如 weixin）' },
            limit: { type: 'integer', description: `最多返回多少条，默认 ${LIST_LIMIT}`, minimum: 1, maximum: 200 },
            refresh: { type: 'boolean', description: '为 true 时跳过缓存，重新扫描开始菜单和 Steam' },
          },
          additionalProperties: false,
        },
        output: textOutput(),
        async execute(args = {}) {
          const query = String(args.query ?? '').trim()
          const limit = Math.min(200, Math.max(1, Number(args.limit) || LIST_LIMIT))
          try {
            const { snapshot, visible } = await snapshotWithRetry(args.refresh === true)
            const hidden = hiddenSummary(snapshot.entries, gate())
            const lines = []

            if (query) {
              const ranked = rankEntries(visible, query, Math.max(limit, 20))
              // 只展示有意义的匹配，别把子序列误命中（Node.js website 之类）混进「匹配」里
              const strong = ranked.filter((item) => item.score >= 72).slice(0, limit)
              const display = strong.length ? strong : ranked.slice(0, Math.min(5, limit))
              if (!display.length) {
                lines.push(`没有匹配「${query}」的启动项。当前共 ${visible.length} 个可启动应用。`)
                lines.push('可以换个关键词，或者直接把完整 exe 路径 / 协议 URI 交给 app_launch。')
              } else {
                lines.push(`匹配「${query}」的启动项（${display.length} 个）：`)
                for (const item of display) lines.push(oneLine(item.entry))
              }
            } else {
              const steamCount = visible.filter((entry) => entry.source === 'steam').length
              lines.push(
                `这台电脑共 ${visible.length} 个可启动应用${steamCount ? `（其中 ${steamCount} 个 Steam 游戏）` : ''}：`,
              )
              for (const entry of visible.slice(0, limit)) lines.push(oneLine(entry))
              if (visible.length > limit) {
                lines.push(`……还有 ${visible.length - limit} 个没列出来，用 query 过滤，或者调大 limit。`)
              }
            }

            if (hidden) {
              lines.push('')
              lines.push(hidden)
            }
            if (snapshot.warnings.length) {
              lines.push('')
              lines.push(...snapshot.warnings)
            }
            lines.push('')
            lines.push('想启动哪个直接说名字就行，不用给完整路径。')
            return { ok: true, text: lines.join('\n') }
          } catch (error) {
            return { ok: false, text: `扫描应用失败：${String(error?.message || error)}` }
          }
        },
      }),
    'app-launcher: app_list',
  )

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'app_launch',
        description:
          '在这台电脑上启动一个应用。用户说「打开 / 启动 / 开一下 xx」时用它：app 传应用名（中文或英文，模糊匹配自动处理），也可以直接传完整 exe 路径、协议 URI（如 steam://rungameid/730）或带 ! 的商店应用 AUMID。名字匹配到多个应用时不会乱猜，会把候选返回让人确认。',
        parameters: {
          type: 'object',
          properties: {
            app: {
              type: 'string',
              description:
                '应用名、exe 完整路径、协议 URI 或商店应用 AUMID；例如「微信」「obs」「D:\\\\Tools\\\\foo.exe」「steam://rungameid/730」',
            },
            waitMs: {
              type: 'integer',
              description: `启动后等多久再复核进程，默认 ${DEFAULT_WAIT_MS} 毫秒；大型应用可以调大`,
              minimum: 0,
              maximum: 15000,
            },
          },
          required: ['app'],
          additionalProperties: false,
        },
        output: textOutput(),
        async execute(args = {}) {
          const input = String(args.app ?? '').trim()
          if (!input) return { ok: false, text: '没有给出要启动的应用名。' }
          const policy = gate()
          const waitMs = Math.min(15000, Math.max(0, Number(args.waitMs ?? DEFAULT_WAIT_MS)))

          const direct = manualEntry(input)
          if (direct) {
            const denial = policyVerdict(direct, policy)
            if (denial) return { ok: false, text: `没有启动「${input}」：${denial.message}。` }
            return finishLaunch(direct, waitMs)
          }

          let { snapshot } = await snapshotWithRetry(false)
          let ranked = rankEntries(snapshot.entries, input, 8)

          if (!ranked.length) {
            // 缓存里没有，可能是刚装的软件；强制重扫一次
            catalog.reset()
            snapshot = (await snapshotWithRetry(true)).snapshot
            ranked = rankEntries(snapshot.entries, input, 8)
          }

          const decision = decideMatch(ranked)
          if (decision.kind === 'none') {
            return {
              ok: false,
              text: [
                `没在开始菜单里找到「${input}」。`,
                '可以说得再具体一点，或者直接给我完整 exe 路径。',
                ...(snapshot.warnings.length ? ['', ...snapshot.warnings] : []),
              ].join('\n'),
            }
          }
          if (decision.kind === 'ambiguous') {
            const lines = [`「${input}」能对上好几个应用，没有启动：`]
            for (const item of decision.candidates.slice(0, 6)) lines.push(oneLine(item.entry))
            lines.push('')
            lines.push('是哪一个？把候选里的完整名字再说一遍。')
            return { ok: false, text: lines.join('\n') }
          }

          const denial = policyVerdict(decision.entry, policy)
          if (denial) {
            const lines = [`找到了「${decision.entry.name}」，但没有启动：${denial.message}。`]
            const key =
              denial.code === 'shell-host'
                ? 'allowShellHosts'
                : denial.code === 'uninstaller'
                  ? 'allowUninstallers'
                  : denial.code === 'script'
                    ? 'allowScripts'
                    : ''
            if (key) lines.push(`真要放开，就在插件配置里设 ${key}: true（改 profile 的 cordis.patch.yml，保存后重启 Host）。`)
            return { ok: false, text: lines.join('\n') }
          }
          return finishLaunch(decision.entry, waitMs)
        },
      }),
    'app-launcher: app_launch',
  )

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'app_close',
        description:
          '结束这台电脑上正在运行的应用进程，属于强制结束（没有保存的内容会丢）。用户说「关掉 / 退出 / 结束 xx」时用；参数给应用名或进程名都行，完整 exe 路径也可以。能自动换成进程名的是有 exe 的开始菜单项；商店应用和 Steam 游戏没有固定进程名，直接给进程名更稳。系统关键进程和 DSH 宿主自己会被拒绝。',
        parameters: {
          type: 'object',
          properties: {
            app: { type: 'string', description: '应用名或进程名，例如「微信」「notepad」「D:\\Bandizip\\Bandizip.exe」' },
          },
          required: ['app'],
          additionalProperties: false,
        },
        output: textOutput(),
        async execute(args = {}) {
          const input = String(args.app ?? '').trim()
          if (!input) return { ok: false, text: '没有给出要结束的应用名。' }

          let processName = path.win32.basename(input).replace(/\.exe$/i, '')
          let matchedEntry = null
          try {
            const { snapshot } = await snapshotWithRetry(false)
            const decision = decideMatch(rankEntries(snapshot.entries, input, 5))
            if (decision.kind === 'hit') {
              matchedEntry = decision.entry
              const entry = decision.entry
              if (entry.kind === 'exe' && entry.exe) {
                processName = entry.exe.replace(/\.exe$/i, '')
              } else if (['lnk', 'file', 'urlfile', 'script'].includes(entry.kind)) {
                const base = path.win32.basename(entry.target)
                if (/\.exe$/i.test(base)) processName = base.replace(/\.exe$/i, '')
              }
              // 商店应用 / 协议目标没有固定进程名，保持用户给的名字，失败时会区分原因
            }
          } catch {
            // 目录扫不出来就按用户给的名字结束
          }

          try {
            const closed = await closeProcesses({
              processName,
              runPowerShell,
              protectedNames: [path.win32.basename(process.execPath)],
            })
            if (closed.ok) {
              return {
                ok: true,
                text: `已强制结束 ${closed.count} 个 ${processName}.exe 进程（没保存的内容会丢失）。`,
              }
            }

            const lines = [`没能结束「${input}」：${closed.reason}。`]
            if (closed.code === 'not-running') {
              const nameless = matchedEntry && ['appsfolder', 'uwp', 'uri'].includes(matchedEntry.kind)
              lines.push(
                nameless
                  ? '商店应用 / Steam 游戏没有固定进程名，可以直接给进程名（例如 notepad、obs64）。'
                  : '如果它确实开着，给任务管理器里看到的进程名再试一次。',
              )
            }
            if (closed.code === 'invalid') lines.push('给应用名或进程名就行，不要带参数。')

            try {
              const running = parseRunningApps(await runPowerShell(RUNNING_SCRIPT, { timeoutMs: 12000 }))
              if (running.length) {
                lines.push('')
                lines.push('现在有窗口的程序：')
                for (const item of running.slice(0, 15)) lines.push(`- ${item.name}${item.title ? `｜${item.title}` : ''}`)
                if (running.length > 15) lines.push(`……还有 ${running.length - 15} 个`)
              }
            } catch {
              // 列表拿不到就算了，错误信息本身已经够用
            }
            return { ok: false, text: lines.join('\n') }
          } catch (error) {
            return { ok: false, text: `结束进程失败：${String(error?.message || error)}` }
          }
        },
      }),
    'app-launcher: app_close',
  )

  logger.info?.('app-launcher: app_list / app_launch / app_close 已挂上')
}
