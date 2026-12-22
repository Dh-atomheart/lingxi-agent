# Lingxi 桌面 1.0 人工验收操作手册（方案 B）

这份手册面向没有开发经验的使用者。按顺序照做即可完成方案 B 的人工验收：
在干净的 Windows 桌面上启动受支持的“Tauri 壳 + 本机源码/venv Python
daemon”，检查托盘、开机启动、Windows 通知（Toast），并在有一次性测试
key 时完成一次真实模型的 Overview 端到端检查。

手册中的英文术语先解释如下：

- **仓库（repo）**：本项目文件夹 `lingxi-agent`，里面有全部源码。
- **Git Bash**：安装 Git for Windows 后自带的命令行窗口。本手册所有命令
  都默认在 Git Bash 中执行，因为仓库命令使用 Bash 写法。
- **venv**：项目自己的隔离 Python 环境，目录名为 `.venv`，不会弄乱系统
  Python。
- **daemon**：后台 Python 进程 `python -m lingxi daemon`，提供本地
  127.0.0.1 服务并执行对话任务。
- **Tauri 壳**：桌面窗口程序，负责窗口、托盘、快捷键和通知，本身不保存
  对话状态。
- **frozen sidecar**：PyInstaller 打包出来的独立 exe 原型。方案 B 下它
  是实验性的，不是本次验收对象，也不应该被启动。
- **隔离 home**：通过环境变量 `LINGXI_HOME` 指定的测试数据目录，放在
  `desktop-research/swarm/e2e/` 下，避免碰到真实的 `~/.lingxi-agent`。
- **API key**：调用模型服务所需的密钥。真实模型验收必须使用你提供的
  一次性测试 key，不要使用日常在用的重要 key。
- **托盘 / 通知区域**：Windows 任务栏右下角、时钟旁边的小图标区域，中文
  Windows 里常叫“通知区域”，英文叫 system tray。
- **Toast**：Windows 右下角弹出的系统通知横幅，也会进入通知中心
  （Win+N 打开）。
- **AUMID**：Windows 用来识别桌面应用的 Application User Model ID。
  本项目在 `desktop/src-tauri/tauri.conf.json` 里的标识符是
  `ai.lingxi.desktop`，产品显示名是 `Lingxi`。
- **验收记录**：`desktop-research/swarm/e2e/acceptance-2026-12-20.md`，
  用来填写每一步的 `pass` / `fail` / `blocked` / `not run` 和证据路径。

> 托盘菜单会跟随界面语言：`LINGXI_LANG=zh` 或中文 Windows UI 显示
> `打开 Lingxi` / `登录时启动 Lingxi` / `退出 Lingxi`；英文环境显示
> `Open Lingxi` / `Start Lingxi at login` / `Quit Lingxi`。下文沿用英文名，
> 实际操作时以当前语言显示的名称为准。

整个过程分成八步：

1. 准备一台干净的 Windows 虚拟机或备用电脑；
2. 安装 Git、uv、Node.js、Rust 和 C++ 构建工具；
3. 准备项目代码并创建 `.venv`；
4. 运行离线测试基线；
5. 启动桌面程序，测试托盘、恢复、退出和单实例；
6. 测试开机启动（Start at login）；
7. 配置一次性模型 key，测试真实模型 Overview 和 Toast 通知；
8. 保存截图、填写验收记录并把结果告诉助手。

> Round 79 自动化实测补充：在已暂存到 `%LOCALAPPDATA%\Lingxi\bin` 的
> Medium-integrity release exe 上，真实鼠标/键盘完成了左键恢复、菜单
> Open、Start at login 勾选切换（Run 写入并删除，`StartupApproved\Run`
> 残留由测试清理）、Quit 退出壳与 daemon；真实模型 Overview 已通过 UI
> 输入框完成并截图。Round 84 已补齐 Windows Toast/AUMID：一键启动器会
> 注册 `ai.lingxi.desktop` 开始菜单快捷方式；关闭“请勿打扰”后，真实
> Toast 横幅和通知中心条目均可见并已截图（`toast-banner-r84.png`、
> `dnd-off-r84.png`）。本手册保留为干净桌面复验步骤。

---

## 第 1 步：准备干净的 Windows 桌面

### 1.1 为什么不能用当前的自动构建机

当前自动构建机拒绝注册系统托盘图标：即使直接用 Win32 API 调用
`Shell_NotifyIconW(NIM_ADD)` 也返回 `0/E_FAIL`。这不是应用代码能绕过的
限制，所以必须在一台正常的 Windows 桌面上人工验收。

### 1.2 推荐做法

优先使用任意一种：

- 单位或团队提供的干净 Windows 10/11 虚拟机；
- 自己电脑上的 VirtualBox、VMware 或 Hyper-V 虚拟机；
- 一台不重要的备用 Windows 电脑。

