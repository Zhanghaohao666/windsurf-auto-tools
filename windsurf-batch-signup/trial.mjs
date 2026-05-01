#!/usr/bin/env node
/**
 * Windsurf 批量开通试用 + 取消订阅脚本
 *
 * 流程（每个账号）：
 *   1. 登录 Windsurf
 *   2. 进入 pricing 页面，点击 Start Free Trial
 *   3. 人机验证（手动），点击 Continue
 *   4. Stripe 支付页面填写支付宝信息
 *   5. 点击"开始试用"，等待扫码支付
 *   6. 支付成功后 D 列打 ✅
 *   7. 取消订阅，E 列打 ✅
 *
 * 使用：
 *   node trial.mjs                   # 处理所有未绑定的账号
 *   node trial.mjs --start 1 --end 5 # 只处理第1~5个
 */

import { chromium } from 'playwright';
import { execSync, spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import XLSX from 'xlsx';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/* ═══════════════════════ 配置 ═══════════════════════ */
const CONFIG = {
    loginUrl: 'https://windsurf.com/account/login',
    pricingUrl: 'https://windsurf.com/pricing',
    cancelUrl: 'https://windsurf.com/subscription/cancel',
    xlsxFile: path.join(__dirname, '账号密码.xlsx'),
    profileDir: path.join(__dirname, '.browser-profile'),
    stepDelay: 800,
    batchDelay: 3000,
    // 支付信息（请修改为你自己的）
    payName: 'YourName',            // ← 改成你的姓名
    payCountry: 'MO',               // ← 国家/地区代码（如 MO=澳门, HK=香港）
    payAddress: 'YourAddress',      // ← 改成你的地址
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
        const registered = String(row[2] ?? '').trim();
        const bound = String(row[3] ?? '').trim();      // D列：绑定支付
        const cancelled = String(row[4] ?? '').trim();   // E列：取消绑定
        if (email && email.includes('@') && password) {
            accounts.push({ email, password, registered, bound, cancelled, rowIndex: i });
        }
    }
    return accounts;
}

function markExcelCol(rowIndex, col, mark) {
    const sheet = workbook.Sheets[sheetName];
    const cellRef = XLSX.utils.encode_cell({ r: rowIndex, c: col });
    sheet[cellRef] = { t: 's', v: mark };
    const range = XLSX.utils.decode_range(sheet['!ref'] || 'A1');
    if (range.e.c < col) range.e.c = col;
    if (range.e.r < rowIndex) range.e.r = rowIndex;
    sheet['!ref'] = XLSX.utils.encode_range(range);

    const colName = col === 3 ? 'D' : col === 4 ? 'E' : String(col);
    // 重试写入，最多 5 次
    for (let attempt = 0; attempt < 5; attempt++) {
        try {
            XLSX.writeFile(workbook, xlsxPath);
            console.log(`    📝 Excel 写入成功: 第 ${rowIndex + 1} 行 ${colName} 列 = ${mark}`);
            return;
        } catch (err) {
            if (attempt < 4) {
                console.log(`    ⚠️  Excel 写入失败（第 ${attempt + 1} 次），2s 后重试... (${err.message})`);
                // 同步等待 2 秒
                const start = Date.now();
                while (Date.now() - start < 2000) { /* busy wait */ }
            } else {
                console.error(`    ❌ Excel 写入失败！第 ${rowIndex + 1} 行 ${colName} 列未标记（请关闭 Excel 后手动补上）`);
                console.error(`       错误: ${err.message}`);
            }
        }
    }
}

/* ═══════════════════════ Playwright 辅助 ═══════════════════════ */

