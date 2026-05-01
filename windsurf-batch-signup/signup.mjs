#!/usr/bin/env node
/**
 * Windsurf 批量自动注册脚本 — Playwright 版
 *
 * 功能：
 *   - 从 账号密码.xlsx 读取账号密码（A列邮箱，B列密码）
 *   - 自动填写注册表单（姓名、邮箱、密码）
 *   - 自动从 Gmail 获取验证码并填入
 *   - 注册成功后在 Excel 第三列（C列）打 ✅
 *
 * 使用：
 *   npm install
 *   npx playwright install chromium
 *   把账号密码.xlsx 放到脚本同目录
 *   node signup.mjs
 *
 * 参数：
 *   --start N      从第 N 个账号开始（默认 1）
 *   --end N        到第 N 个账号结束（默认全部）
 *   --first NAME   注册用的名（默认 YourFirstName）
 *   --last NAME    注册用的姓（默认 YourLastName）
 *   --xlsx FILE    Excel 文件路径（默认 账号密码.xlsx）
 */

import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import XLSX from 'xlsx';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/* ═══════════════════════ 配置 ═══════════════════════ */
const CONFIG = {
    signupUrl: 'https://windsurf.com/account/register',
    gmailSearchUrl:
        'https://mail.google.com/mail/u/0/#search/from%3Awindsurf+newer_than%3A1h+is%3Aunread',
    firstName: 'YourFirstName',     // ← 改成你的名字
    lastName: 'YourLastName',       // ← 改成你的姓氏
    xlsxFile: path.join(__dirname, '账号密码.xlsx'),
    profileDir: path.join(__dirname, '.browser-profile'),
    stepDelay: 800,
    batchDelay: 5000,
    codeTimeout: 120_000,
};

/* ═══════════════════════ 工具 ═══════════════════════ */
const rl = readline.createInterface({ input, output });
const ask = async (msg) => (await rl.question(msg)).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function argValue(name, fallback) {
    const idx = process.argv.indexOf(`--${name}`);
    if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
    const inline = process.argv.find((a) => a.startsWith(`--${name}=`));
    if (inline) return inline.split('=')[1];
    return fallback;
}

/* ═══════════════════════ Excel 读写 ═══════════════════════ */
let workbook, sheetName, xlsxPath;

function loadExcel(filePath) {
    xlsxPath = filePath;
    workbook = XLSX.readFile(filePath);
    sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1 });
    const accounts = [];
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const email = String(row[0] ?? '').trim();
        const password = String(row[1] ?? '').trim();
        const status = String(row[2] ?? '').trim();
        if (email && password && email.includes('@') && !email.startsWith('#')) {
            accounts.push({ email, password, status, rowIndex: i });
        }
    }
    return accounts;
}

function markExcelRow(rowIndex, mark) {
    const sheet = workbook.Sheets[sheetName];
    const cellRef = XLSX.utils.encode_cell({ r: rowIndex, c: 2 });
    sheet[cellRef] = { t: 's', v: mark };
    const range = XLSX.utils.decode_range(sheet['!ref'] || 'A1');
    if (range.e.c < 2) range.e.c = 2;
    if (range.e.r < rowIndex) range.e.r = rowIndex;
    sheet['!ref'] = XLSX.utils.encode_range(range);
    XLSX.writeFile(workbook, xlsxPath);
}

/* ═══════════════════════ 验证码提取 ═══════════════════════ */

function extractCode(text) {
    if (!text) return null;
    const patterns = [
        /(?:verification|verify|confirmation|security|one[- ]?time)\s*(?:code|pin|otp)[:\s]+(\d{6})/i,
        /(?:code|pin|otp)\s*(?:is|:)\s*(\d{6})/i,
        /your\s+(?:\w+\s+)?code\s+is[:\s]*(\d{6})/i,
        /(\d{6})\s+is\s+your\s+(?:\w+\s+)?code/i,
        /(?:验证码|校验码)[：:\s]*(\d{6})/i,
        /(?:use|enter)[:\s]+(\d{6})/i,
    ];
    for (const p of patterns) {
        const m = text.match(p);
        if (m?.[1]) return m[1];
    }
    const loose = text.match(/\b(\d{6})\b/);
    return loose?.[1] ?? null;
}