不建议直接在自己的日常工作电脑上做开机启动测试，因为测试会临时修改
当前用户的启动项注册表。如果只能使用日常电脑，请只修改测试账号，并在
测试完成后确认托盘菜单里的 `Start Lingxi at login` 已经取消勾选。

### 1.3 虚拟机的基本要求

- Windows 10 或 Windows 11，64 位；
- 至少 4 GB 内存，建议 8 GB；至少 25 GB 空闲磁盘；
- 能联网：安装依赖和真实模型测试都需要网络；
- 在虚拟机窗口里用**本地账号交互登录**，不要在远程桌面、SSH、WinRM 或
  无界面的 CI 会话里测试；
- 记住登录密码。开机启动项属于当前 Windows 用户；
- 进入桌面后能看到任务栏和右下角的时钟、通知区域；
- 关闭“专注助手 / 勿扰模式”（Focus Assist / Do Not Disturb）；
- 打开“设置 → 系统 → 通知（Settings > System > Notifications）”，确认
  通知总开关打开。

如果使用 VirtualBox：从官网安装 VirtualBox，再安装 Windows 11 或
Windows 10 镜像；安装完成后在虚拟机窗口里登录。建议安装 Guest Additions
以方便复制粘贴和截图。Hyper-V 和 VMware 也同理。

### 1.4 检查当前会话

登录后打开 Git Bash（后面第 2 步安装 Git 后可用），执行：

```bash
tasklist | grep -i explorer
cmd //c ver
```

确认：

- 至少有一个 `explorer.exe` 进程；
- 最好只有一个 `explorer.exe`；如果有一堆旧的 explorer 进程，先重启一次
  虚拟机再继续；
- `ver` 命令会显示 Windows 版本，记下来，后面要写进验收记录。

---

## 第 2 步：安装需要的软件

需要安装五样东西：Git、uv、Node.js、Rust、Visual Studio C++ 构建工具。
如果你不会用命令行安装，也可以用官网安装包，只要安装完能在新开的 Git
Bash 中运行后面的 `--version` 检查即可。

### 2.1 用管理员 PowerShell 批量安装（可选）

在开始菜单搜索 PowerShell，右键“以管理员身份运行”，依次执行：

```powershell
winget install --id Git.Git -e --source winget
winget install --id astral-sh.uv -e --source winget
winget install --id OpenJS.NodeJS.LTS -e --source winget
winget install --id Rustlang.Rustup -e --source winget
winget install --id Microsoft.VisualStudio.2022.BuildTools -e --source winget
```

如果某条命令提示找不到包，就去对应官网下载安装包：

- Git：<https://git-scm.com/download/win>
- uv：<https://docs.astral.sh/uv/getting-started/installation/>
- Node.js：<https://nodejs.org/>（选 LTS 版本）
- Rust：<https://rustup.rs/>
- Visual Studio Build Tools：<https://visualstudio.microsoft.com/visual-cpp-build-tools/>

### 2.2 安装 C++ 构建工具组件

只安装 Visual Studio Build Tools 还不够，需要选上 C++ 组件：

1. 在开始菜单打开 **Visual Studio Installer**。
2. 找到 **Visual Studio Build Tools 2022**，点击“修改（Modify）”。
3. 勾选工作负载 **使用 C++ 的桌面开发（Desktop development with C++）**。
4. 确认右侧包含 MSVC 编译器、Windows 10/11 SDK，然后点击安装。
5. 安装完成后重启一次电脑或至少重新打开命令行。

Windows 11 自带 WebView2 Runtime。如果以后启动窗口时报 WebView2 相关
错误，再安装 Microsoft Edge WebView2 Runtime。

### 2.3 检查安装是否成功

关闭 PowerShell，重新打开一个 **Git Bash**，执行：

```bash
git --version
uv --version
node --version
cargo --version
rustc --version
```

每个命令都应该打印一个版本号。如果某个命令提示 `command not found`，
重新打开 Git Bash；仍然不行就重新安装对应软件。

---

## 第 3 步：准备项目代码和 Python 环境

### 3.1 把项目放进虚拟机

把当前这台电脑上的整个项目文件夹 `lingxi-agent` 复制到虚拟机里，例如：

```text
C:\Users\你的用户名\lingxi-agent
```

复制时注意：

- 不要复制 `.env` 文件，避免把真实 key 带进虚拟机；
- 可以不复制 `.venv` 目录，第 3.3 步会在虚拟机里重新创建；
- 可以不复制 `desktop\src-tauri\target` 目录，它会在编译时重新生成，但
  第一次编译会慢一些；
- 保留 `.git` 目录更好，这样你能用 `git log --oneline -5` 看到代码基线
  提交 `a7bea07`（以及之后只改文档的提交）。

