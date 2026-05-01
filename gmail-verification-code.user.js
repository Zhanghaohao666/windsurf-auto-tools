// ==UserScript==
// @name         Gmail 验证码提取器
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  自动从 Gmail 邮件中提取验证码，并显示悬浮窗口方便复制
// @author       Cascade
// @match        https://mail.google.com/*
// @grant        GM_setClipboard
// @grant        GM_notification
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // ==================== 配置 ====================
    const CONFIG = {
        // 验证码匹配规则（按优先级排序）
        patterns: [
            // 中文语境：验证码/校验码/动态码 + 4~8位数字
            /(?:验证码|校验码|动态码|确认码|安全码)[：:\s]*(\d{4,8})/i,
            // 英文语境：code is / code: / verification code 等
            /(?:verification|verify|confirmation|security|auth(?:entication)?|login|sign[- ]?in|one[- ]?time)\s*(?:code|pin|otp)[:\s]+(\d{4,8})/i,
            /(?:code|pin|otp)\s*(?:is|:)\s*(\d{4,8})/i,
            // Your code is 123456
            /your\s+(?:\w+\s+)?code\s+is[:\s]*(\d{4,8})/i,
            // 纯粹的 "123456 is your code"
            /(\d{4,8})\s+is\s+your\s+(?:\w+\s+)?code/i,
            // 通用：use / enter / input + 数字
            /(?:use|enter|input|type|submit)[:\s]+(\d{4,8})/i,
            // 加粗或单独成行的 4-8 位数字（宽松匹配）
            /\b(\d{4,8})\b/,
        ],
        // 悬浮窗自动消失时间（毫秒），0 = 不自动消失
        autoHideDelay: 30000,
        // 轮询间隔（毫秒）
        pollInterval: 1500,
        // 已处理验证码缓存上限
        maxCache: 50,
    };

    // ==================== 状态 ====================
    let lastCode = '';
    let shownCodes = new Set();
    let panel = null;
    let hideTimer = null;

    // ==================== UI ====================
    function createPanel() {
        if (panel) return panel;

        panel = document.createElement('div');
        panel.id = 'gm-code-panel';
        panel.innerHTML = `
            <style>
                #gm-code-panel {
                    position: fixed;
                    top: 16px;
                    right: 16px;
                    z-index: 999999;
                    font-family: 'Google Sans', Roboto, Arial, sans-serif;
                    background: #1a73e8;
                    color: #fff;
                    border-radius: 12px;
                    box-shadow: 0 6px 24px rgba(0,0,0,.25);
                    padding: 14px 20px;
                    min-width: 220px;
                    max-width: 340px;
                    transition: opacity .3s, transform .3s;
                    opacity: 0;
                    transform: translateY(-12px);
                    pointer-events: none;
                    display: flex;
                    flex-direction: column;
                    gap: 8px;
                }
                #gm-code-panel.visible {
                    opacity: 1;
                    transform: translateY(0);
                    pointer-events: auto;
                }
                #gm-code-panel .gm-title {
                    font-size: 12px;
                    opacity: .85;
                    letter-spacing: .5px;
                }
                #gm-code-panel .gm-code {
                    font-size: 28px;
                    font-weight: 700;
                    letter-spacing: 4px;
                    cursor: pointer;
                    user-select: all;
                    text-align: center;
                    padding: 4px 0;
                    border-radius: 6px;
                    transition: background .2s;
                }
                #gm-code-panel .gm-code:hover {
                    background: rgba(255,255,255,.15);
                }
                #gm-code-panel .gm-hint {
                    font-size: 11px;
                    opacity: .7;
                    text-align: center;
                }
                #gm-code-panel .gm-close {
                    position: absolute;
                    top: 6px;
                    right: 10px;
                    cursor: pointer;
                    font-size: 16px;
                    opacity: .7;
                    transition: opacity .2s;
                    background: none;
                    border: none;
                    color: #fff;
                    padding: 2px 6px;
                }
                #gm-code-panel .gm-close:hover {
                    opacity: 1;
                }
                #gm-code-panel .gm-copied {
                    font-size: 12px;
                    color: #a8f0c6;
                    text-align: center;
                    display: none;
                }
            </style>
            <button class="gm-close" title="关闭">✕</button>
            <div class="gm-title">📩 检测到验证码</div>
            <div class="gm-code"></div>
            <div class="gm-hint">点击验证码即可复制</div>
            <div class="gm-copied">✅ 已复制到剪贴板</div>
        `;

        document.body.appendChild(panel);

        // 点击验证码 → 复制
        panel.querySelector('.gm-code').addEventListener('click', () => {
            const code = panel.querySelector('.gm-code').textContent.trim();
            copyCode(code);
        });

        // 关闭按钮
        panel.querySelector('.gm-close').addEventListener('click', () => {
            hidePanel();
        });

        return panel;
    }

    function showPanel(code) {
        createPanel();
        panel.querySelector('.gm-code').textContent = code;
        panel.querySelector('.gm-copied').style.display = 'none';
        panel.querySelector('.gm-hint').style.display = '';

        // 显示动画
        requestAnimationFrame(() => {
            panel.classList.add('visible');
        });

        // 自动隐藏
        clearTimeout(hideTimer);
        if (CONFIG.autoHideDelay > 0) {
            hideTimer = setTimeout(hidePanel, CONFIG.autoHideDelay);
        }
    }

    function hidePanel() {
        if (!panel) return;
        panel.classList.remove('visible');
        clearTimeout(hideTimer);
    }

    function copyCode(code) {
        // 优先使用 GM API，回退到 navigator.clipboard
        try {
            GM_setClipboard(code, 'text');
        } catch {
            navigator.clipboard.writeText(code).catch(() => {});
        }
        const copiedEl = panel.querySelector('.gm-copied');
        const hintEl = panel.querySelector('.gm-hint');
        hintEl.style.display = 'none';
        copiedEl.style.display = '';

        try {
            GM_notification({
                text: `验证码 ${code} 已复制`,
                title: 'Gmail 验证码提取器',
                timeout: 2000,
            });
        } catch {}
    }

    // ==================== 核心提取逻辑 ====================
    function extractCode(text) {
        if (!text) return null;
        for (const pattern of CONFIG.patterns) {
            const m = text.match(pattern);
            if (m && m[1]) {
                return m[1];
            }
        }
        return null;
    }

    /**
     * 获取当前打开邮件的正文文本
     * Gmail 使用动态类名，这里通过多种选择器尝试定位邮件正文
     */
    function getEmailBodyText() {
        // 邮件正文容器的常见选择器
        const selectors = [
            'div.a3s.aiL',          // 标准邮件正文
            'div.a3s',              // 备用
            'div[data-message-id]', // 按 data 属性
            '.ii.gt',               // 另一种正文容器
        ];

        for (const sel of selectors) {
            const els = document.querySelectorAll(sel);
            if (els.length > 0) {
                // 取最后一封（最新的邮件）
                const el = els[els.length - 1];
                return el.innerText || el.textContent || '';
            }
        }
        return '';
    }

    /**
     * 同时检查邮件列表中的预览摘要（snippet），
     * 用户不必打开邮件也能提取验证码
     */
    function getSnippetTexts() {
        const snippets = document.querySelectorAll('span.y2, span.bog span');
        return Array.from(snippets).map(el => el.textContent || '').join('\n');
    }

    // ==================== 主循环 ====================
    function scan() {
        // 1. 先检查打开的邮件正文
        let code = extractCode(getEmailBodyText());

        // 2. 再检查邮件列表摘要
        if (!code) {
            code = extractCode(getSnippetTexts());
        }

        if (code && code !== lastCode && !shownCodes.has(code)) {
            lastCode = code;
            shownCodes.add(code);
            if (shownCodes.size > CONFIG.maxCache) {
                const first = shownCodes.values().next().value;
                shownCodes.delete(first);
            }
            showPanel(code);
            console.log(`[Gmail 验证码提取器] 检测到验证码: ${code}`);
        }
    }

    // 使用 MutationObserver + 定时轮询双保险
    function startObserver() {
        const observer = new MutationObserver(() => {
            scan();
        });
        observer.observe(document.body, {
            childList: true,
            subtree: true,
        });
    }

    function init() {
        console.log('[Gmail 验证码提取器] 已启动');
        startObserver();
        setInterval(scan, CONFIG.pollInterval);
        // 首次扫描
        setTimeout(scan, 1000);
    }

    // 等待页面就绪
    if (document.readyState === 'complete') {
        init();
    } else {
        window.addEventListener('load', init);
    }
})();
