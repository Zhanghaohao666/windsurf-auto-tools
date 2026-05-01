// ==UserScript==
// @name         Windsurf 自动注册助手
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  自动完成 Windsurf 批量注册流程，集成 Gmail 验证码自动获取
// @author       Cascade
// @match        https://windsurf.com/*
// @match        https://mail.google.com/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @grant        GM_openInTab
// @grant        GM_setClipboard
// @grant        GM_notification
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    /* ═══════════════════════ 配置 ═══════════════════════ */
    const CFG = {
        firstName: 'YourFirstName',     // ← 改成你的名字
        lastName: 'YourLastName',       // ← 改成你的姓氏
        signupUrl: 'https://windsurf.com/account/register',
        gmailSearchUrl:
            'https://mail.google.com/mail/u/0/#search/from%3Awindsurf+newer_than%3A1d',
        codeTimeoutSec: 120,
        stepDelay: 800,
        batchDelaySec: 5,
        gmailScanInterval: 2000,
        gmailMaxAttempts: 30,
    };

    /* ═══════════════════════ 存储键 ═══════════════════════ */
    const K = {
        NEED_CODE:   'wsReg_needCode',
        FOUND_CODE:  'wsReg_foundCode',
        ACCOUNTS:    'wsReg_accounts',
        CURRENT_IDX: 'wsReg_currentIdx',
        AUTO_RUN:    'wsReg_autoRun',
        RESULTS:     'wsReg_results',
        FIRST_NAME:  'wsReg_firstName',
        LAST_NAME:   'wsReg_lastName',
    };

    /* ═══════════════════════ 工具函数 ═══════════════════════ */
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const $ = (sel, root = document) => root.querySelector(sel);
    const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

    function isVisible(el) {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return s.display !== 'none' && s.visibility !== 'hidden' &&
               s.opacity !== '0' && r.width > 0 && r.height > 0;
    }

    function setNativeValue(el, value) {
        const setter = Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype, 'value'
        )?.set;
        if (setter) setter.call(el, value);
        else el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function extractCode(text) {
        if (!text) return null;
        const patterns = [
            /(?:verification|verify|confirmation|security|one[- ]?time)\s*(?:code|pin|otp)[:\s]+(\d{6})/i,
            /(?:code|pin|otp)\s*(?:is|:)\s*(\d{6})/i,
            /your\s+(?:\w+\s+)?code\s+is[:\s]*(\d{6})/i,
            /(\d{6})\s+is\s+your\s+(?:\w+\s+)?code/i,
            /(?:验证码|校验码|动态码)[：:\s]*(\d{6})/i,
            /(?:use|enter)[:\s]+(\d{6})/i,
        ];
        for (const p of patterns) {
            const m = text.match(p);
            if (m?.[1]) return m[1];
        }
        const loose = text.match(/\b(\d{6})\b/);
        return loose?.[1] ?? null;
    }

    function parseAccounts(text) {
        return text.split('\n')
            .map(l => l.trim())
            .filter(l => l && !l.startsWith('#'))
            .map(l => {
                const parts = l.split(/[\t,;\s]+/);
                return parts.length >= 2 ? { email: parts[0], password: parts[1] } : null;
            })
            .filter(Boolean);
    }

    /* ═══════════════════════ 路由 ═══════════════════════ */
    const isGmail = location.hostname === 'mail.google.com';
    const isWindsurf = location.hostname.includes('windsurf.com');

    if (isGmail) gmailInit();
    else if (isWindsurf) windsurfInit();

    /* ╔═══════════════════════════════════════════════════════════╗
       ║                     GMAIL 模块                           ║
       ║  后台标签页自动扫描验证码，通过 GM 存储回传给注册页       ║
       ╚═══════════════════════════════════════════════════════════╝ */

    async function gmailInit() {
        const raw = GM_getValue(K.NEED_CODE, '');
        if (!raw) return;

        let req;
        try { req = JSON.parse(raw); } catch { return; }
        if (Date.now() - req.timestamp > 5 * 60 * 1000) {
            GM_deleteValue(K.NEED_CODE);
            return;
        }

        console.log('[WS-Auto] Gmail: 检测到验证码请求，开始扫描...');
        showGmailBanner('正在为 Windsurf 注册扫描验证码...');
        await sleep(3000);

        if (/accounts\.google\.com/.test(location.href)) {
            showGmailBanner('请先登录 Gmail，登录后刷新此页面');
            return;
        }

        for (let i = 0; i < CFG.gmailMaxAttempts; i++) {
            const code = gmailScanCode();
            if (code) {
                console.log(`[WS-Auto] Gmail: 找到验证码 ${code}`);
                GM_setValue(K.FOUND_CODE, JSON.stringify({
                    code, email: req.email, timestamp: Date.now(),
                }));
                GM_deleteValue(K.NEED_CODE);
                showGmailBanner(`验证码 ${code} 已发送到注册页面，即将关闭...`);
                try { GM_notification({ text: `验证码 ${code} 已发回`, title: 'WS 注册', timeout: 3000 }); } catch {}
                await sleep(2500);
                window.close();
                return;
            }
            if (i === 3) gmailClickFirst();
            if (i === 14) { location.href = CFG.gmailSearchUrl; return; }
            await sleep(CFG.gmailScanInterval);
        }

        showGmailBanner('未能自动找到验证码，请手动查看邮件');
    }

    function gmailScanCode() {
        for (const sel of ['div.a3s.aiL', 'div.a3s', '.ii.gt']) {
            for (const el of $$(sel)) {
                const c = extractCode(el.innerText);
                if (c) return c;
            }
        }
        for (const el of $$('span.y2, span.bog span')) {
            const c = extractCode(el.textContent);
            if (c) return c;
        }
        const main = $('div[role="main"]');
        if (main) return extractCode(main.innerText);
        return null;
    }

    function gmailClickFirst() {
        const row = $('tr.zA') || $('div[role="main"] tr');
        if (row) row.click();
    }

    function showGmailBanner(text) {
        let banner = $('#ws-gmail-banner');
        if (!banner) {
            banner = document.createElement('div');
            banner.id = 'ws-gmail-banner';
            banner.style.cssText =
                'position:fixed;top:0;left:0;right:0;z-index:999999;background:#1a73e8;color:#fff;' +
                'text-align:center;padding:10px 16px;font:14px/1.4 system-ui,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.3)';
            document.body.appendChild(banner);
        }
        banner.textContent = `🔍 ${text}`;
    }

    /* ╔═══════════════════════════════════════════════════════════╗
       ║                   WINDSURF 模块                          ║
       ║  控制面板 + 表单自动化 + 验证码获取 + 批量处理            ║
       ╚═══════════════════════════════════════════════════════════╝ */

    let panel, logEl, statusEl, idxDisplay, accountsArea, manualCodeWrap, manualCodeInput;
    let running = false;
    let manualCodeResolve = null;

    function windsurfInit() {
        if (!location.pathname.includes('/signup') && !location.pathname.includes('/register')) {
            handlePostSignup();
            return;
        }
        buildUI();
        if (GM_getValue(K.AUTO_RUN, false)) {
            sleep(2000).then(() => startNext());
        }
    }

    function handlePostSignup() {
        if (!GM_getValue(K.AUTO_RUN, false)) return;
        const accounts = JSON.parse(GM_getValue(K.ACCOUNTS, '[]'));
        const idx = GM_getValue(K.CURRENT_IDX, 0);
        if (idx < accounts.length) {
            console.log(`[WS-Auto] 检测到非注册页，第 ${idx + 1} 个可能已成功`);
            saveResult(idx, accounts[idx].email, '✅');
            GM_setValue(K.CURRENT_IDX, idx + 1);
        }
        sleep(CFG.batchDelaySec * 1000).then(() => {
            location.href = CFG.signupUrl;
        });
    }

    function saveResult(idx, email, status) {
        const results = JSON.parse(GM_getValue(K.RESULTS, '[]'));
        results.push({ idx, email, status, time: new Date().toLocaleString() });
        GM_setValue(K.RESULTS, JSON.stringify(results));
    }

    /* ─────────────── UI ─────────────── */
    function buildUI() {
        const savedFirst = GM_getValue(K.FIRST_NAME, CFG.firstName);
        const savedLast = GM_getValue(K.LAST_NAME, CFG.lastName);

        panel = document.createElement('div');
        panel.id = 'ws-panel';
        panel.innerHTML = `
<style>
#ws-panel{position:fixed;top:12px;right:12px;z-index:999999;width:370px;max-height:92vh;overflow-y:auto;
  background:#1e1e2e;color:#cdd6f4;border-radius:14px;box-shadow:0 8px 32px rgba(0,0,0,.5);
  font:13px/1.5 system-ui,sans-serif;padding:16px;display:flex;flex-direction:column;gap:10px}
#ws-panel *{box-sizing:border-box}
#ws-panel .t{font-size:15px;font-weight:700;display:flex;align-items:center;gap:8px}
#ws-panel .t .min{margin-left:auto;cursor:pointer;background:0 0;border:0;color:#cdd6f4;font-size:18px;opacity:.6}
#ws-panel .t .min:hover{opacity:1}
#ws-panel .row{display:flex;gap:8px}
#ws-panel label{font-size:11px;color:#a6adc8;display:block;margin-bottom:2px}
#ws-panel input,#ws-panel textarea{background:#313244;border:1px solid #45475a;border-radius:6px;
  color:#cdd6f4;padding:6px 8px;font:12px 'Cascadia Code',Consolas,monospace;width:100%}
#ws-panel input:focus,#ws-panel textarea:focus{outline:0;border-color:#89b4fa}
#ws-panel textarea{resize:vertical;min-height:80px}
#ws-panel .btns{display:flex;gap:6px}
#ws-panel .btn{flex:1;padding:8px;border:0;border-radius:8px;cursor:pointer;font-size:13px;font-weight:600;transition:filter .15s}
#ws-panel .btn:hover{filter:brightness(1.15)}
#ws-panel .btn:disabled{opacity:.4;cursor:default;filter:none}
.b-start{background:#a6e3a1;color:#1e1e2e}
.b-skip{background:#f9e2af;color:#1e1e2e}
.b-stop{background:#f38ba8;color:#1e1e2e}
.b-code{background:#89b4fa;color:#1e1e2e}
#ws-panel .sts{font-size:12px;padding:6px 10px;background:#313244;border-radius:6px}
#ws-panel .log{font:11px/1.6 'Cascadia Code',Consolas,monospace;background:#11111b;border-radius:6px;
  padding:8px;max-height:170px;overflow-y:auto;white-space:pre-wrap;color:#a6adc8}
#ws-panel .sep{border-top:1px solid #45475a;margin:2px 0}
#ws-panel.min>:not(.t){display:none!important}
#ws-panel .mc{display:none;gap:6px;align-items:center}
#ws-panel .mc.show{display:flex}
#ws-panel .mc input{flex:1}
#ws-panel .mc .btn{flex:none;width:auto;padding:8px 14px}
#ws-panel .idx{font-size:12px;color:#89b4fa}
#ws-panel .captcha-alert{display:none;background:#f38ba8;color:#1e1e2e;padding:8px 12px;border-radius:8px;
  font-weight:600;text-align:center;animation:pulse 1.5s infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.6}}
</style>
<div class="t">🚀 Windsurf 自动注册<button class="min" title="最小化/展开">−</button></div>
<div class="row">
  <div style="flex:1"><label>名 (First)</label><input id="ws-f" value="${savedFirst}"></div>
  <div style="flex:1"><label>姓 (Last)</label><input id="ws-l" value="${savedLast}"></div>
</div>
<div>
  <label>账号列表（每行: 邮箱 密码，支持从 Excel 粘贴）</label>
  <textarea id="ws-acc" placeholder="email1@gmail.com  password1&#10;email2@gmail.com  password2&#10;..."></textarea>
</div>
<div class="idx" id="ws-idx">等待导入账号</div>
<div class="sts" id="ws-sts">状态：就绪</div>
<div class="captcha-alert" id="ws-captcha">⚠️ 检测到人机验证，请手动完成后点击下方继续</div>
<div class="btns">
  <button class="btn b-start" id="ws-go">▶ 开始</button>
  <button class="btn b-skip"  id="ws-skip">⏭ 跳过</button>
  <button class="btn b-stop"  id="ws-stop">⏹ 停止</button>
</div>
<div class="mc" id="ws-mc">
  <input id="ws-mci" placeholder="手动输入6位验证码" maxlength="6">
  <button class="btn b-code" id="ws-mcs">填入</button>
</div>
<div class="sep"></div>
<div class="log" id="ws-log">准备就绪\n</div>`;

        document.body.appendChild(panel);

        logEl = $('#ws-log');
        statusEl = $('#ws-sts');
        idxDisplay = $('#ws-idx');
        accountsArea = $('#ws-acc');
        manualCodeWrap = $('#ws-mc');
        manualCodeInput = $('#ws-mci');

        // 恢复账号列表
        try {
            const arr = JSON.parse(GM_getValue(K.ACCOUNTS, '[]'));
            if (arr.length) accountsArea.value = arr.map(a => `${a.email}\t${a.password}`).join('\n');
        } catch {}

        // 事件绑定
        panel.querySelector('.min').onclick = () => panel.classList.toggle('min');
        $('#ws-go').onclick = onStart;
        $('#ws-skip').onclick = onSkip;
        $('#ws-stop').onclick = onStop;
        $('#ws-mcs').onclick = () => {
            const v = manualCodeInput.value.trim();
            if (/^\d{6}$/.test(v) && manualCodeResolve) {
                manualCodeResolve(v);
                manualCodeResolve = null;
                manualCodeWrap.classList.remove('show');
            }
        };
        manualCodeInput.addEventListener('keydown', e => {
            if (e.key === 'Enter') $('#ws-mcs').click();
        });

        updateIdx();
    }

    function appendLog(msg) {
        const ts = new Date().toLocaleTimeString();
        console.log(`[WS-Auto] ${msg}`);
        if (logEl) { logEl.textContent += `[${ts}] ${msg}\n`; logEl.scrollTop = logEl.scrollHeight; }
    }

    function setStatus(s) { if (statusEl) statusEl.textContent = `状态：${s}`; }

    function updateIdx() {
        const acc = JSON.parse(GM_getValue(K.ACCOUNTS, '[]'));
        const idx = GM_getValue(K.CURRENT_IDX, 0);
        if (idxDisplay) idxDisplay.textContent = acc.length ? `当前：第 ${idx + 1} / ${acc.length} 个` : '等待导入账号';
    }

    /* ─────────────── 按钮 ─────────────── */
    function onStart() {
        if (running) return;
        const accounts = parseAccounts(accountsArea.value);
        if (!accounts.length) { appendLog('❌ 账号列表为空'); return; }
        GM_setValue(K.ACCOUNTS, JSON.stringify(accounts));
        GM_setValue(K.FIRST_NAME, $('#ws-f').value.trim() || CFG.firstName);
        GM_setValue(K.LAST_NAME, $('#ws-l').value.trim() || CFG.lastName);
        let idx = GM_getValue(K.CURRENT_IDX, 0);
        if (idx >= accounts.length) { GM_setValue(K.CURRENT_IDX, 0); idx = 0; }
        GM_setValue(K.AUTO_RUN, true);
        updateIdx();
        startNext();
    }

    function onSkip() {
        const acc = JSON.parse(GM_getValue(K.ACCOUNTS, '[]'));
        const idx = GM_getValue(K.CURRENT_IDX, 0);
        appendLog(`⏭ 跳过第 ${idx + 1} 个: ${acc[idx]?.email}`);
        saveResult(idx, acc[idx]?.email, '⏭ 跳过');
        GM_setValue(K.CURRENT_IDX, idx + 1);
        running = false;
        if (idx + 1 < acc.length) location.reload();
        else { appendLog('所有账号已处理完毕'); GM_setValue(K.AUTO_RUN, false); }
    }

    function onStop() {
        running = false;
        GM_setValue(K.AUTO_RUN, false);
        setStatus('已停止');
        appendLog('⏹ 手动停止');
    }

    /* ─────────────── 注册主流程 ─────────────── */
    async function startNext() {
        const acc = JSON.parse(GM_getValue(K.ACCOUNTS, '[]'));
        const idx = GM_getValue(K.CURRENT_IDX, 0);
        if (idx >= acc.length) {
            appendLog('🎉 全部注册完成！');
            setStatus('全部完成');
            GM_setValue(K.AUTO_RUN, false);
            running = false;
            showResults();
            return;
        }
        running = true;
        const { email, password } = acc[idx];
        const firstName = GM_getValue(K.FIRST_NAME, CFG.firstName);
        const lastName = GM_getValue(K.LAST_NAME, CFG.lastName);
        appendLog(`▶ 第 ${idx + 1}/${acc.length}: ${email}`);
        updateIdx();
        setStatus('填写注册信息...');

        try {
            await doSignup(email, password, firstName, lastName);
        } catch (err) {
            appendLog(`❌ 失败: ${err.message}`);
            saveResult(idx, email, `❌ ${err.message}`);
            setStatus('出错 — 可点跳过或重新开始');
            running = false;
        }
    }

    async function doSignup(email, password, firstName, lastName) {
        // ── Step 1: 基本信息 ──
        await sleep(CFG.stepDelay);
        fillField('input[placeholder*="first name" i], input[name*="firstName" i]', firstName, '名字');
        fillField('input[placeholder*="last name" i], input[name*="lastName" i]', lastName, '姓氏');
        fillField('input[placeholder*="example.com" i], input[type="email"], input[name*="email" i]', email, '邮箱');

        const tos = $('#auth1-agree-tos') ||
                    $('input[type="checkbox"][id*="tos" i]') ||
                    $('input[type="checkbox"][id*="agree" i]');
        if (tos && !tos.checked) { tos.click(); appendLog('已勾选服务条款'); }

        await sleep(CFG.stepDelay);
        appendLog('提交第一步...');
        clickBtn(['Continue', 'Next', 'Sign up', '继续', '下一步']);

        // ── 人机验证检测 ──
        await checkCaptcha();

        // ── Step 2: 密码 ──
        setStatus('等待密码页...');
        const hasPwd = await waitFor(() => $$('input[type="password"]').some(isVisible), 30000);
        if (!hasPwd) throw new Error('未等到密码输入页');

        await sleep(CFG.stepDelay);
        const pwdInputs = $$('input[type="password"]').filter(isVisible);
        pwdInputs.forEach(el => setNativeValue(el, password));
        appendLog(`已填写 ${pwdInputs.length} 个密码框，提交...`);
        clickBtn(['Continue', 'Next', 'Submit', 'Create', '继续', '注册']);

        await checkCaptcha();

        // ── Step 3: 验证码 ──
        setStatus('等待验证码页...');
        const hasVer = await waitFor(() => {
            const t = document.body.innerText || '';
            return /verif|code|验证/i.test(t) && $$('input').some(isVisible);
        }, 45000);
        if (!hasVer) throw new Error('未等到验证码页面');

        appendLog('进入验证码步骤，从 Gmail 获取中...');
        setStatus('等待 Gmail 验证码...');

        const code = await fetchCode(email);
        appendLog(`验证码: ${code}，正在填入...`);
        await fillCode(code);

        await sleep(1000);
        try { clickBtn(['Verify', 'Submit', 'Continue', 'Confirm', '验证', '确认']); } catch {}

        // ── Step 4: 结果检测 ──
        setStatus('检测注册结果...');
        const ok = await detectSuccess();
        const acc = JSON.parse(GM_getValue(K.ACCOUNTS, '[]'));
        const idx = GM_getValue(K.CURRENT_IDX, 0);

        if (ok) {
            appendLog(`✅ 第 ${idx + 1} 个注册成功: ${email}`);
            saveResult(idx, email, '✅');
            GM_setValue(K.CURRENT_IDX, idx + 1);
            updateIdx();
            if (idx + 1 < acc.length) {
                appendLog(`${CFG.batchDelaySec}s 后继续下一个...`);
                setStatus(`等待 ${CFG.batchDelaySec}s`);
                await sleep(CFG.batchDelaySec * 1000);
                location.href = CFG.signupUrl;
            } else {
                appendLog('🎉 全部完成！');
                GM_setValue(K.AUTO_RUN, false);
                setStatus('全部完成');
                running = false;
                showResults();
            }
        } else {
            appendLog('⚠️ 无法确认结果，请查看页面');
            saveResult(idx, email, '⚠️ 结果不确定');
            setStatus('结果不确定');
            running = false;
        }
    }

    /* ─────────────── 验证码获取（Gmail 跨标签 + 手动备选） ─────────────── */
    function fetchCode(email) {
        return new Promise((resolve, reject) => {
            GM_deleteValue(K.FOUND_CODE);
            GM_setValue(K.NEED_CODE, JSON.stringify({ email, timestamp: Date.now() }));

            appendLog('打开 Gmail 后台标签页...');
            GM_openInTab(CFG.gmailSearchUrl, { active: false, insert: true, setParent: true });

            // 同时显示手动输入框
            manualCodeWrap.classList.add('show');
            manualCodeInput.value = '';
            manualCodeResolve = (code) => {
                clearTimeout(timeout);
                clearInterval(poll);
                try { GM_removeValueChangeListener(lid); } catch {}
                resolve(code);
            };

            const timeout = setTimeout(() => {
                clearInterval(poll);
                try { GM_removeValueChangeListener(lid); } catch {}
                // 不直接 reject，给用户手动输入的机会
                appendLog('⚠️ 自动获取超时，请手动输入验证码');
                setStatus('请手动输入验证码');
            }, CFG.codeTimeoutSec * 1000);

            // 监听 GM 跨标签页值变化
            const lid = GM_addValueChangeListener(K.FOUND_CODE, (_n, _o, newVal, remote) => {
                if (!remote) return;
                try {
                    const d = JSON.parse(newVal);
                    if (d.code && /^\d{6}$/.test(d.code)) {
                        clearTimeout(timeout);
                        clearInterval(poll);
                        GM_removeValueChangeListener(lid);
                        manualCodeWrap.classList.remove('show');
                        resolve(d.code);
                    }
                } catch {}
            });

            // 轮询备份
            const poll = setInterval(() => {
                const raw = GM_getValue(K.FOUND_CODE, '');
                if (!raw) return;
                try {
                    const d = JSON.parse(raw);
                    if (d.code && d.timestamp > Date.now() - 60000) {
                        clearTimeout(timeout);
                        clearInterval(poll);
                        try { GM_removeValueChangeListener(lid); } catch {}
                        manualCodeWrap.classList.remove('show');
                        resolve(d.code);
                    }
                } catch {}
            }, 2000);
        });
    }

    /* ─────────────── 填写验证码 ─────────────── */
    async function fillCode(code) {
        const inputs = $$('input').filter(el => {
            if (!isVisible(el)) return false;
            const t = (el.type || '').toLowerCase();
            const ac = (el.autocomplete || '').toLowerCase();
            return t !== 'hidden' && t !== 'checkbox' && t !== 'radio' && ac !== 'email';
        });

        if (inputs.length >= code.length) {
            for (let i = 0; i < code.length; i++) {
                setNativeValue(inputs[i], code[i]);
                await sleep(60);
            }
            return;
        }
        if (inputs.length > 0) {
            setNativeValue(inputs[0], code);
            return;
        }
        throw new Error('未找到验证码输入框');
    }

    /* ─────────────── 人机验证检测 ─────────────── */
    async function checkCaptcha() {
        for (let i = 0; i < 5; i++) {
            await sleep(1000);
            const text = document.body.innerText || '';
            const captchaFrames = $$('iframe[src*="captcha"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"]')
                .filter(f => {
                    const r = f.getBoundingClientRect();
                    const s = getComputedStyle(f);
                    return s.display !== 'none' && s.visibility !== 'hidden' && r.width >= 80 && r.height >= 40;
                });

            if (/verify you are human|confirm you are human|not a robot|人机验证/i.test(text) || captchaFrames.length > 0) {
                appendLog('⚠️ 检测到人机验证，请手动完成！');
                setStatus('请手动完成人机验证');
                $('#ws-captcha').style.display = 'block';

                // 等待人机验证消失
                await waitFor(() => {
                    const t2 = document.body.innerText || '';
                    const cf2 = $$('iframe[src*="captcha"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"]')
                        .filter(f => { const r = f.getBoundingClientRect(); return r.width >= 80 && r.height >= 40; });
                    return !/verify you are human|confirm you are human|not a robot|人机验证/i.test(t2) && cf2.length === 0;
                }, 300000); // 5 分钟超时

                $('#ws-captcha').style.display = 'none';
                appendLog('人机验证已通过');
                return;
            }
        }
    }

    /* ─────────────── DOM 辅助 ─────────────── */
    function fillField(selector, value, label) {
        const el = $$(selector).find(isVisible);
        if (!el) throw new Error(`未找到 ${label} 输入框`);
        el.focus();
        setNativeValue(el, value);
        appendLog(`已填写${label}`);
    }

    function clickBtn(textList) {
        const btns = $$('button, [role="button"], input[type="submit"]').filter(isVisible);
        for (const text of textList) {
            const btn = btns.find(b => (b.textContent || b.value || '').toLowerCase().includes(text.toLowerCase()));
            if (btn && !btn.disabled) {
                btn.click();
                appendLog(`点击 [${btn.textContent?.trim() || text}]`);
                return;
            }
        }
        const submit = btns.find(b => b.type === 'submit' && !b.disabled);
        if (submit) { submit.click(); appendLog('点击提交'); return; }
        throw new Error(`未找到按钮 (${textList.join('/')})`);
    }

    function waitFor(fn, ms) {
        return new Promise(resolve => {
            const start = Date.now();
            const check = () => {
                if (fn()) return resolve(true);
                if (Date.now() - start > ms) return resolve(false);
                setTimeout(check, 1000);
            };
            check();
        });
    }

    async function detectSuccess() {
        for (let i = 0; i < 20; i++) {
            await sleep(1000);
            const url = location.href;
            const text = document.body.innerText || '';
            if (/invalid|incorrect|expired|try again|error|already.*registered|already.*exist/i.test(text)) return false;
            if (!/signup|register/i.test(url) && /windsurf\.com/i.test(url)) return true;
            if (/welcome|success|download|dashboard|workspace|you're all set|verify.*complete/i.test(text)) return true;
        }
        return false;
    }

    /* ─────────────── 结果汇总 ─────────────── */
    function showResults() {
        const results = JSON.parse(GM_getValue(K.RESULTS, '[]'));
        if (!results.length) return;
        let summary = '\n══════ 注册结果汇总 ══════\n';
        results.forEach((r, i) => {
            summary += `${i + 1}. ${r.email} → ${r.status}\n`;
        });
        appendLog(summary);

        // 同时复制到剪贴板
        const csv = results.map(r => `${r.email}\t${r.status}\t${r.time}`).join('\n');
        try { GM_setClipboard(csv, 'text'); appendLog('结果已复制到剪贴板（可粘贴到 Excel）'); } catch {}
    }

})();