如果项目已经推送到可访问的 Git 仓库，也可以在虚拟机里用
`git clone <仓库地址> lingxi-agent`，然后切换到包含提交 `a7bea07` 的分支。

### 3.2 进入项目并确认提交

打开 Git Bash，执行：

```bash
cd ~/lingxi-agent
pwd
git log --oneline -5 2>/dev/null || true
ls -la .env 2>/dev/null || echo "没有 .env，很好"
```

期望结果：

- `pwd` 显示 `/c/Users/你的用户名/lingxi-agent`；
- 如果有 `.git`，`git log --oneline -5` 里能看到包含 `a7bea07` 的提交；
- 目录下没有 `.env`。如果存在 `.env`，先把它改名移走，例如：
  `mv .env .env.backup-do-not-use`，避免测试期间读到真实配置。

### 3.3 创建 Python 虚拟环境并安装依赖

在项目根目录的 Git Bash 中执行：

```bash
uv venv --python 3.11
uv pip install -e ".[dev]"
```

说明：

- 第一条命令在项目下创建 `.venv` 目录，并准备 Python 3.11；如果系统已经
  装了其他符合要求的 Python（>=3.11），也可以用 `uv venv`。
- 第二条命令安装 Lingxi 及测试所需依赖（pytest、ruff 等）。第一次执行
  需要联网，可能要一两分钟。

检查：

```bash
.venv/Scripts/python.exe --version
.venv/Scripts/python.exe -c "import lingxi; print(lingxi.__version__)"
```

期望打印 Python 3.11.x 和 `0.1.11` 这样的版本号。

---

## 第 4 步：运行离线测试基线

这些测试不调用真实模型，也不需要 API key。在 Git Bash 中依次执行：

```bash
node --test desktop/tests/*.test.mjs
cargo test --locked --manifest-path desktop/src-tauri/Cargo.toml
.venv/Scripts/python.exe -m ruff check --no-cache lingxi evals scripts
.venv/Scripts/python.exe -m pytest -q -p no:cacheprovider evals/deterministic
```

说明：

- 第一次执行 `cargo test` 需要下载 Rust 依赖并编译，可能需要几分钟到
  十几分钟；以后可以加 `--offline` 加速。
- 如果提示 `cargo` 找不到或 MSVC 链接器找不到，回到第 2 步确认 Rust 和
  C++ 构建工具装好，并重新打开 Git Bash。
- 测试期间请不要关闭窗口。

参考结果（2026-12-20 在提交 `a7bea07` 上实测）：

| 命令 | 期望结果 |
|---|---|
| Node 测试 | `tests 36`、`pass 36`、`fail 0` |
| Rust 测试 | `13 passed; 0 failed` |
| ruff | `All checks passed!` |
| Python 确定性测试 | `1891 passed, 63 skipped`，`0 failed` |

跳过数量可能因为虚拟机可选依赖不同而略有差别，但必须是 `0 failed`。
把这些结果记到验收记录里。如果某条命令失败，先不要继续，把完整错误
截图或复制下来（不要包含 key）交给助手排查。

---

## 第 5 步：启动受支持的桌面程序并测试托盘

### 5.1 设置隔离环境变量

每次打开新的 Git Bash 测试窗口，都先执行下面这一组命令：

```bash
cd ~/lingxi-agent
REPO_WIN="$(cygpath -m "$PWD")"
export LINGXI_HOME="$REPO_WIN/desktop-research/swarm/e2e/accept-home"
export LINGXI_REPO_ROOT="$REPO_WIN"
export LINGXI_PYTHON="$REPO_WIN/.venv/Scripts/python.exe"
export LINGXI_WEBVIEW_DATA_DIR="$REPO_WIN/desktop-research/swarm/e2e/accept-webview"
mkdir -p "$LINGXI_HOME" "$LINGXI_WEBVIEW_DATA_DIR"
```

`cygpath -m` 会把 Git Bash 的 `/c/Users/...` 形式转换成 Windows 程序能
直接识别的 `C:/Users/...` 形式。当前代码也会转换 MSYS 的 `/d/...` 这类
盘符路径，但仍建议按上面的写法使用 `REPO_WIN`，避免旧版本或不同启动
方式把 WebView 数据目录解析到错误位置并报“拒绝访问”。

确认 `LINGXI_HOME` 指向的是项目里的 `desktop-research/...`，不是用户目录
下的 `.lingxi-agent`：

```bash
echo "$LINGXI_HOME"
```

### 5.2 启动应用

最省事的方式：在文件资源管理器中打开项目根目录（例如
`C:\Users\你的用户名\lingxi-agent`），双击 `start-desktop.vbs`（不弹出命令行
窗口）或 `start-desktop.cmd`。脚本沿用与 CLI / Web 相同的用户 home，
并启动桌面窗口；如果编译产物不存在，它会先尝试编译。脚本会优先使用 release 版程序，并把最终
可执行文件复制到 `%LOCALAPPDATA%\Lingxi\bin\lingxi-desktop.exe` 后启动。
如需隔离测试，请先在启动脚本的环境里显式设置 `LINGXI_HOME`（以及可选的
`LINGXI_WEBVIEW_DATA_DIR`）；脚本会保留已有值，不会自动写入测试目录。