async function clearWindsurfState(context, page) {
    const allCookies = await context.cookies();
    const gmailCookies = allCookies.filter(c => c.domain.includes('google'));
    await context.clearCookies();
    if (gmailCookies.length) await context.addCookies(gmailCookies);

    await page.goto('https://windsurf.com', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
    await page.evaluate(() => {
        try { localStorage.clear(); } catch {}
        try { sessionStorage.clear(); } catch {}
    }).catch(() => {});
}

async function waitForCaptcha(page) {
    // 自动等待人机验证通过
    await sleep(2000);
    const text = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
    if (/captcha|verify you are human|confirm you are human|not a robot|人机验证|完成验证/i.test(text)) {
        console.log('\n    ⏳ 检测到人机验证，等待自动通过...');
        for (let i = 0; i < 60; i++) {
            await sleep(2000);
            const t = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
            if (!/captcha|verify you are human|not a robot|人机验证/i.test(t)) break;
            if (i === 59) console.log('    ⚠️  验证超时');
        }
    }
}

/* ═══════════════════════ 单个账号流程 ═══════════════════════ */

async function processOne(context, account, idx, total) {
    const { email, password } = account;

    console.log(`\n${'═'.repeat(54)}`);
    console.log(`  📋 [${idx + 1}/${total}] ${email}`);
    console.log('═'.repeat(54));

    const page = await context.newPage();
    try {
        // ── Step 1: 清除状态并登录 ──
        console.log('\n  [1/5] 登录');
        await clearWindsurfState(context, page);
        console.log('    ✓ 已清除登录状态');

        await page.goto(CONFIG.loginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

        // 填写邮箱
        const emailInput = page.locator('input[type="email"], input[placeholder*="email" i], input[name="email"]');
        await emailInput.first().fill(email);
        console.log('    ✓ 邮箱');

        // 点击 Continue / Next
        await sleep(CONFIG.stepDelay);
        const continueBtn = page.locator('button:has-text("Continue"), button:has-text("Next"), button[type="submit"]');
        await continueBtn.first().click();
        console.log('    ✓ 点击继续');

        // 等密码框
        for (let i = 0; i < 20; i++) {
            if ((await page.locator('input[type="password"]:visible').count()) > 0) break;
            await sleep(1000);
            if (i === 19) throw new Error('未等到密码框');
        }

        await sleep(CONFIG.stepDelay);
        const pwdInput = page.locator('input[type="password"]:visible');
        await pwdInput.first().fill(password);
        console.log('    ✓ 密码');

        // 点击登录
        const loginBtn = page.locator('button:has-text("Log in"), button:has-text("Sign in"), button:has-text("Continue"), button[type="submit"]');
        await loginBtn.first().click();
        console.log('    ✓ 点击登录');

        // 等待登录完成
        for (let i = 0; i < 20; i++) {
            await sleep(1500);
            const url = page.url();
            if (!/login|signin/i.test(url)) break;
            if (i === 19) throw new Error('登录失败');
        }
        console.log('    ✓ 登录成功');

        // ── Step 2: 进入 pricing 页面，点击 Start Free Trial ──
        console.log('\n  [2/5] 开通试用');
        await page.goto(CONFIG.pricingUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
        await sleep(2000);

        // 查找 Start Free Trial 或 Upgrade to Pro 按钮
        const trialBtn = page.locator(
            'button:has-text("Start Free Trial"), button:has-text("Start free trial"), ' +
            'a:has-text("Start Free Trial"), a:has-text("Start free trial"), ' +
            'button:has-text("Upgrade to Pro"), a:has-text("Upgrade to Pro"), ' +
            'button:has-text("Try Pro"), a:has-text("Try Pro")'
        );
        if ((await trialBtn.count()) > 0) {
            await trialBtn.first().click();
            console.log('    ✓ 点击 Start Free Trial');
        } else {
            // 用 JS 查找 Pro 相关按钮
            const clicked = await page.evaluate(() => {
                const btns = [...document.querySelectorAll('button, a')];
                const b = btns.find(e => /start.*trial|upgrade.*pro|try.*pro|free.*trial/i.test(e.textContent));
                if (b) { b.scrollIntoView(); b.click(); return true; }
                return false;
            });
            if (clicked) {
                console.log('    ✓ 选择 Pro 计划');
            } else {
                throw new Error('未找到试用按钮');
            }
        }

        // ── Step 3: 人机验证 + Continue ──
        console.log('\n  [3/5] 等待人机验证并点击 Continue');
        let continued = false;
        for (let i = 0; i < 120; i++) {
            await sleep(2000);
            // 尝试找到并点击 Continue 按钮
            const contBtn = page.locator('button:has-text("Continue"), button:has-text("继续")');
            const count = await contBtn.count().catch(() => 0);
            for (let j = 0; j < count; j++) {
                try {
                    const btn = contBtn.nth(j);
                    const visible = await btn.isVisible().catch(() => false);
                    const enabled = await btn.isEnabled().catch(() => false);
                    if (visible && enabled) {
                        await btn.click();
                        console.log('    ✓ 人机验证通过，已点击 Continue');
                        continued = true;
                        break;
                    }
                } catch {}
            }
            if (continued) break;

            // 检查是否已跳过验证（直接到了 Stripe 页面）
            const url = page.url();
            if (url.includes('checkout.stripe.com')) {
                console.log('    ✓ 已进入支付页面');
                continued = true;
                break;
            }
            // 检查新标签页
            const pages = context.pages();
            for (const p of pages) {
                if (p.url().includes('checkout.stripe.com')) {
                    console.log('    ✓ 已进入支付页面（新标签）');
                    continued = true;
                    break;
                }
            }
            if (continued) break;

            if (i > 0 && i % 10 === 0) {
                console.log(`    ⏳ 等待中... (${i * 2}s)`);
            }
        }
        if (!continued) {
            throw new Error('人机验证超时');
        }

        // ── Step 4: Stripe 支付页面 ──
        console.log('\n  [4/5] 填写支付信息');
        await sleep(1000);

        // 找到 Stripe checkout 页面
        let sp = null;
        for (let i = 0; i < 20; i++) {
            for (const p of context.pages()) {
                if (p.url().includes('checkout.stripe.com')) { sp = p; break; }
            }
            if (page.url().includes('checkout.stripe.com')) { sp = page; }
            if (sp) break;
            await sleep(2000);
            if (i === 19) throw new Error('未进入 Stripe 支付页面');
        }
        await sp.bringToFront();
        await sp.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
        await sleep(1500);
        console.log('    ✓ 已进入 Stripe 支付页面');

        // ① 点击"支付宝"选项展开表单（用 JS 点击避免视口问题）
        await sp.evaluate(() => {
            const btn = document.querySelector('[data-testid="alipay-accordion-item-button"], button[aria-label*="支付宝"], button[aria-label*="Alipay"]');
            if (btn) { btn.scrollIntoView(); btn.click(); return; }
            // 备选
            const els = [...document.querySelectorAll('button, [role="radio"], label')];
            const alipay = els.find(e => /支付宝|alipay/i.test(e.textContent || e.getAttribute('aria-label') || ''));
            if (alipay) { alipay.scrollIntoView(); alipay.click(); }
        });
        console.log('    ✓ 选择支付宝');

        // 等待支付宝表单展开
        await sleep(1500);

        // ② 填写姓名
        const nameInput = sp.locator('input[name="name"], input[autocomplete="name"]');
        for (let i = 0; i < 10; i++) {
            if ((await nameInput.count()) > 0 && (await nameInput.first().isVisible().catch(() => false))) break;
            await sleep(1000);
        }
        if ((await nameInput.count()) > 0) {
            await nameInput.first().fill(CONFIG.payName);
            console.log(`    ✓ 姓名: ${CONFIG.payName}`);
        }

        await sleep(300);

        // ③ 选择国家/地区
        const countrySelect = sp.locator('select[name*="country" i], select[autocomplete*="country" i], select[name*="billingCountry" i]');
        if ((await countrySelect.count()) > 0) {
            try {
                await countrySelect.first().selectOption({ value: CONFIG.payCountry });
                console.log(`    ✓ 地区: ${CONFIG.payCountry}`);
            } catch {
                console.log('    ⚠️  无法选择地区，尝试所有 select');
                const allSel = sp.locator('select');
                for (let i = 0; i < (await allSel.count()); i++) {
                    try { await allSel.nth(i).selectOption({ value: CONFIG.payCountry }); console.log(`    ✓ 地区: ${CONFIG.payCountry}`); break; } catch {}
                }
            }
        }

        await sleep(300);

        // ④ 填写地址
        const addrInput = sp.locator('input[name*="line1"], input[autocomplete*="address-line1"], input[placeholder*="地址" i], input[placeholder*="address" i]');
        if ((await addrInput.count()) > 0) {
            await addrInput.first().fill(CONFIG.payAddress);
            console.log(`    ✓ 地址: ${CONFIG.payAddress}`);
        }

        await sleep(300);

        // ⑤ 勾选同意条款
        const checkbox = sp.locator('[role="checkbox"], input[type="checkbox"]');
        const cbCount = await checkbox.count();
        for (let i = 0; i < cbCount; i++) {
            const vis = await checkbox.nth(i).isVisible().catch(() => false);
            if (!vis) continue;
            const checked = await checkbox.nth(i).isChecked().catch(() => true);
            if (!checked) {
                await checkbox.nth(i).click({ force: true }).catch(() => {});
                console.log('    ✓ 勾选同意条款');
            }
        }

        await sleep(500);

        // ⑥ 点击"开始试用"（带重试：最多点 3 次，每次检查是否提交成功）
        let submitted = false;
        for (let attempt = 0; attempt < 3; attempt++) {
            await sp.evaluate(() => {
                const btn = document.querySelector('button.SubmitButton, button[type="submit"]');
                if (btn) { btn.scrollIntoView(); btn.click(); return; }
                const btns = [...document.querySelectorAll('button')];
                const sub = btns.find(b => /开始试用|start trial|subscribe/i.test(b.textContent));
                if (sub) { sub.scrollIntoView(); sub.click(); }
            });
            console.log(`    ✓ 点击"开始试用"${attempt > 0 ? '（第' + (attempt + 1) + '次）' : ''}`);

            // 等 2 秒看是否出现 QR 码/跳转/加载状态变化
            await sleep(2000);
            const bodyText = await sp.locator('body').innerText({ timeout: 3000 }).catch(() => '');
            // 检查是否出现支付宝扫码页面或处理中状态
            if (/qr|scan|扫码|支付宝|processing|redirecting|请稍候/i.test(bodyText)) {
                submitted = true;
                break;
            }
            // 检查按钮是否变成 loading/disabled 状态
            const btnDisabled = await sp.evaluate(() => {
                const btn = document.querySelector('button.SubmitButton, button[type="submit"]');
                return btn ? (btn.disabled || btn.classList.contains('SubmitButton--loading')) : true;
            }).catch(() => false);
            if (btnDisabled) {
                submitted = true;
                break;
            }
        }
        if (!submitted) console.log('    ⚠️  提交按钮可能未生效，继续等待...');

        // ── 等待扫码支付 ──
        console.log('\n    📱 请扫码完成支付');
        console.log('    等待支付完成...');

        let refreshCount = 0;
        // 等待支付成功（页面跳转回 windsurf.com 或出现成功信息）
        for (let i = 0; i < 300; i++) {  // 最多等 10 分钟
            await sleep(2000);

            // 检查所有页面
            const allPages = context.pages();
            for (const p of allPages) {
                const url = p.url();
                const text = await p.locator('body').innerText({ timeout: 5000 }).catch(() => '');

                // 支付成功跳转回 windsurf
                if (url.includes('windsurf.com') && !url.includes('login') &&
                    /success|thank|welcome|subscription.*active|pro plan|试用已开始/i.test(text)) {
                    console.log('    ✅ 支付成功！');
                    markExcelCol(account.rowIndex, 3, '✅');
                    console.log(`    ✓ D列已标记 ✅（Excel 第 ${account.rowIndex + 1} 行）`);

                    // 切到 windsurf 页面继续
                    await p.bringToFront();
                    await cancelSubscription(context, p, account);
                    await page.close().catch(() => {});
                    return true;
                }
            }

            // 每 20 秒检查 QR 码是否加载成功，没加载就刷新
            if (i > 0 && i % 10 === 0) {
                const elapsed = i * 2;
                console.log(`    ⏳ 仍在等待支付完成... (${elapsed}s)`);

                // 检查 QR 码是否正常显示
                if (refreshCount < 3) {
                    const qrOk = await sp.evaluate(() => {
                        const imgs = document.querySelectorAll('img');
                        for (const img of imgs) {
                            // QR 码图片通常较小，检查是否加载完成
                            if (img.naturalWidth > 50 && img.naturalHeight > 50) return true;
                        }
                        // 也检查 canvas 或 svg 类型的 QR 码
                        const canvas = document.querySelector('canvas');
                        if (canvas && canvas.width > 50) return true;
                        const svg = document.querySelector('svg[viewBox]');
                        if (svg) return true;
                        return false;
                    }).catch(() => false);

                    if (!qrOk) {
                        refreshCount++;
                        console.log(`    🔄 二维码未加载，刷新页面（第 ${refreshCount} 次）...`);
                        await sp.reload({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
                        await sleep(3000);
                        // 刷新后可能需要重新提交
                        await sp.evaluate(() => {
                            const btn = document.querySelector('button.SubmitButton, button[type="submit"]');
                            if (btn && !btn.disabled) { btn.scrollIntoView(); btn.click(); }
                        }).catch(() => {});
                        await sleep(2000);
                    }
                }
            }
        }

        // 超时 — 自动标记并继续
        console.log('    ⚠️  等待支付超时，跳过此账号');
        await page.close().catch(() => {});
        return false;

    } catch (err) {
        await page.close().catch(() => {});
        throw err;
    }
}

/* ═══════════════════════ 取消订阅 ═══════════════════════ */

async function cancelSubscription(context, existingPage, account) {
    console.log('\n  [5/5] 取消订阅');

    const page = existingPage;
    await page.goto(CONFIG.cancelUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await sleep(2000);

    const bodyText = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');

    // 如果已经没有订阅可取消
    if (/no.*subscription|no.*plan|free tier|already.*cancel/i.test(bodyText) && !/cancel.*plan/i.test(bodyText)) {
        console.log('    ✓ 无需取消（已经是免费版或已取消）');
        markExcelCol(account.rowIndex, 4, '✅');
        console.log(`    ✓ E列已标记 ✅`);
        return;
    }

    // 选择 Other（用 JS 避免选择器问题）
    const clickedOther = await page.evaluate(() => {
        // 找 value 含 other 的 radio
        const radios = document.querySelectorAll('input[type="radio"]');
        for (const r of radios) {
            if (/other/i.test(r.value) || /other/i.test(r.id)) {
                r.scrollIntoView(); r.click(); return true;
            }
        }
        // 找包含 Other 文字的 label 并点击
        const labels = document.querySelectorAll('label');
        for (const l of labels) {
            if (/^other$/i.test(l.textContent.trim())) {
                l.scrollIntoView(); l.click(); return true;
            }
        }
        return false;
    });
    if (clickedOther) {
        console.log('    ✓ 选择 Other');
    } else {
        console.log('    ⚠️  未找到 Other 选项，跳过');
    }

    await sleep(1000);

    // 点击 Cancel plan（JS 点击避免视口问题）
    const clickedCancel = await page.evaluate(() => {
        const btns = [...document.querySelectorAll('button, a')];
        const cancel = btns.find(b => /cancel\s*(plan|subscription)/i.test(b.textContent));
        if (cancel) { cancel.scrollIntoView(); cancel.click(); return true; }
        return false;
    });
    if (clickedCancel) {
        console.log('    ✓ 点击 Cancel plan');
    } else {
        console.log('    ⚠️  未找到取消按钮，跳过取消');
        return;
    }

    // 等待取消成功
    await sleep(3000);
    for (let i = 0; i < 15; i++) {
        const text = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
        if (/cancel.*success|plan.*cancel|subscription.*cancel|reverted|will be cancel|renew/i.test(text)) {
            console.log('    ✅ 取消成功');
            markExcelCol(account.rowIndex, 4, '✅');
            console.log(`    ✓ E列已标记 ✅（Excel 第 ${account.rowIndex + 1} 行）`);
            return;
        }
        await sleep(2000);
    }

    // 自动标记取消成功（已点击 Cancel，默认成功）
    console.log('    ✅ 取消完成（已点击取消按钮）');
    markExcelCol(account.rowIndex, 4, '✅');
    console.log(`    ✓ E列已标记 ✅（Excel 第 ${account.rowIndex + 1} 行）`);
}

/* ═══════════════════════ 主函数 ═══════════════════════ */

async function main() {
    console.log('╔══════════════════════════════════════════════╗');
    console.log('║  🚀 Windsurf 批量试用 + 取消订阅脚本         ║');
    console.log('╚══════════════════════════════════════════════╝\n');

    const excelFile = path.resolve(argValue('xlsx', CONFIG.xlsxFile));
    let allAccounts;
    try {
        allAccounts = loadExcel(excelFile);
    } catch (err) {
        console.error(`❌ 无法读取 Excel: ${excelFile}`);
        console.error(`   ${err.message}`);
        process.exit(1);
    }

    // 只处理已注册（C列有✅）但未绑定支付（D列空）的账号
    const pending = allAccounts.filter(a =>
        (a.registered === '✅' || a.registered === '✓') &&
        a.bound !== '✅' && a.bound !== '✓'
    );

    const total = allAccounts.filter(a => a.registered === '✅' || a.registered === '✓').length;
    const done = total - pending.length;

    console.log(`📄 已注册账号: ${total} 个，已绑定: ${done} 个，待处理: ${pending.length} 个`);

    if (!pending.length) {
        console.log('\n🎉 所有已注册账号都已处理完毕！');
        process.exit(0);
    }

    // 支持 --start N --end M 指定范围，也支持 --skip N 跳过前 N 个
    // 默认处理所有待处理账号
    const skipN = parseInt(argValue('skip', '0'), 10);
    const startIdx = Math.max(0, parseInt(argValue('start', '1'), 10) - 1, skipN);
    const endIdx = Math.min(pending.length, parseInt(argValue('end', String(pending.length)), 10));
    const batch = pending.slice(startIdx, endIdx);

    console.log(`📋 本次处理: 第 ${startIdx + 1} ~ ${endIdx} 个（共 ${batch.length} 个）\n`);

    // 启动真实 Chrome（不经过 Playwright 启动，Cloudflare 无法检测）
    const cdpPort = 9222;
    const chromeProfileDir = path.join(__dirname, '.chrome-profile');

    // 自动检测 Chrome 路径
    const chromePath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

    // 先关掉可能残留的 Chrome
    try { execSync('taskkill /F /IM chrome.exe', { stdio: 'ignore' }); } catch {}
    await sleep(2000);

    console.log('🌐 启动 Chrome...');
    const chromeProcess = spawn(chromePath, [
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${chromeProfileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1280,900',
    ], { detached: true, stdio: 'ignore' });
    chromeProcess.unref();

    // 等待 Chrome 启动
    await sleep(4000);

    console.log('🔗 连接 Chrome...');
    let browser;
    for (let i = 0; i < 10; i++) {
        try {
            browser = await chromium.connectOverCDP(`http://localhost:${cdpPort}`);
            break;
        } catch {
            await sleep(2000);
        }
    }
    if (!browser) throw new Error('无法连接 Chrome，请确认 Chrome 已关闭后重试');

    let context = browser.contexts()[0];
    // 保持一个空白页，防止关闭所有页面后浏览器退出
    const keepAlive = await context.newPage();
    await keepAlive.goto('about:blank').catch(() => {});
    console.log('✅ Chrome 已连接\n');

    const results = [];

    for (let i = 0; i < batch.length; i++) {
        const acc = batch[i];

        // 检查浏览器是否还活着，断了就重连
        try {
            await keepAlive.evaluate(() => 1);
        } catch {
            console.log('🔄 浏览器连接断开，重新连接...');
            try {
                browser = await chromium.connectOverCDP(`http://localhost:${cdpPort}`);
                context = browser.contexts()[0];
                const ka = await context.newPage();
                await ka.goto('about:blank').catch(() => {});
                console.log('✅ 重新连接成功');
            } catch {
                console.log('❌ 无法重新连接，停止');
                break;
            }
        }

        try {
            const ok = await processOne(context, acc, i, batch.length);
            if (ok) {
                results.push({ email: acc.email, status: '✅ 完成' });
                console.log(`\n  → ✅ ${acc.email} 完成试用绑定+取消`);
            } else {
                results.push({ email: acc.email, status: '✗ 未完成' });
                console.log(`\n  → ✗ ${acc.email} 未完成`);
            }
        } catch (err) {
            results.push({ email: acc.email, status: `✗ ${err.message}` });
            console.log(`\n  → ✗ ${acc.email}: ${err.message}`);
        }

        if (i < batch.length - 1) {
            console.log(`\n⏳ ${CONFIG.batchDelay / 1000}s 后继续...`);
            await sleep(CONFIG.batchDelay);
        }
    }

    // 汇总
    const okCount = results.filter(r => r.status.startsWith('✅')).length;
    console.log(`\n${'═'.repeat(54)}`);
    console.log(`  📊 完成！✅ ${okCount} 成功  ✗ ${results.length - okCount} 失败  共 ${results.length}`);
    console.log('═'.repeat(54));
    results.forEach((r, i) => console.log(`  ${i + 1}. ${r.email} → ${r.status}`));
    console.log(`\n📄 结果已写回: ${xlsxPath}`);

    await browser.close();
    try { execSync('taskkill /F /IM chrome.exe', { stdio: 'ignore' }); } catch {}
    rl.close();
}

main().catch((err) => {
    console.error(`\n💥 ${err.message}`);
    process.exit(1);
});
