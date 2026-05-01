# Windsurf Auto Tools

一套用于自动化 [Windsurf IDE](https://windsurf.com) 账号注册、试用开通与取消订阅的工具集。包含浏览器油猴脚本（Tampermonkey UserScript）和 Node.js + Playwright 批量自动化脚本。

> **免责声明**：本项目仅供学习自动化技术使用，请遵守相关服务条款。

---

## 项目结构

```
windsurf-auto-tools/
├── gmail-verification-code.user.js      # Gmail 验证码提取器（油猴脚本）
├── windsurf-auto-signup.user.js         # Windsurf 自动注册助手（油猴脚本）
├── windsurf-batch-signup/               # Node.js 批量自动化脚本
│   ├── signup.mjs                       # 批量注册脚本（Playwright）
│   ├── trial.mjs                        # 批量开通试用 + 取消订阅脚本
│   └── package.json
└── README.md
```

---

## 功能概览

### 1. Gmail 验证码提取器 (`gmail-verification-code.user.js`)

**功能**：在 Gmail 页面自动识别并提取验证码，显示悬浮窗方便一键复制。

**特点**：
- 支持中英文验证码格式（verification code / 验证码 / OTP 等）
- 支持 4~8 位数字验证码
- 既能从打开的邮件正文提取，也能从邮件列表摘要中提取
- 悬浮窗点击即复制，30 秒自动消失
- 使用 MutationObserver + 定时轮询双保险机制，不遗漏任何验证码

### 2. Windsurf 自动注册助手 (`windsurf-auto-signup.user.js`)

**功能**：在浏览器中提供可视化控制面板，批量自动完成 Windsurf 账号注册。

**特点**：
- 悬浮式控制面板 UI（Catppuccin 风格暗色主题）
- 支持从 Excel 粘贴账号列表（邮箱 + 密码）
- 自动填写注册表单（姓名、邮箱、密码、勾选条款）
- 通过 Tampermonkey 跨标签页通信自动从 Gmail 获取验证码
- 人机验证检测 + 提示手动完成
- 支持手动输入验证码作为备选
- 注册完成后自动汇总结果并复制到剪贴板

### 3. 批量注册脚本 (`windsurf-batch-signup/signup.mjs`)

**功能**：使用 Playwright 自动化浏览器，从 Excel 读取账号批量注册 Windsurf。

**特点**：
- 从 `.xlsx` 文件读取邮箱和密码（A列邮箱、B列密码）
- 使用持久化浏览器配置，Gmail 只需首次手动登录
- 自动获取 Gmail 验证码（打开 Gmail 标签页扫描）
- 注册成功后自动在 Excel C 列标记 ✅
- 支持断点续跑（自动跳过已完成的账号）
- 支持 `--start` / `--end` 指定范围

### 4. 批量试用 + 取消订阅脚本 (`windsurf-batch-signup/trial.mjs`)

**功能**：批量登录已注册账号，开通 Pro 试用，通过支付宝扫码支付后自动取消订阅。

**特点**：
- 使用真实 Chrome 浏览器（CDP 连接），绕过 Cloudflare 检测
- 自动登录 → 点击试用 → 填写 Stripe 支付信息 → 等待扫码 → 取消订阅
- 支付成功后 D 列标记 ✅，取消成功后 E 列标记 ✅
- 支持断连自动重连
- Excel 写入失败自动重试（最多 5 次）

---

## 技术实现思路

### 整体架构

```
┌─────────────────────────────────────────────────────┐
│                   两种使用方式                        │
├───────────────────────┬─────────────────────────────┤
│   方式 A: 油猴脚本     │    方式 B: Node.js 脚本      │
│   (浏览器内运行)       │    (命令行运行)               │
├───────────────────────┼─────────────────────────────┤
│ windsurf-auto-signup  │  signup.mjs (Playwright)     │
│      +                │  trial.mjs  (CDP + Chrome)   │
│ gmail-verification    │                              │
│      ↕                │       ↕                      │
│ GM_setValue 跨标签通信  │  Playwright 多页面管理        │
│      ↕                │       ↕                      │
│   Gmail 标签页         │   Gmail 标签页               │
└───────────────────────┴─────────────────────────────┘
```

### 核心设计

1. **验证码提取**：多层正则表达式优先级匹配（精确模式 → 宽松模式），覆盖中英文场景
2. **跨页面通信**：
   - 油猴版：通过 `GM_setValue` / `GM_addValueChangeListener` 实现跨标签页数据传递
   - Playwright 版：同一个 BrowserContext 下多页面直接操作
3. **反自动化检测**：
   - `signup.mjs`：Playwright 持久化上下文 + `--disable-blink-features=AutomationControlled`
   - `trial.mjs`：直接启动真实 Chrome 并通过 CDP 连接，完全绕过 Playwright 指纹检测
4. **状态持久化**：Excel 实时写入结果，支持中断后续跑

---

## 使用方法

### 方式 A：油猴脚本（适合少量账号）

#### 前置条件
- 安装 [Tampermonkey](https://www.tampermonkey.net/) 浏览器扩展

#### 安装步骤
1. 在 Tampermonkey 中新建脚本，粘贴 `gmail-verification-code.user.js` 的内容并保存
2. 在 Tampermonkey 中新建脚本，粘贴 `windsurf-auto-signup.user.js` 的内容并保存
3. 修改 `windsurf-auto-signup.user.js` 中的 `CFG.firstName` 和 `CFG.lastName`

#### 使用
1. 打开 [Windsurf 注册页面](https://windsurf.com/account/register)
2. 右上角出现控制面板
3. 输入姓名，粘贴账号列表（每行：`邮箱 密码`）
4. 点击 **▶ 开始**
5. 遇到人机验证时手动完成
6. 验证码会自动从 Gmail 获取（需要同一浏览器已登录 Gmail）

---

### 方式 B：Node.js 脚本（适合大批量）

#### 前置条件
- [Node.js](https://nodejs.org/) v18+
- Google Chrome（`trial.mjs` 需要）

#### 安装

```bash
cd windsurf-batch-signup
npm install
npx playwright install chromium
```

#### 准备 Excel 文件

在 `windsurf-batch-signup` 目录下创建 `账号密码.xlsx`：

| A列（邮箱） | B列（密码） |
|-------------|------------|
| user1@gmail.com | password1 |
| user2@gmail.com | password2 |
| ... | ... |

#### 修改配置

编辑 `signup.mjs` 中的 `CONFIG`：
```js
firstName: 'YourFirstName',   // ← 改成你的名字
lastName: 'YourLastName',     // ← 改成你的姓氏
```

编辑 `trial.mjs` 中的 `CONFIG`：
```js
payName: 'YourName',          // ← 改成你的姓名
payCountry: 'MO',             // ← 国家/地区代码
payAddress: 'YourAddress',    // ← 改成你的地址
```

如果 Chrome 不在默认路径，设置环境变量：
```bash
set CHROME_PATH="D:\path\to\chrome.exe"
```

#### 第一步：批量注册

```bash
# 注册所有账号
node signup.mjs

# 只注册第 1~10 个
node signup.mjs --start 1 --end 10

# 自定义姓名
node signup.mjs --first Tom --last Wang

# 自定义 Excel 文件
node signup.mjs --xlsx myaccounts.xlsx
```

首次运行需要在弹出的浏览器中**手动登录 Gmail**（之后会自动保持登录）。

#### 第二步：批量开通试用 + 取消订阅

```bash
# 处理所有已注册但未绑定的账号
node trial.mjs

# 只处理第 1~5 个
node trial.mjs --start 1 --end 5

# 跳过前 10 个
node trial.mjs --skip 10
```

**运行前请关闭 Excel 文件和所有 Chrome 窗口。**

---

## 运行流程

### signup.mjs 流程

| 步骤 | 自动/手动 | 说明 |
|------|----------|------|
| 打开注册页面 | ✅ 自动 | 自动清除上次登录状态 |
| 填写姓名/邮箱 | ✅ 自动 | |
| 勾选服务条款 | ✅ 自动 | |
| 人机验证 | ❗ **手动** | 需要在浏览器中点击验证 |
| 填写密码 | ✅ 自动 | |
| 获取验证码 | ✅ 自动 | 自动从 Gmail 获取 |
| 填入验证码 | ✅ 自动 | |
| 注册成功标记 | ✅ 自动 | C列标记 ✅ |

### trial.mjs 流程

| 步骤 | 自动/手动 | 说明 |
|------|----------|------|
| 登录 | ✅ 自动 | |
| 点击试用 | ✅ 自动 | |
| 人机验证 | ⚠️ 可能需手动 | 通常自动通过 |
| 填写支付信息 | ✅ 自动 | |
| **扫码支付** | ❗ **手动** | 需要用支付宝扫码 |
| 取消订阅 | ✅ 自动 | |

---

## Excel 表格列说明

| 列 | 内容 | 标记含义 |
|----|------|---------|
| A | 邮箱 | - |
| B | 密码 | - |
| C | 注册状态 | ✅ = 注册成功 |
| D | 绑定支付 | ✅ = 试用已开通 |
| E | 取消订阅 | ✅ = 已取消 |

---

## 常见问题

**Q: Gmail 验证码获取失败？**
A: 确认 Gmail 已登录，且邮件在 1 小时内。脚本最多等待 2 分钟，超时后可手动输入。

**Q: 注册页面打不开？**
A: 检查网络连接，可能需要代理。

**Q: 重新运行会重复注册吗？**
A: 不会。脚本会自动跳过 C 列已有 ✅ 的账号。

**Q: 人机验证过不去？**
A: `trial.mjs` 使用真实 Chrome 浏览器，一般能通过 Cloudflare 验证。`signup.mjs` 使用 Playwright Chromium，可能偶尔需要手动操作。

**Q: Excel 写入报错？**
A: 请确保运行前关闭了 Excel 文件。脚本内置了失败重试机制。

---

## 依赖

- **[Playwright](https://playwright.dev/)** — 浏览器自动化框架
- **[xlsx](https://www.npmjs.com/package/xlsx)** — Excel 文件读写
- **[Tampermonkey](https://www.tampermonkey.net/)** — 浏览器用户脚本管理器（油猴脚本方式需要）

## License

MIT