当前这台自动构建机的工作区带有 Windows Low 完整性标签。直接双击或从
Git Bash 运行工作区里的 `target\debug\lingxi-desktop.exe`，进程会被降为
Low 完整性，调用托盘注册时 Windows 返回“拒绝访问”。启动脚本把程序复制
到正常的 `%LOCALAPPDATA%` 目录后再启动，从而以 Medium 完整性运行并正常
注册托盘。请不要绕过启动脚本直接运行调试版 exe。

如果需要看完整输出或手动控制环境，继续在 Git Bash 中执行：

```bash
cargo run --manifest-path desktop/src-tauri/Cargo.toml
```

第一次会编译 Tauri 壳，可能需要几分钟。正常启动后：

- 打开一个标题为 `Lingxi` 的桌面窗口，内容是 Lingxi 的图形控制台；
- Git Bash 窗口保持打开，不要关闭；
- 测试数据目录下出现 `daemon.json`：

```bash
ls -l "$LINGXI_HOME/daemon.json"
```

**重要安全提醒：** 不要打开、复制或截图 `daemon.json` 的内容，它包含本地
访问令牌（token）。验收证据里只写“文件存在”即可。

确认没有启动 frozen sidecar：

```bash
tasklist | grep -i "lingxi-daemon" || echo "没有 frozen sidecar，正确"
tasklist | grep -i "python" | head
```

应该看到 Python 进程，而不是 `lingxi-daemon.exe`。

### 5.3 检查托盘图标是否注册成功

1. 看 Git Bash 窗口，启动阶段**不应该**出现类似下面的文字：
   `lingxi: tray icon is not registered with the system notification area yet`
   或 `lingxi: could not verify tray icon registration`。
2. 看任务栏右下角。如果没看到 Lingxi 图标，点击通知区域旁的向上小箭头
   `^`（Windows 11 可能默认把新图标放进折叠区）。
3. 如果提示“尚未注册”，应用会在约 20 秒内每 2 秒重试一次。可以等 20 秒
   再看图标是否出现。如果图标出现，后续隐藏到托盘可能正常；如果 20 秒后
   仍没有图标并且终端报未注册，这项算失败，记下终端原话和截图。

记录：托盘图标是否可见、是否在折叠区、终端是否有报错。截图保存到
`desktop-research/swarm/e2e/evidence/`，例如 `01-tray-visible.png`。

### 5.4 逐项测试托盘行为

建议先创建证据目录：

```bash
mkdir -p desktop-research/swarm/e2e/evidence
```

按下面顺序操作，每项做完在验收记录里勾选：

1. **左键恢复**：先点窗口右上角的 `X`。如果托盘注册成功，窗口会隐藏到
   托盘，程序仍在运行。然后左键单击托盘里的 Lingxi 图标，窗口应该恢复
   并回到前台。截图隐藏状态和恢复后状态。
2. **右键菜单 Open Lingxi**：再次关闭窗口隐藏，然后右键单击托盘图标，
   应看到菜单项 `Open Lingxi`、`Start Lingxi at login`、`Quit Lingxi`。
   点击 `Open Lingxi`，窗口应恢复并聚焦。
3. **Ctrl+Shift+L**：最小化或关闭窗口到托盘后，按键盘 `Ctrl+Shift+L`，
   窗口应恢复，且文字输入框（发送消息的输入框）获得焦点。可以直接打字
   确认光标出现在输入框。
4. **单实例**：保持应用正在运行（窗口可显示或隐藏），新开一个 Git Bash，
   重新执行 5.1 的全部 `export` 命令，再运行已经编译好的程序：

   ```bash
   ./desktop/src-tauri/target/debug/lingxi-desktop.exe
   ```

   第二个窗口应该很快退出，不会弹出第二个 Lingxi 窗口，而是把已有窗口
   恢复并聚焦。不要同时启动两份独立的 daemon。可以对比 `daemon.json`
   的修改时间或记录 `ls -l "$LINGXI_HOME/daemon.json"`，确认没有新文件
   或新进程。
5. **Quit Lingxi**：右键托盘图标，点击 `Quit Lingxi`。等待几秒，确认：
   - 桌面窗口消失；
   - Git Bash 里的 `cargo run` 命令结束并回到提示符；
   - `daemon.json` 被清理：

   ```bash
   test -f "$LINGXI_HOME/daemon.json" && echo "仍存在，异常" || echo "已清理，正常"
   tasklist | grep -i "python" || echo "daemon 已退出"
   ```

   如果应用是重新启动后的第一次退出，确保当前没有活动对话，避免触发
   “等任务完成后延迟退出”的预期行为。