/* ═══════════════════════ Playwright 辅助 ═══════════════════════ */

async function safeVisible(locator) {
    try { return await locator.isVisible(); } catch { return false; }
}

async function fillFirstVisible(page, selector, value, label) {
    const els = page.locator(selector);
    const count = await els.count();
    for (let i = 0; i < count; i++) {
        if (await safeVisible(els.nth(i))) {
            await els.nth(i).fill(value);
            console.log(`    ✓ ${label}`);
            return;
        }
    }
    throw new Error(`未找到 ${label} 输入框`);
}

async function clickButton(page, texts, label) {
    for (const text of texts) {
        const btns = page.locator(
            `button:has-text("${text}"), [role="button"]:has-text("${text}")`
        );
        const count = await btns.count();
        for (let i = 0; i < count; i++) {
            const btn = btns.nth(i);
            if ((await safeVisible(btn)) && (await btn.isEnabled().catch(() => false))) {
                await btn.click();
                console.log(`    ✓ 点击 [${text}]`);
                return;
            }
        }
    }
    const submit = page.locator('button[type="submit"]:visible');
    if ((await submit.count()) > 0) {
        await submit.first().click();
        console.log(`    ✓ 点击提交`);
        return;
    }
    throw new Error(`未找到 ${label}`);
}

async function checkCaptcha(page) {
    await sleep(1500);
    const text = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
    const frames = await page
        .locator('iframe[src*="captcha"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"]')
        .evaluateAll((els) =>
            els.filter((f) => {
                const r = f.getBoundingClientRect();
                const s = window.getComputedStyle(f);
                return s.display !== 'none' && r.width >= 80 && r.height >= 40;
            }).length
        )
        .catch(() => 0);

    if (
        /verify you are human|confirm you are human|not a robot|人机验证/i.test(text) ||
        frames > 0
    ) {
        console.log('\n    ⚠️  人机验证！请在浏览器中手动完成');
        await ask('    完成后按回车继续: ');
    }
}

/* ═══════════════════════ Gmail 验证码获取 ═══════════════════════ */

