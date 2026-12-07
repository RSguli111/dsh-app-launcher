# dsh-app-launcher

[![test](https://github.com/RSguli111/dsh-app-launcher/actions/workflows/test.yml/badge.svg)](https://github.com/RSguli111/dsh-app-launcher/actions/workflows/test.yml)

> 在微信 / 飞书 / Telegram 里说一句「打开微信」，DSH 就把这台 Windows 电脑上的应用拉起来。
>
> 不用先连向日葵、ToDesk 再看桌面点图标——消息本身就是启动指令。

[DeepSeek Harness](https://github.com/deepseek-ai)（DSH）的一个 Host 插件：给 Agent 注册
`app_list` / `app_launch` / `app_close` 三个工具，IM 通道（如
[`@xmanrui/dsh-im`](https://www.npmjs.com/package/@xmanrui/dsh-im)）接进来的会话用的是同一套
Host 工具，所以在聊天里说话就能启动本机程序。

## 特性

- **三种来源**：开始菜单（桌面 + Microsoft Store）、Steam 库清单、配置里手动登记的 exe
- **中英文模糊匹配**：全角转半角、忽略大小写/空格/括号注释，exe 名也算别名；「微信」「weixin」
  命中同一个应用，「企业微信」不会被「微信」抢走
- **同名不猜**：匹配到多个应用时返回候选让人挑，不会悄悄启动错的
- **启动复核**：`.exe` 启动后用 `tasklist` 复核进程；慢启动应用只报「还没出现」，不会误报失败
- **安全默认值**：命令行 / 系统管理工具、脚本、卸载程序默认拦住，且会告诉你改哪个开关
- **可结束进程**：`app_close` 带系统关键进程与宿主自保护，强制结束会明确提醒

## 工作原理

```
微信消息 → @xmanrui/dsh-im → DSH Agent 会话 → app_launch 工具 → Windows CreateProcess / shell
```

| 工具 | 作用 |
| --- | --- |
| `app_list` | 列出 / 搜索可启动应用，返回「名称｜目标」 |
| `app_launch` | 按名称、完整 exe 路径、协议 URI、商店应用 AUMID 启动 |
| `app_close` | 按应用名或进程名结束进程（强制结束） |

启动方式按目标类型自动选择：

- `.exe` → 直接 `CreateProcess`，脱离父进程（DSH 退出不会顺手关掉你的应用）
- `.lnk` / `.url` / 文档 / 目录 / 协议 URI → `cmd /c start`
- 商店应用（AUMID）→ `explorer.exe shell:AppsFolder\<AUMID>`

## 安装

前提：DSH 0.2.x（desktop / web profile）、Windows 10 / 11、Node.js ≥ 22。

1. 把本仓库放到本机任意目录（例如 `D:\plugins\dsh-app-launcher`）
2. 在 DSH 里安装这个本地目录：
   - 桌面端：**插件 → 添加插件**，选择该目录；或
   - 让 Agent 调用插件管理工具：`plugin_manager` → `install_bundle`，目标填该目录的绝对路径
3. 插件列表里出现 **应用启动器**，三个工具随即可用（无需重启）

## 在微信里怎么用

IM 机器人和 DSH 在同一个 Host 进程里，会话用的是同一个 Agent Preset，所以工具直接可见：

- 「打开微信」「启动 OBS」「把 SolidWorks 开起来」
- 「关掉 obs64」「退出 Notepad」
- 直接给路径也行：「D:\Tools\bdcam.exe」

第一次扫应用要 1~2 秒，之后 10 分钟内走缓存。名字对上多个应用时会列候选，不会乱猜。

给英文应用起中文外号：在 `extraApps` 里用**同一个目标**再登记一条，名字会并进匹配键。

## 配置

配置写在这一行的 `config` 里（`~/.dsh/profiles/<profile>/cordis.patch.yml`），改完重启 Host：

```yaml
- id: app-launcher
  name: 'dsh-app-launcher'
  config:
    extraApps:
      达芬奇: 'C:\Program Files\Blackmagic Design\DaVinci Resolve\Resolve.exe'
      我的世界: 'D:\Games\MinecraftLauncher.exe'
    includeSteam: true
    allowShellHosts: false
    allowScripts: false
    allowUninstallers: false
    cacheSeconds: 600
```

| 字段 | 默认 | 作用 |
| --- | --- | --- |
| `extraApps` | `{}` | 名称 → 目标（完整路径或 URI）；同一目标可登记多个名字当别名 |
| `includeSteam` | `true` | 是否从 Steam 库清单补游戏（`steam://rungameid/<appid>`） |
| `allowShellHosts` | `false` | 是否允许启动 cmd / PowerShell / Windows 终端 / regedit / msconfig / `.msc` 控制台等 |
| `allowScripts` | `false` | 是否允许启动 `.bat` / `.ps1` / `.vbs` 等脚本 |
| `allowUninstallers` | `false` | 是否允许启动名称里带「卸载 / uninstall」的程序 |
| `cacheSeconds` | `600` | 应用列表缓存时间 |

## 匹配规则

名称归一化：全角→半角、小写、去掉括号注释、「快捷方式」后缀和常见扩展名，再去掉空白与标点。

打分：完全一致 100、前缀一致 88、包含 76、反向包含 72、字符子序列 60。
90 分以上直接启动；76 分以上且明显领先才启动；其余都算歧义，返回候选。

## 安全边界

这是一个「能从聊天触发本机程序」的能力，所以默认值偏保守：

- **命令行 / 系统管理工具**（cmd、PowerShell、PowerShell ISE、Windows 终端、regedit、msconfig、
  mmc 控制台 `.msc` 等）默认不可启动，也不出现在 `app_list` 里
- **脚本**（`.bat` / `.ps1` / `.vbs` / `.hta` / `.reg` …）默认不可启动
- **卸载 / 修复程序**默认不可启动：这类程序真的会删软件
- `javascript:` / `data:` / `vbscript:` / `file:` 协议拒绝
- `app_close` 拒绝结束 `explorer`、`lsass`、`winlogon`、`csrss` 等系统关键进程，以及 DSH 宿主自己
- 被拦下时，工具会直接告诉你对应的 `allow*` 开关和「改哪、重启 Host」

插件自身不弹确认框，权限仍由 DSH 的会话与审批策略负责。

## 已知限制

- 只支持 Windows
- DSH 必须运行在**用户自己的交互式桌面会话**里；以服务方式启动的 DSH 会把应用启动到看不见的会话
- 只能启动程序，不能带命令行参数或打开指定工程文件
- 商店应用 / URI 目标无法复核进程名，只能报告「已请求 Windows 打开」
- 商店应用和 Steam 游戏没有稳定的进程名，`app_close` 需要直接给进程名
- 少数开始菜单条目是 shell 命名空间路径（形如 `{GUID}\…`），无法直接启动，会明确报错
- 没有设置页表单：配置只走 `cordis.patch.yml`。这样插件不依赖任何 `@deepseek-ai/*` 运行时包，
  用本地目录安装也能稳定加载

## 开发

```bash
npm run check   # 四个模块的语法检查
npm test        # node --test，19 条纯逻辑测试，不碰真实进程
```

```
index.js            工具注册、配置归一化、返回文案
lib/catalog.mjs     发现（Get-StartApps / Steam）、解析、名称匹配
lib/launcher.mjs    启动、进程复核、安全策略、结束进程
lib/powershell.mjs  UTF-8 PowerShell 调用
locale/             插件列表里的中英文标题与描述
icon.svg            插件图标
test/               单元测试
```

## 许可

[MIT](LICENSE)