完成第 5 步后，把结果填入验收记录中 “Tray, restore and Quit” 和
“Supported runtime lifecycle” 两行；只有全部检查都通过才写 `pass`。

---

## 第 6 步：测试开机启动（Start at login）

这个测试只会影响当前 Windows 测试用户，不会影响真实日常电脑的其他人。
如果你的虚拟机是专门为验收准备的，可以放心操作；测试结束记得取消勾选。

1. 按第 5.1、5.2 节重新启动 Lingxi，保持运行。
2. 右键点击托盘图标，查看 `Start Lingxi at login` 初始应该是**未勾选**。
3. 左键点击 `Start Lingxi at login`，让它变成**勾选**状态。
4. 打开 Git Bash 执行：

   ```bash
   reg query 'HKCU\Software\Microsoft\Windows\CurrentVersion\Run'
   ```

   在输出里找到包含 `Lingxi` 或本项目路径的值。记下这一项的完整名称和
   数据（通常是 `Lingxi` 开头的一行）。可以截图保存为
   `02-start-login-enabled.png`。
5. 确认开机启动项在重启应用后仍保持勾选：
   - 右键托盘图标，点击 `Quit Lingxi` 退出；
   - 重新执行第 5.1、5.2 节启动应用；
   - 右键托盘图标，确认 `Start Lingxi at login` 仍是勾选状态；
   - 再次 `reg query`，启动项仍然存在。
6. 再点击一次 `Start Lingxi at login` 取消勾选。
7. 再执行 `reg query 'HKCU\Software\Microsoft\Windows\CurrentVersion\Run'`，
   确认包含 Lingxi 的启动项已经消失。截图保存为
   `03-start-login-disabled.png`。
8. 建议再做一次重启应用，确认菜单里恢复未勾选。

如果在点击时终端打印 `lingxi: could not change login start: ...`，说明
修改启动项失败，记录报错原文，不要把这一项写成 `pass`。

正常完成后，在验收记录 “Start at login” 一行填写 `pass` 并写证据文件名。

---

## 第 7 步：配置一次性模型 key，测试真实模型 Overview 和 Toast

如果你暂时没有可用的一次性模型 key，可以跳过第 7 步，在验收记录中把
“Natural-model Overview E2E” 和 “Native notification and Toast” 记为
`blocked` 或 `not run`，并告诉助手。下面步骤仅适用于你愿意提供一次性
测试 key 的情况。

### 7.1 先决定用哪家模型和 key

本仓库默认支持多家 provider。下面以 Anthropic 为例，其他 provider 只需
替换 `LINGXI_PROVIDER` 和 key。常见 provider 标识（来自
`lingxi/providers.toml`）：

| provider 标识 | 说明 |
|---|---|
| `anthropic` | Anthropic（默认） |
| `openai` | OpenAI |
| `deepseek` | DeepSeek |
| `openrouter` | OpenRouter |
| `gemini` | Google Gemini |

准备一把**专门用于本次测试的一次性 key**，最好设置额度上限；测试结束后
去 provider 控制台撤销或删除它。不要把常用主力 key 贴进任何文档或终端
历史。

### 7.2 完全退出旧应用

先在前一个 Git Bash 中通过托盘菜单 `Quit Lingxi` 退出应用，等待进程结束：

```bash
tasklist | grep -i "python" || echo "没有残留 python 进程"
```

如果同一个桌面用户还开着之前的 Lingxi 实例，第二次启动只会聚焦旧窗口，
不会读取新的模型环境变量。所以必须先彻底退出。

### 7.3 在一个新的 Git Bash 里设置隔离环境和 key

打开新的 Git Bash，执行：

```bash
cd ~/lingxi-agent
REPO_WIN="$(cygpath -m "$PWD")"
export LINGXI_HOME="$REPO_WIN/desktop-research/swarm/e2e/model-home-20261220"
export LINGXI_WEBVIEW_DATA_DIR="$REPO_WIN/desktop-research/swarm/e2e/model-webview-20261220"
export LINGXI_REPO_ROOT="$REPO_WIN"
export LINGXI_PYTHON="$REPO_WIN/.venv/Scripts/python.exe"
export LINGXI_PROVIDER="anthropic"
mkdir -p "$LINGXI_HOME" "$LINGXI_WEBVIEW_DATA_DIR"
read -rsp "粘贴一次性测试 key（输入时不会显示）: " LINGXI_API_KEY; echo
export LINGXI_API_KEY
```

注意：

- `read -rsp` 让你粘贴 key 时屏幕不显示内容，也不会把 key 写进 Bash
  历史文件；