async function getCodeFromGmail(context, email) {
    console.log('    📧 打开 Gmail 获取验证码...');
    const gp = await context.newPage();

    try {
        await gp.goto(CONFIG.gmailSearchUrl, {
            waitUntil: 'domcontentloaded',
            timeout: 30000,
        });
        await gp.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

        // 如果未登录，等用户手动登录
        if (/accounts\.google\.com/.test(gp.url())) {
            console.log('\n    ⚠️  Gmail 未登录，请在浏览器中登录');
            await ask('    登录完成后按回车: ');
            await gp.goto(CONFIG.gmailSearchUrl, {
                waitUntil: 'domcontentloaded',
                timeout: 30000,
            });
            await gp.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
        }

        const deadline = Date.now() + CONFIG.codeTimeout;
        let attempt = 0;

        while (Date.now() < deadline) {
            attempt++;
            await sleep(2000);

            // 扫描整个页面
            const pageText = await gp.locator('body').innerText({ timeout: 10000 }).catch(() => '');
            let code = extractCode(pageText);
            if (code) {
                console.log(`    ✓ 验证码: ${code}`);
                await gp.close();
                return code;
            }

            // 尝试点开第一封邮件
            if (attempt === 2 || attempt % 5 === 0) {
                const rows = gp.locator('tr.zA, div[role="main"] tr');
                if ((await rows.count()) > 0) {
                    await rows.first().click().catch(() => {});
                    await sleep(3000);

                    // 扫描邮件正文
                    for (const sel of ['div.a3s.aiL', 'div.a3s', '.ii.gt']) {
                        const bodies = gp.locator(sel);
                        const cnt = await bodies.count();
                        for (let i = 0; i < cnt; i++) {
                            const bt = await bodies.nth(i).innerText({ timeout: 5000 }).catch(() => '');
                            code = extractCode(bt);
                            if (code) {
                                console.log(`    ✓ 验证码: ${code}（邮件正文）`);
                                await gp.close();
                                return code;
                            }
                        }
                    }

                    // 返回搜索列表
                    await gp.goto(CONFIG.gmailSearchUrl, {
                        waitUntil: 'domcontentloaded',
                        timeout: 15000,
                    }).catch(() => {});
                    await gp.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
                }
            }

            // 定时刷新搜索
            if (attempt % 4 === 0) {
                console.log('    ⏳ 等待验证码邮件...');
                await gp.reload({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
                await gp.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
            }
        }

        // 超时 → 手动输入
        console.log('\n    ⚠️  自动获取超时');
        const manual = await ask('    请手动查看 Gmail 输入 6 位验证码: ');
        await gp.close();
        if (!/^\d{6}$/.test(manual)) throw new Error('验证码格式错误');
        return manual;
    } catch (err) {
        await gp.close().catch(() => {});
        throw err;
    }
}

/* ═══════════════════════ 填写验证码 ═══════════════════════ */

async function fillVerificationCode(page, code) {
    const inputs = page.locator('input:visible');
    const count = await inputs.count();
    const valid = [];

    for (let i = 0; i < count; i++) {
        const inp = inputs.nth(i);
        const type = ((await inp.getAttribute('type').catch(() => '')) ?? '').toLowerCase();
        const ac = ((await inp.getAttribute('autocomplete').catch(() => '')) ?? '').toLowerCase();
        if (!['hidden', 'checkbox', 'radio'].includes(type) && ac !== 'email') {
            valid.push(inp);
        }
    }

    if (valid.length >= code.length) {
        for (let i = 0; i < code.length; i++) await valid[i].fill(code[i]);
    } else if (valid.length > 0) {
        await valid[0].fill(code);
    } else {
        throw new Error('未找到验证码输入框');
    }
    console.log('    ✓ 验证码已填入');
}

/* ═══════════════════════ 检测注册结果 ═══════════════════════ */

async function detectSuccess(page) {
    for (let i = 0; i < 25; i++) {
        await sleep(1000);
        const url = page.url();
        const text = await page.locator('body').innerText({ timeout: 8000 }).catch(() => '');

        if (/invalid|incorrect|expired|try again|error|already.*registered|already.*exist/i.test(text))
            return false;
        if (!/signup|register/i.test(url) && /windsurf\.com/i.test(url)) return true;
        if (/welcome|success|download|dashboard|workspace|you're all set|verify.*complete/i.test(text))
            return true;
    }
    const ans = await ask('\n    无法自动判断。注册成功按回车，失败输入 n: ');
    return ans.toLowerCase() !== 'n';
}

/* ═══════════════════════ 单个注册流程 ═══════════════════════ */

async function signupOne(context, account, idx, total) {
    const { email, password } = account;
    const firstName = argValue('first', CONFIG.firstName);
    const lastName = argValue('last', CONFIG.lastName);

    console.log(`\n${'═'.repeat(54)}`);
    console.log(`  📋 [${idx + 1}/${total}] ${email}`);
    console.log('═'.repeat(54));

    const page = await context.newPage();
    try {
        // 只清除 Windsurf 的 cookies（保留 Gmail 登录）
        const allCookies = await context.cookies();
        const gmailCookies = allCookies.filter(c => c.domain.includes('google'));
        await context.clearCookies();
        if (gmailCookies.length) await context.addCookies(gmailCookies);

        // 清除 Windsurf 的 localStorage/sessionStorage
        await page.goto('https://windsurf.com', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
        await page.evaluate(() => {
            try { localStorage.clear(); } catch {}
            try { sessionStorage.clear(); } catch {}
        }).catch(() => {});
        console.log('    ✓ 已清除 Windsurf 登录状态');

        await page.goto(CONFIG.signupUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

        // 如果页面不是注册页（被重定向了），强制跳转
        if (!/register|signup/i.test(page.url())) {
            console.log('    ⟲ 重定向了，重试...');
            const ac = await context.cookies();
            const gc = ac.filter(c => c.domain.includes('google'));
            await context.clearCookies();
            if (gc.length) await context.addCookies(gc);
            await page.goto(CONFIG.signupUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
            await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
        }

        // ── Step 1: 基本信息 ──
        console.log('\n  [1/4] 填写基本信息');
        await sleep(CONFIG.stepDelay);
        await fillFirstVisible(page, 'input[placeholder*="first name" i]', firstName, '名字');
        await fillFirstVisible(page, 'input[placeholder*="last name" i]', lastName, '姓氏');
        await fillFirstVisible(page, 'input[placeholder*="example.com" i], input[type="email"]', email, '邮箱');

        const tos = page.locator(
            '#auth1-agree-tos, input[type="checkbox"][id*="tos" i], input[type="checkbox"][id*="agree" i]'
        );
        if ((await tos.count()) > 0 && !(await tos.first().isChecked().catch(() => false))) {
            await tos.first().check();
            console.log('    ✓ 勾选服务条款');
        }

        await sleep(CONFIG.stepDelay);
        await clickButton(page, ['Continue', 'Next', 'Sign up', '继续'], '继续按钮');
        await checkCaptcha(page);

        // ── Step 2: 密码 ──
        console.log('\n  [2/4] 等待密码页');
        for (let i = 0; i < 30; i++) {
            if ((await page.locator('input[type="password"]').count()) > 0) break;
            await checkCaptcha(page);
            await sleep(1000);
            if (i === 29) throw new Error('未等到密码页');
        }

        await sleep(CONFIG.stepDelay);
        const pwdEls = page.locator('input[type="password"]:visible');
        const pwdCnt = await pwdEls.count();
        for (let i = 0; i < pwdCnt; i++) await pwdEls.nth(i).fill(password);
        console.log(`    ✓ 填写 ${pwdCnt} 个密码框`);

        await clickButton(page, ['Continue', 'Next', 'Submit', 'Create', '继续', '注册'], '提交按钮');
        await checkCaptcha(page);

        // ── Step 3: 验证码 ──
        console.log('\n  [3/4] 等待验证码页');
        for (let i = 0; i < 45; i++) {
            const txt = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
            const vis = await page.locator('input:visible').count().catch(() => 0);
            if (/verif|code|验证/i.test(txt) && vis > 0) break;
            await checkCaptcha(page);
            await sleep(1000);
            if (i === 44) throw new Error('未等到验证码页');
        }

        const code = await getCodeFromGmail(context, email);
        await page.bringToFront();
        await fillVerificationCode(page, code);

        await sleep(1000);
        try {
            await clickButton(
                page,
                ['Verify', 'Submit', 'Continue', 'Confirm', '验证', '确认'],
                '验证按钮'
            );
        } catch {
            /* 可能自动提交 */
        }

        // ── Step 4: 结果 ──
        console.log('\n  [4/4] 检测结果');
        const ok = await detectSuccess(page);
        await page.close();
        return ok;
    } catch (err) {
        await page.close().catch(() => {});
        throw err;
    }
}

/* ═══════════════════════ 主函数 ═══════════════════════ */

async function main() {
    console.log('╔══════════════════════════════════════════════╗');
    console.log('║    🚀 Windsurf 批量注册 — Playwright 版      ║');
    console.log('╚══════════════════════════════════════════════╝\n');

    // 读取 Excel
    const excelFile = path.resolve(argValue('xlsx', CONFIG.xlsxFile));
    let allAccounts;
    try {
        allAccounts = loadExcel(excelFile);
    } catch (err) {
        console.error(`❌ 无法读取 Excel: ${excelFile}`);
        console.error(`   ${err.message}`);
        process.exit(1);
    }
    if (!allAccounts.length) {
        console.error('❌ Excel 中没有找到有效账号');
        process.exit(1);
    }

    // 跳过已完成的（C列有 ✅ 或 ✓ 的）
    const pending = allAccounts.filter(a => a.status !== '✓' && a.status !== '✅');
    console.log(`📄 Excel 共 ${allAccounts.length} 个账号，已完成 ${allAccounts.length - pending.length} 个，待注册 ${pending.length} 个`);

    if (!pending.length) {
        console.log('\n🎉 所有账号都已注册完成！');
        process.exit(0);
    }

    const startIdx = Math.max(0, parseInt(argValue('start', '1'), 10) - 1);
    const endIdx = Math.min(pending.length, parseInt(argValue('end', String(pending.length)), 10));
    const batch = pending.slice(startIdx, endIdx);

    console.log(`📋 本次处理: 第 ${startIdx + 1} ~ ${endIdx} 个待注册账号（共 ${batch.length} 个）`);
    console.log(`📁 浏览器数据: ${CONFIG.profileDir}\n`);

    // 启动浏览器（持久化配置，Gmail 只需登录一次）
    const context = await chromium.launchPersistentContext(CONFIG.profileDir, {
        headless: false,
        args: [
            '--disable-blink-features=AutomationControlled',
        ],
        ignoreDefaultArgs: ['--enable-automation'],
        viewport: { width: 1280, height: 900 },
        locale: 'en-US',
    });

    // 检查 Gmail 登录
    console.log('🔑 检查 Gmail 登录...');
    const gp = await context.newPage();
    await gp.goto('https://mail.google.com', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await gp.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

    if (/accounts\.google\.com/.test(gp.url())) {
        console.log('\n⚠️  Gmail 未登录！请在弹出的浏览器窗口中登录 Gmail。');
        console.log('   （登录收验证码的那个邮箱）\n');
        await ask('登录完成后按回车继续: ');
    } else {
        console.log('✅ Gmail 已登录\n');
    }
    await gp.close();

    // 批量注册
    const results = [];

    for (let i = 0; i < batch.length; i++) {
        const acc = batch[i];
        try {
            const ok = await signupOne(context, acc, i, batch.length);
            if (ok) {
                markExcelRow(acc.rowIndex, '✅');
                results.push({ email: acc.email, status: '✅ 成功' });
                console.log(`\n  → ✅ 成功（已写入 Excel 第 ${acc.rowIndex + 1} 行 C 列）`);
            } else {
                results.push({ email: acc.email, status: '✗ 失败' });
                console.log(`\n  → ✗ 失败`);
            }
        } catch (err) {
            results.push({ email: acc.email, status: `✗ ${err.message}` });
            console.log(`\n  → ✗ ${err.message}`);
        }

        if (i < batch.length - 1) {
            console.log(`\n⏳ ${CONFIG.batchDelay / 1000}s 后继续...`);
            await sleep(CONFIG.batchDelay);
        }
    }

    // 汇总
    const okCount = results.filter((r) => r.status.startsWith('✅')).length;
    console.log(`\n${'═'.repeat(54)}`);
    console.log(`  📊 完成！✅ ${okCount} 成功  ✗ ${results.length - okCount} 失败  共 ${results.length}`);
    console.log('═'.repeat(54));
    results.forEach((r, i) => console.log(`  ${i + 1}. ${r.email} → ${r.status}`));
    console.log(`\n📄 结果已写回: ${xlsxPath}`);

    await context.close();
    rl.close();
}

main().catch((err) => {
    console.error(`\n💥 ${err.message}`);
    process.exit(1);
});