- 如果使用 OpenAI，把 `export LINGXI_PROVIDER="anthropic"` 改成
  `export LINGXI_PROVIDER="openai"`；其他 provider 同理；
- 如果默认模型在你的账号下不可用，再额外设置模型 ID，例如：
  `export LINGXI_MODEL="你的模型ID"`；不知道用哪个可以问助手，但不要把
  key 发给助手；
- 不要把 key 写入 `.env`、验收记录、截图、聊天记录或任何项目文件；
- 如果只是临时测试，不要修改 Windows 用户环境变量或系统环境变量，只在
  这个 Git Bash 窗口里 `export`，关闭窗口即失效。

检查变量名是否存在但不打印 key 的值：

```bash
echo "provider=$LINGXI_PROVIDER model=${LINGXI_MODEL:-默认模型}"
echo "home=$LINGXI_HOME"
test -n "$LINGXI_API_KEY" && echo "key 已设置（不显示内容）"
```

### 7.4 启动应用并完成真实模型 Overview 检查

仍在同一个 Git Bash 中执行：

```bash
cargo run --manifest-path desktop/src-tauri/Cargo.toml
```

启动后：

1. 等窗口加载完成，确认页面没有“缺少 API key”或认证错误提示。
2. 在页面底部的聊天输入框输入一句简单的自然语言请求，不要带敏感内容：

   ```text
   请只回答这一句话，不要调用任何工具：1+1 等于几？
   ```

3. 按回车发送，等待回复完成。需要观察并截图记录：
   - 助手确实返回了模型生成的回复；
   - Overview 里的运行流程卡片显示了真实的 provider 和模型名称；
   - 有真实的 LLM 调用时长、输入/输出用量等字段；如果 provider 没有返回
     用量，页面显示未知是正常的，不要把它当成失败；
   - 上下文大小（messages / chars）等字段如果显示，应与本次调用对应；
   - 如果模型调用了工具，时间线应显示工具调用和结果；简单问题通常不会调用
     工具，这也正常。
4. 把截图保存到 `desktop-research/swarm/e2e/evidence/`，例如
   `04-real-model-overview.png`，**截图前确认没有露出 key、token 或
   `daemon.json`**。
5. 在验收记录中写明：使用的 provider 和模型、是否真实模型调用、截图或
   trace 文件路径。

如果出现 401、403、404、余额不足或模型不存在，先检查 provider、key 和
`LINGXI_MODEL` 是否正确；解决不了就记录错误信息（不要带 key）并标为
`fail` 或 `blocked`，不要伪造 `pass`。

### 7.5 测试 Windows Toast 通知

Toast 只有在网页窗口处于隐藏状态且一个后台对话运行到结束时才会触发。
因此建议在真实模型已经配置好的这个会话里测试：

1. 确认第 7.4 节的模型调用可以正常完成。
2. 在聊天输入框发送一个简单请求，例如：

   ```text
   请只回答这一句话，不要调用任何工具：收到请回答“完成”。
   ```

3. 发送后立刻点窗口右上角的 `X`，把窗口隐藏到托盘（如果第 5 步确认托盘
   正常，这一步会隐藏窗口而不是退出；如果窗口直接退出，说明托盘注册仍
   失败，需要先解决托盘问题）。
4. 等待几秒到十几秒，让后台对话完成。观察屏幕右下角是否弹出 Windows
   通知横幅，内容应只有通用提示文字（例如 `Lingxi reply ready` 或
   `Lingxi run needs attention`），不应包含你的提问、模型回复、工具输出
   或 token。
5. 按 `Win+N` 打开 Windows 通知中心，确认通知还在通知中心里；确认通知
   来源显示的应用名是 `Lingxi`（对应产品名；如需核对 AUMID，可对照
   `desktop/src-tauri/tauri.conf.json` 里的 `identifier: ai.lingxi.desktop`）。
6. 截图保存横幅和通知中心，例如 `05-toast-banner.png`、
   `06-notification-center.png`。
7. 检查窗口可见时不会弹 Toast，以及取消运行不会弹 Toast（如果愿意加测，
   记录结果；至少完成上面隐藏窗口完成的正常流程）。

如果 Toast 没有出现，依次检查：

- Windows 设置 → 系统 → 通知：通知总开关打开，Lingxi 的通知开关打开；
- 专注助手/勿扰模式是否打开；打开时先关闭再测；
- 窗口是否真的隐藏到托盘（关闭后窗口消失但进程仍在）；
- 对话是否已经完成（重新显示窗口查看回复）；
- 等 10 到 20 秒再按 `Win+N` 查看通知中心。

仍然没有出现，就记录 `fail`，保存设置截图和终端输出，交给助手排查。
不要把没有看到的通知写成 `pass`。

### 7.6 测试结束后清理

1. 右键托盘图标，点击 `Quit Lingxi` 退出应用。
2. 关闭这个 Git Bash 窗口，或在窗口中执行 `unset LINGXI_API_KEY`，让
   key 从进程环境中消失。
3. 去模型服务商控制台撤销或删除这把一次性测试 key。
4. 不要把任何 key 或 `daemon.json` 内容写进验收文档。

---

## 第 8 步：填写验收记录并通知助手

### 8.1 准备证据文件夹

建议统一放在：

```text
desktop-research/swarm/e2e/evidence/
```

可以用截图工具（`Win+Shift+S` 或 `PrintScreen`）截图，保存文件名包含
序号和内容，例如：

- `01-tray-visible.png`
- `02-start-login-enabled.png`
- `03-start-login-disabled.png`
- `04-real-model-overview.png`
- `05-toast-banner.png`
- `06-notification-center.png`

任何截图或文本证据都不能包含 API key、本地 token 或 `daemon.json` 内容。

### 8.2 编辑验收记录

用记事本或 VS Code 打开：

```text
desktop-research/swarm/e2e/acceptance-2026-12-20.md
```

找到 `Run header` 表格，把可以填的字段补全：

- `Date and tester`：日期和你的名字或“人工验收”；
- `Host or VM, Windows build`：虚拟机名称和 `ver` 显示的版本；
- `User session, desktop, Explorer count`：可以执行第 1.4 节命令的结果；
- `Daemon command and isolated home`：`python -m lingxi daemon` 和隔离目录；
- `Model path (real, fake-model or none)`：若做了真实模型填 `real`，否则
  填 `none` 或 `blocked`。

再找到 `Live acceptance status` 表格，把对应行从 `blocked` / `not run`
改成实际结果，并在 `Evidence path` 列写上证据文件相对路径。例如：

```markdown
| Tray, restore and Quit | pass | desktop-research/swarm/e2e/evidence/01-tray-visible.png |
| Start at login | pass | desktop-research/swarm/e2e/evidence/02-start-login-enabled.png; desktop-research/swarm/e2e/evidence/03-start-login-disabled.png |
| Native notification and Toast | pass | desktop-research/swarm/e2e/evidence/05-toast-banner.png; desktop-research/swarm/e2e/evidence/06-notification-center.png |
| Natural-model Overview E2E | pass | desktop-research/swarm/e2e/evidence/04-real-model-overview.png; provider=实际provider, model=实际模型 |
```

状态词含义：

- `pass`：该项下所有检查都亲眼确认通过；
- `fail`：实际尝试了但某项不符合预期；
- `blocked`：环境或 key 条件不具备，无法尝试；
- `not run`：本轮没有执行。

只通过一部分时不要写 `pass`，请写 `fail` 并在证据路径里说明哪一小项
通过、哪一小项失败。失败也是有效结果，不要为了通过而修改结论。

### 8.3 告诉助手继续

完成后直接回复助手，例如：

```text
人工验收完成，验收记录已更新在 desktop-research/swarm/e2e/acceptance-2026-12-20.md，证据在 desktop-research/swarm/e2e/evidence/。托盘和 Start at login 为 pass，Toast 为 pass，真实模型 Overview 为 pass（provider=...，model=...）。
```

如果其中某一项失败或没有 key，也请明确写出来，例如：

```text
人工验收完成，但 Toast 为 fail，截图在 ...，终端报错是 ...
没有可提供的一次性模型 key，真实模型 E2E 保持 blocked。
```

助手收到后会核对证据、更新 `desktop/ACCEPTANCE.md` 与研究验收记录并
提交收尾改动，然后关闭方案 B 阻塞。

---

## 常见问题排查

### 运行 `uv`、`cargo` 或 `node` 提示 command not found

关闭并重新打开 Git Bash；仍然不行就确认安装软件时勾选了“加入 PATH”，
或注销/重启 Windows。再执行 `git --version` 等命令检查。

如果 `cargo` 或 `rustc` 能运行，但提示没有默认工具链，再在 Git Bash 中
执行 `rustup default stable`，等待安装完成。

### `cargo run` 或 `cargo test` 报联网/缓存错误

第一次编译需要联网下载依赖。本手册的命令没有加 `--offline`；只有依赖
已经下载完成后才适合加 `--offline`。如果下载失败，检查虚拟机网络和代理。

### 窗口打不开或编译报 WebView2 / 链接器错误

先确认第 2.2 节的 C++ 桌面开发工作负载已经安装并重启过；Windows 10
如果缺少 WebView2，请从微软官网安装 Evergreen WebView2 Runtime。

### 启动后终端出现 tray icon is not registered

说明系统通知区域没有接受托盘图标。等待 20 秒看是否自动重试成功；如果
仍然没有图标，并且点击关闭窗口是直接退出而不是隐藏到托盘，请：

- 确认不是在远程桌面、服务会话或无交互会话中运行；
- 确认只有一个 `explorer.exe`，可以重启虚拟机再试；
- 仍然失败就保留终端完整报错和截图，把该验收项记为 `fail` 或
  `blocked`，通知助手；不要强行写成 `pass`。

### 关闭窗口后程序直接退出了

这说明托盘图标没有注册成功，应用触发了安全回退：没有托盘图标时不再
隐藏窗口，避免用户找不到程序。回到上一条排查原因。

### 托盘右键菜单里没有 `Start Lingxi at login`

确认你点的是 Lingxi 托盘图标，而不是桌面快捷方式；确认应用是本次按
第 5 步启动的受支持壳，而不是旧实例。先托盘 Quit，再重新启动。

### Toast 不出现

按第 7.5 节的检查顺序逐项排查：系统通知开关、Lingxi 的通知权限、专注
助手/勿扰模式、窗口是否真正隐藏、对话是否已经完成。Windows 11 可能把
新应用通知默认关闭，需要到“设置 → 系统 → 通知”里找到 Lingxi 打开。

### 怎么确认没有把真实个人数据混进来

隔离测试前先在启动它的终端里显式设置 `LINGXI_HOME`，再执行
`echo "$LINGXI_HOME"`，确认路径里有 `desktop-research/swarm/e2e/`。
`start-desktop.cmd` 不会覆盖你传入的 `LINGXI_HOME`；不设置时它会和用户日常的
CLI / Web 共用同一个 home。不要在项目根目录创建 `.env`。如果不小心运行到了
真实目录，停止测试并告诉助手，不要删除任何真实数据。

### 测试中断或想完全重新开始

1. 托盘右键 `Quit Lingxi`；如果窗口卡住，在任务管理器结束 `Lingxi`
   和本次测试启动的 Python 进程。
2. 确认 `tasklist | grep -i python` 没有本次 daemon 残留。
3. 关闭所有测试 Git Bash 窗口；重新打开一个新窗口，从第 5.1 节重新
   设置环境变量。
4. 如果需要清理隔离数据，只操作 `desktop-research/swarm/e2e/` 下你自己
   新建的测试目录，绝对不要删除 `C:\Users\你\.lingxi-agent` 或任何真实
   用户目录。

---

## 一页速查表

```bash
# 1. 进入项目
cd ~/lingxi-agent

# 2. 安装一次
uv venv --python 3.11
uv pip install -e ".[dev]"

# 3. 离线基线（第一次 cargo 不加 --offline）
node --test desktop/tests/*.test.mjs
cargo test --locked --manifest-path desktop/src-tauri/Cargo.toml
.venv/Scripts/python.exe -m ruff check --no-cache lingxi evals scripts
.venv/Scripts/python.exe -m pytest -q -p no:cacheprovider evals/deterministic

# 4. 托盘/Start at login 测试会话
REPO_WIN="$(cygpath -m "$PWD")"
export LINGXI_HOME="$REPO_WIN/desktop-research/swarm/e2e/accept-home"
export LINGXI_REPO_ROOT="$REPO_WIN"
export LINGXI_PYTHON="$REPO_WIN/.venv/Scripts/python.exe"
export LINGXI_WEBVIEW_DATA_DIR="$REPO_WIN/desktop-research/swarm/e2e/accept-webview"
mkdir -p "$LINGXI_HOME" "$LINGXI_WEBVIEW_DATA_DIR"
cargo run --manifest-path desktop/src-tauri/Cargo.toml

# 5. 退出后检查
test -f "$LINGXI_HOME/daemon.json" && echo "仍存在" || echo "已清理"
reg query 'HKCU\Software\Microsoft\Windows\CurrentVersion\Run'

# 6. 真实模型会话（先 Quit 旧应用，开新 Git Bash）
REPO_WIN="$(cygpath -m "$PWD")"
export LINGXI_HOME="$REPO_WIN/desktop-research/swarm/e2e/model-home-20261220"
export LINGXI_WEBVIEW_DATA_DIR="$REPO_WIN/desktop-research/swarm/e2e/model-webview-20261220"
export LINGXI_REPO_ROOT="$REPO_WIN"
export LINGXI_PYTHON="$REPO_WIN/.venv/Scripts/python.exe"
export LINGXI_PROVIDER="anthropic"
mkdir -p "$LINGXI_HOME" "$LINGXI_WEBVIEW_DATA_DIR"
read -rsp "粘贴一次性测试 key（不显示）: " LINGXI_API_KEY; echo
export LINGXI_API_KEY
cargo run --manifest-path desktop/src-tauri/Cargo.toml

# 7. 结束
# 托盘右键 Quit Lingxi，然后 unset LINGXI_API_KEY 并撤销一次性 key
```

最后再次强调：**不要把 API key、`daemon.json` 内容或本地 token 放进
截图、命令行历史、聊天消息或验收记录。**
