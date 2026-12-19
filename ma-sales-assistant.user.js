// ==UserScript==
// @name         MA Sales Assistant V61 (Stock-check Alarm + Variant Colors + Google AI)
// @namespace    https://musicarms.net/ma-sales-assistant
// @version      65.4.0
// @description  เสียงเตือนเมื่อสาขาอื่นขอเช็คของ, สี/รุ่นย่อยในสาขาบนการ์ดสินค้า, ค้นหาพิมพ์ไทยได้, ตัวช่วยเลือก, ลูกค้ารอคิด, ปุ่ม Google AI
// @match        https://sales.musicarms.net/*
// @match        https://stock.musicarms.net/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.xmlHttpRequest
// @grant        GM.notification
// @grant        unsafeWindow
// @connect      stock.musicarms.net
// @connect      sales.musicarms.net
// @inject-into  content
// @noframes
// @updateURL    https://raw.githubusercontent.com/Booperunun/ma-sales-assistant/main/ma-sales-assistant.user.js
// @downloadURL  https://raw.githubusercontent.com/Booperunun/ma-sales-assistant/main/ma-sales-assistant.user.js
// ==/UserScript==

(function () {
    'use strict';

    // =====================================================================
    // 0. CONSTANTS & ENV
    // =====================================================================
    const VERSION = '65.4.0';
    const HOST = location.hostname;
    const IS_SALES = HOST === 'sales.musicarms.net';
    const IS_STOCK = HOST === 'stock.musicarms.net';
    const PORTAL_URL = 'https://stock.musicarms.net/portal';
    const POLL_MS = 20000;            // เช็คคำขอทุก 20 วินาที
    const LEADER_STALE_MS = 45000;    // แท็บผู้นำหายเกินนี้ = แท็บอื่นรับช่วง
    const ALARM_REPEAT_MS = 3000;     // ไซเรนวนทุก 3 วินาที
    const ALARM_MAX_MS = 60000;       // ดังสูงสุด 60 วินาที
    const NEW_ASK_MAX_AGE_MS = 2 * 60 * 60 * 1000; // คำขอเก่ากว่า 2 ชม. ตอนติดตั้งครั้งแรก = ไม่ดัง
    const VARIANT_TTL_MS = 10 * 60 * 1000;
    const VARIANT_CONCURRENCY = 8;
    const VARIANT_STALE_MS = 12 * 60 * 60 * 1000; // show cached colors instantly up to 12h old, refresh in background
    const VARIANT_CACHE_MAX = 600;
    const STUDY_FRESH_MS = 30 * 60 * 1000;          // product index younger than this: no refetch
    const STUDY_MAX_AGE_MS = 24 * 60 * 60 * 1000;   // older than this: wait for network
    const WAIT_RED_MIN = 10;          // รอเกิน 10 นาที = แดง
    const TAB_ID = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const pageWin = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
    // fetch ใน context ของหน้าเว็บ (Origin ตรงกับเว็บ → server action ไม่ปฏิเสธ)
    function pageFetch(url, opts) {
        try {
            if (pageWin !== window && typeof pageWin.fetch === 'function') {
                const o = typeof cloneInto === 'function' ? cloneInto(opts || {}, pageWin) : opts; // Firefox Xray
                return pageWin.fetch(url, o);
            }
        } catch (e) { /* fallback */ }
        return fetch(url, opts);
    }
    // ตั้ง innerHTML/textContent เฉพาะเมื่อเปลี่ยนจริง กัน MutationObserver วนไม่จบ
    function setHTML(el, html) { if (el && el._maHtml !== html) { el._maHtml = html; el.innerHTML = html; } }
    function setText(el, text) { if (el && el.textContent !== text) el.textContent = text; }

    // =====================================================================
    // 1. STORAGE SHIM (Tampermonkey sync GM_* / iOS Userscripts GM.* / localStorage)
    // =====================================================================
    const hasGM4 = typeof GM !== 'undefined' && GM && typeof GM.getValue === 'function';
    const hasGM3 = typeof GM_getValue === 'function';
    async function sGet(key, def) {
        try {
            if (hasGM4) { const v = await GM.getValue(key); return v === undefined ? def : v; }
            if (hasGM3) { const v = GM_getValue(key); return v === undefined ? def : v; }
        } catch (e) { /* fallthrough */ }
        try { const v = localStorage.getItem('ma61_' + key); return v == null ? def : JSON.parse(v); } catch (e) { return def; }
    }
    async function sSet(key, val) {
        try {
            if (hasGM4) return await GM.setValue(key, val);
            if (hasGM3) return GM_setValue(key, val);
        } catch (e) { /* fallthrough */ }
        try { localStorage.setItem('ma61_' + key, JSON.stringify(val)); } catch (e) { }
    }

    function gmRequest(opts) {
        return new Promise((resolve, reject) => {
            const fn = (typeof GM !== 'undefined' && GM && GM.xmlHttpRequest) || (typeof GM_xmlhttpRequest === 'function' && GM_xmlhttpRequest);
            if (!fn) {
                fetch(opts.url, { method: opts.method || 'GET', credentials: 'include', cache: 'no-store' })
                    .then(async r => resolve({ status: r.status, responseText: await r.text(), finalUrl: r.url }))
                    .catch(reject);
                return;
            }
            fn({
                method: opts.method || 'GET',
                url: opts.url,
                headers: opts.headers || {},
                anonymous: false,
                withCredentials: true,
                timeout: 15000,
                onload: r => resolve({ status: r.status, responseText: r.responseText, finalUrl: r.finalUrl || opts.url }),
                onerror: e => reject(e),
                ontimeout: () => reject(new Error('timeout')),
            });
        });
    }

    const DEFAULT_CFG = { branch: 'อ่อนนุช 74', sound: true, wake: true, sortHigh: true };
    let CFG = { ...DEFAULT_CFG };
    let CART = [];
    let RECENT = [];

    async function loadState() {
        CFG = { ...DEFAULT_CFG, ...(await sGet('ma_cfg', {})) };
        CART = await sGet('ma_cart', []);
        RECENT = await sGet('ma_recent', []);
        const stars = await sGet('ma_stars', []);
        STARS = new Set(Array.isArray(stars) ? stars : []);
        const tags = await sGet('ma_shape_tags', {});
        SHAPE_TAGS = tags && typeof tags === 'object' && !Array.isArray(tags) ? tags : {};
        if (!Array.isArray(CART)) CART = [];
        if (!Array.isArray(RECENT)) RECENT = [];
        WAITS = await sGet('ma_waits', []);
        if (!Array.isArray(WAITS)) WAITS = [];
        const needs = await sGet('ma_needs', null);
        NEEDS = Array.isArray(needs) ? needs.map(n => ({ ...n, g: n.g || 'el', picks: Array.isArray(n.picks) ? n.picks : [] })) : defaultNeeds();
        if (Array.isArray(needs) && (await sGet('ma_needs_v', 1)) < 2) {
            // keep the staff's own items/picks; add new hints to matching defaults and the new acoustic groups
            DEFAULT_NEEDS.forEach(d => {
                const have = NEEDS.find(n => n.g === d.g && n.say === d.say);
                if (have) have.items = [...new Set([...(have.items || []), ...d.items])];
                else NEEDS.push({ ...d, items: [...d.items], picks: [] });
            });
            saveNeeds();
        }
        sSet('ma_needs_v', 2);
    }
    // 💬 "customer says X → recommend Y" list; editable, stored on this device only.
    // picks = products added by hand from a product card ({ key, name, sku, price, img }); items = model names kept as search hints.
    // g: 'el' electric, 'ac' acoustic, 'ae' acoustic-electric. items = model names shown as 🔎 search chips (not checked against stock)
    const NEED_GROUPS = [{ id: 'el', t: '⚡ กีตาร์ไฟฟ้า' }, { id: 'ac', t: '🪵 กีตาร์โปร่ง' }, { id: 'ae', t: '🔌 โปร่งไฟฟ้า' }];
    const DEFAULT_NEEDS = [
        { g: 'el', say: 'ยังไม่รู้ว่าชอบแนวไหน', items: ['Yamaha Pacifica 112J', 'Yamaha Pacifica 112V', 'Squier Sonic Stratocaster HSS', 'Squier Affinity Stratocaster HSS', 'Ibanez AZES40'], why: 'HSS ครอบคลุมหลายแนว' },
        { g: 'el', say: 'งบน้อย แต่อยากลอง', items: ['Gusta GST-01 HSS', 'Kazuki Newcomer ST', 'Squier Sonic Stratocaster', 'Squier Sonic Telecaster', 'Squier Sonic Mustang'], why: 'เริ่มได้ในงบต่ำ แต่ควรให้ร้านเซ็ตอัปก่อนรับ' },
        { g: 'el', say: 'ซื้อครั้งเดียว ใช้ยาว', items: ['Ibanez AZES40', 'Sire S3 HSS', 'Yamaha Pacifica 212VFM', 'Yamaha Pacifica 612', 'Fender Player II Stratocaster'], why: 'สเปกดีกว่ารุ่นเริ่มต้น ไม่ต้องรีบอัปเกรด' },
        { g: 'el', say: 'ร็อก / เมทัล', items: ['Ibanez GRG121DX', 'Ibanez GRG131DX', 'Jackson JS22 Dinky', 'Ibanez RG421', 'Epiphone Les Paul Standard'], why: 'ฮัมบัคเกอร์ คอบาง บริดจ์ตายตัว ดูแลง่าย' },
        { g: 'el', say: 'ป๊อป / ฟังก์ / บลูส์', items: ['Squier Affinity Stratocaster', 'Squier Affinity Telecaster', 'Squier Classic Vibe Stratocaster', 'Fender Player II Telecaster', 'Yamaha Pacifica 112V'], why: 'เสียงซิงเกิลคอยล์ใส' },
        { g: 'el', say: 'ชอบทรง Les Paul / SG', items: ['Epiphone Les Paul Power Players', 'Epiphone SG Power Players', 'Epiphone Les Paul Standard', 'Epiphone SG Standard', 'Gusta GLP-05C'], why: 'ได้ทรงคลาสสิก ตัวย่อลงเล็กน้อย' },
        { g: 'el', say: 'แจ๊ส / นีโอโซล', items: ['Squier Affinity Starcaster', 'Ibanez AS63', 'Ibanez AS93FM', 'Epiphone ES-339', 'Epiphone Casino'], why: 'Semi-hollow / Hollow เสียงอุ่นโปร่ง' },
        { g: 'el', say: 'เด็กหรือคนมือเล็ก', items: ['Squier Mini Stratocaster', 'Squier Affinity Stratocaster Junior HSS', 'Squier Mini Jazzmaster HH', 'Fender Junior Collection Stratocaster', 'Kazuki Baby Strat'], why: 'สเกลสั้น ตัวเล็ก' },
        { g: 'el', say: 'ซ้อมในหอ ไม่อยากซื้อแอมป์', items: ['Enya Nova Go Sonic', 'Donner HUSH-X', 'Donner HUSH-X Pro', 'Enya Sonic JT', 'Blackstar Carry On ST'], why: 'มีลำโพงในตัว หรือเสียบหูฟังซ้อมเงียบได้' },
        { g: 'el', say: 'เน้นสีสวยน่ารัก', items: ['Daisy JENI', 'Daisy Little Jeni', 'Gusta GST Bonnie', 'Squier Sonic Stratocaster', 'Squier Sonic Mustang'], why: 'ดีไซน์เด่น ราคาไม่สูง' },
        { g: 'el', say: 'ถนัดซ้าย', items: ['Gusta GST-03 HSS Left Handed', 'Gusta GST Standard Left Handed', 'Yamaha Pacifica 112JL', 'Squier Sonic Stratocaster Left-Handed', 'Fender Player II Stratocaster Left-Handed'], why: 'รุ่นซ้ายมีน้อย เช็คของก่อนนัดลูกค้า' },

        { g: 'ac', say: 'เพิ่งเริ่มหัด งบประหยัด', items: ['Yamaha F310', 'Yamaha F370', 'Kazuki KZ-41', 'Kazuki KZ-39C', 'Preme L38C'], why: 'ราคาเริ่มต้น เล่นง่าย ซ่อมง่าย' },
        { g: 'ac', say: 'ร้องเพลงไปด้วย ตีคอร์ด', items: ['Yamaha F310', 'Yamaha FG800', 'Yamaha F370', 'Kazuki KZ-41', 'Fender CD-60S'], why: 'ทรง Dreadnought เสียงพุ่ม ดังรับเสียงร้อง' },
        { g: 'ac', say: 'อยากได้เสียงดี ใช้ไปยาวๆ', items: ['Yamaha FS800', 'Yamaha FG800', 'Yamaha FS820', 'Yamaha FG820', 'Fender CD-60S'], why: 'ไม้หน้าแท้ (Top Solid) เสียงดีขึ้นตามเวลา' },
        { g: 'ac', say: 'ตัวเล็ก กอดง่าย / ผู้หญิง', items: ['Yamaha FS800', 'Yamaha FS400', 'Kazuki KZ-39CSN', 'Lava Me 4 38"', 'Natasha Asteroid'], why: 'บอดี้เล็กกว่า Dreadnought แต่คอเกือบเต็ม' },
        { g: 'ac', say: 'เด็กเล็ก', items: ['Yamaha JR2', 'Yamaha JR2S', 'Enya EB-X1 Pro', 'Enya EB-01', 'Preme Play 1 Mini'], why: 'ขนาด 34" (1/2) มือเด็กจับคอร์ดได้' },
        { g: 'ac', say: 'พกไปเที่ยว / ทริป', items: ['Veelah Mini Camper', 'Veelah TO GO', 'Enya EM-X1', 'Greg Bennett ST6-2', 'Gusta Brookie 1 Mini'], why: 'ขนาด 36" พกง่าย เสียงยังเต็ม' },
        { g: 'ac', say: 'ทนทาน ไม่กลัวแดด/ชื้น', items: ['Lava Me 4 38"', 'Lava Me 4 36"', 'Lava ME 3 36"', 'Natasha Asteroid', 'Enya EM-X1'], why: 'คาร์บอน / HPL ไม่บวมไม่แตกง่าย' },

        { g: 'ae', say: 'เล่นร้าน / งานเล็ก ต่อแอมป์', items: ['Yamaha FGX800C', 'Yamaha FSX800C', 'Yamaha FX370C', 'Fender CD-60SCE', 'Yamaha APX600'], why: 'มีปิ๊กอัพ + จูนเนอร์ ต่อแอมป์ได้ทันที' },
        { g: 'ae', say: 'ไลฟ์สด / อัดคลิป มีเอฟเฟกต์ในตัว', items: ['Yamaha TAG1 C', 'Yamaha TAG1E', 'Lava Me 4 36"', 'Lava Me 4 38"', 'Enya Nova Go SP1'], why: 'รีเวิร์บ/คอรัสในตัว ไม่ต้องต่อแอมป์ก็ได้เสียงสวย' },
        { g: 'ae', say: 'ตัวเล็ก แต่เสียบแอมป์ได้', items: ['aNueNue MC-10E', 'aNueNue MC-15E', 'aNueNue MC-20E', 'Enya EB-X1 Pro EQ', 'Fender PS-220E Parlor'], why: 'พกง่าย ขึ้นเวทีเล็กได้' },
        { g: 'ae', say: 'บอดี้บาง คอสบาย', items: ['Yamaha APX600', 'Yamaha APXT2', 'Yamaha CPX600', 'Yamaha FSX800C', 'Fender CD-60SCE'], why: 'ทรงบางหรือมีเว้า (Cutaway) จับคอร์ดสูงง่าย' },
        { g: 'ae', say: 'ซื้อเป็นของขวัญ ดูพรีเมียม', items: ['Fender PS-220E Parlor', 'Yamaha TAG1 C', 'Yamaha FSX800C', 'Lava Me 4 38"', 'aNueNue MC-20E'], why: 'ดีไซน์สวย แบรนด์ดัง ใช้ได้จริง' },
    ];
    let NEEDS = [];
    const saveNeeds = () => sSet('ma_needs', NEEDS);
    const defaultNeeds = () => DEFAULT_NEEDS.map(n => ({ ...n, items: [...n.items], picks: [] }));
    function needGroupOf(p) {
        const t = `${(p && p.category) || ''}`;
        if (/โปร่ง\s*ไฟฟ้า|acoustic.?electric/i.test(t)) return 'ae';
        if (/โปร่ง|acoustic|คลาสสิก|classical/i.test(t)) return 'ac';
        return 'el';
    }
    // every word of the hint appears in a picked product's name/code → the hint is already in the list
    function hintPicked(hint, picks) {
        const toks = applyAliases(searchNorm(hint)).split(/\s+/).map(compact).filter(Boolean);
        return (picks || []).some(pk => { const hay = compact(searchNorm(`${pk.name} ${pk.sku || ''}`)); return toks.every(w => hay.includes(w)); });
    }
    // a picked product as a full study product when we have it, else the saved snapshot
    const needProduct = pk => STUDY.byKey.get(pk.key) || { key: pk.key, name: pk.name, sku: pk.sku, retail: pk.price || 0, img: pk.img || '', stock: 0 };

    // 💬 from a product card: tick which needs this product belongs to (or start a new one)
    function openNeedPicker(p) {
        if (!p || !p.key) { showToast('ไม่พบรหัสสินค้า ใส่ไม่ได้', '⚠️'); return; }
        const sh = makeSheet('ma-needpick-sheet', '💬 ใส่ในความต้องการลูกค้า', 520);
        const has = n => (n.picks || []).some(pk => pk.key === p.key);
        const mine = needGroupOf(p);
        const paint = () => {
            sh.body.innerHTML = `<div class="ma-need-why">${esc(p.name)}</div>
                ${[...NEED_GROUPS].sort((a, b) => (b.id === mine) - (a.id === mine)).map(gr => `<div class="ma-res-sec">${gr.t}</div>` + NEEDS.map((n, i) => n.g !== gr.id ? '' : `<button class="ma-need-opt${has(n) ? ' on' : ''}" data-ni="${i}">${has(n) ? '✅' : '➕'} ${esc(n.say)}<small>${(n.picks || []).length} รุ่น</small></button>`).join('')).join('')}
                <div class="ma-row"><input class="ma-input" id="ma-np-new" placeholder="ความต้องการใหม่ เช่น เล่นเพลงแจ๊ส" style="flex:1"><button class="ma-btn ma-primary" id="ma-np-add">➕</button></div>`;
            sh.body.querySelectorAll('[data-ni]').forEach(b => {
                b.onclick = () => {
                    const n = NEEDS[+b.dataset.ni];
                    n.picks = n.picks || [];
                    if (has(n)) n.picks = n.picks.filter(pk => pk.key !== p.key);
                    else n.picks.push({ key: p.key, name: p.name, sku: p.sku || '', price: p.retail || 0, img: p.img || '' });
                    saveNeeds();
                    showToast(has(n) ? `ใส่ใน "${n.say}" แล้ว` : `เอาออกจาก "${n.say}" แล้ว`, '💬');
                    paint();
                };
            });
            sh.body.querySelector('#ma-np-add').onclick = () => {
                const say = sh.body.querySelector('#ma-np-new').value.trim();
                if (!say) return;
                NEEDS.push({ g: mine, say, why: '', items: [], picks: [{ key: p.key, name: p.name, sku: p.sku || '', price: p.retail || 0, img: p.img || '' }] });
                saveNeeds();
                showToast(`ใส่ใน "${say}" แล้ว`, '💬');
                paint();
            };
        };
        paint();
        sh.open();
    }
    // 🕒 customers who left to think it over (this device only; nickname + products + note, no phone numbers)
    let WAITS = [];
    const saveWaits = () => sSet('ma_waits', WAITS);
    const saveCfg = () => sSet('ma_cfg', CFG);
    const saveCart = () => sSet('ma_cart', CART);
    const saveRecent = () => sSet('ma_recent', RECENT);
    // ⭐ my regular sellers (product keys)
    let STARS = new Set();
    // body/shape tags set by hand on this device: product key -> { small?, headless?, lefty?, semihollow?, hollow?: bool }
    let SHAPE_TAGS = {};
    const saveShapeTags = () => sSet('ma_shape_tags', SHAPE_TAGS);
    const saveStars = () => sSet('ma_stars', [...STARS]);
    function toggleStar(key, name) {
        if (!key) { showToast('ไม่พบรหัสสินค้า กดดาวไม่ได้', '⚠️'); return false; }
        const on = !STARS.has(key);
        if (on) STARS.add(key); else STARS.delete(key);
        saveStars();
        showToast(on ? `⭐ ตัวขายประจำ: ${name || ''}` : `เอาดาวออก: ${name || ''}`, on ? '⭐' : '☆');
        return on;
    }
    const starIcon = key => STARS.has(key) ? '⭐' : '☆';

    // =====================================================================
    // 2. UTILS
    // =====================================================================
    const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const baht = n => '฿' + Number(n || 0).toLocaleString('th-TH');
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const minutesSince = iso => Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
    const fmtWait = m => m < 60 ? `${m} นาที` : `${Math.floor(m / 60)} ชม. ${m % 60} นาที`;
    function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
    function stopEvt(e) { e.preventDefault(); e.stopPropagation(); }

    function setReactValue(el, value) {
        const last = el.value;
        el.value = value;
        const tracker = el._valueTracker;
        if (tracker) tracker.setValue(last);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // =====================================================================
    // 3. CSS
    // =====================================================================
    function injectStyles() {
        if (document.getElementById('ma61-styles')) return;
        const st = document.createElement('style');
        st.id = 'ma61-styles';
        st.textContent = `
        @import url('https://fonts.googleapis.com/css2?family=Prompt:wght@400;500;600;700&display=swap');
        .ma-ui, .ma-ui * { font-family: 'Prompt', -apple-system, BlinkMacSystemFont, sans-serif !important; box-sizing: border-box; -webkit-tap-highlight-color: transparent; }

        /* Floating dock */
        /* Color system (V64): green = in my branch, amber = other branch, gray = sold out everywhere,
           blue = main action, purple = AI, red = retail price / delete. Every color also carries a word. */
        #ma-dock { position: fixed; bottom: calc(8px + env(safe-area-inset-bottom, 0px)); left: 50%; transform: translateX(-50%); z-index: 999999; display: flex; flex-direction: row; flex-wrap: nowrap; align-items: stretch; gap: 2px;
            background: rgba(255,255,255,.97); padding: 4px; border-radius: 20px; box-shadow: 0 6px 20px rgba(15,23,42,.16);
            border: 1px solid #e2e8f0; backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); user-select: none; touch-action: none; cursor: grab; white-space: nowrap; }
        .ma-fab { min-width: 52px; height: 52px; border-radius: 16px; border: none; background: transparent; color: #334155; font-size: 11.5px; font-weight: 600; display: flex; flex-direction: column;
            align-items: center; justify-content: center; gap: 1px; cursor: pointer; padding: 0 6px; flex-shrink: 0; position: relative; transition: background .15s, transform .15s; }
        .ma-fab .i { font-size: 21px; line-height: 1.1; }
        .ma-fab:hover { background: #f1f5f9; }
        .ma-fab:active { transform: scale(.92); background: #e2e8f0; }
        .ma-fab.on { background: #eff6ff; color: #1d4ed8; }
        body { padding-bottom: 76px !important; }
        .ma-badge { position: absolute; top: 2px; right: 6px; background: #dc2626; color: #fff; font-size: 10.5px; font-weight: 700; min-width: 18px; height: 18px;
            border-radius: 9px; display: flex; align-items: center; justify-content: center; padding: 0 4px; border: 2px solid #fff; }
        .ma-dot { position: absolute; top: 4px; right: 10px; width: 11px; height: 11px; border-radius: 50%; border: 2px solid #fff; }

        /* Toast */
        #ma-toasts { position: fixed; top: 18px; left: 50%; transform: translateX(-50%); z-index: 10000002; display: flex; flex-direction: column; gap: 8px; pointer-events: none; width: 90%; max-width: 380px; }
        .ma-toast { background: rgba(15,23,42,.95); color: #fff; padding: 12px 18px; border-radius: 14px; font-size: 13.5px; font-weight: 500; box-shadow: 0 10px 25px rgba(0,0,0,.25);
            display: flex; align-items: center; gap: 10px; animation: maDown .25s cubic-bezier(.16,1,.3,1); }
        @keyframes maDown { from { opacity: 0; transform: translateY(-20px) scale(.95); } to { opacity: 1; transform: none; } }

        /* Modal / bottom sheet */
        .ma-overlay { position: fixed; inset: 0; background: rgba(15,23,42,.55); z-index: 9999999; display: none; justify-content: center; align-items: flex-end; backdrop-filter: blur(3px); -webkit-backdrop-filter: blur(3px); }
        .ma-sheet { background: #fff; width: 100%; max-width: 480px; max-height: 86vh; border-radius: 24px 24px 0 0; padding: 12px 18px 24px; box-shadow: 0 -10px 40px rgba(0,0,0,.25);
            display: flex; flex-direction: column; gap: 12px; animation: maUp .25s cubic-bezier(.16,1,.3,1); }
        @keyframes maUp { from { transform: translateY(100%); } to { transform: none; } }
        .ma-handle { width: 40px; height: 5px; background: #cbd5e1; border-radius: 10px; margin: 0 auto 4px; flex-shrink: 0; }
        @media (min-width: 768px) {
            .ma-overlay { align-items: center; padding: 24px; }
            .ma-sheet { max-width: 640px; max-height: 84vh; border-radius: 20px; padding: 20px 24px 24px; animation: maPop .2s cubic-bezier(.16,1,.3,1); }
            .ma-handle { display: none; }
        }
        @keyframes maPop { from { opacity: 0; transform: scale(.95); } to { opacity: 1; transform: none; } }
        .ma-sheet-head { display: flex; justify-content: space-between; align-items: center; padding-bottom: 10px; border-bottom: 1px solid #f1f5f9; flex-shrink: 0; }
        .ma-sheet-title { font-size: 16px; font-weight: 700; color: #0f172a; display: flex; align-items: center; gap: 6px; }
        .ma-x { background: #f1f5f9; border: none; width: 32px; height: 32px; border-radius: 50%; font-size: 14px; color: #64748b; cursor: pointer; display: flex; align-items: center; justify-content: center; }
        .ma-x:hover { background: #e2e8f0; color: #0f172a; }
        .ma-scroll { overflow-y: auto; }
        .ma-scroll::-webkit-scrollbar { width: 6px; } .ma-scroll::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 8px; }
        .ma-btn { border: none; border-radius: 12px; padding: 11px 12px; font-size: 14px; font-weight: 600; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 6px; }
        .ma-btn:active { transform: scale(.98); }
        .ma-row { display: flex; gap: 8px; align-items: center; }
        .ma-input { padding: 10px 12px; border: 2px solid #cbd5e1; border-radius: 12px; font-size: 15px; outline: none; width: 100%; color: #0f172a; }
        .ma-switch { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 12px; background: #f8fafc; border-radius: 12px; font-size: 14px; color: #1e293b; }
        .ma-switch input { width: 22px; height: 22px; }

        /* AI button grid in product modal */
        #ma-ai-group { margin: 12px 0 6px; width: 100%; display: flex; flex-direction: column; gap: 8px; }
        .ma-bento { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
        .ma-bento-btn { border: none; border-radius: 12px; padding: 10px 6px; color: #fff; font-size: 12.5px; font-weight: 600; cursor: pointer; display: flex; flex-direction: column;
            align-items: center; justify-content: center; gap: 2px; box-shadow: 0 3px 10px rgba(0,0,0,.12); line-height: 1.2; text-align: center; }
        .ma-bento-btn small { font-weight: 400; opacity: .85; font-size: 10.5px; }
        .ma-bento-btn .i { font-size: 18px; }
        .ma-cart-btn { width: 100%; border-radius: 12px; padding: 10px; font-size: 13.5px; font-weight: 700; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px; }
        .ma-cart-add { background: #eff6ff; color: #1d4ed8; border: 2px dashed #93c5fd; }
        .ma-cart-added { background: #dcfce7; color: #15803d; border: 2px solid #86efac; }

        /* Variant chips on product card */
        .ma-chips { position: relative; z-index: 2; display: flex; flex-wrap: wrap; gap: 4px; align-items: center; min-height: 22px; cursor: pointer; }
        .ma-chip { display: inline-flex; align-items: center; gap: 3px; max-width: 100%; padding: 2px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 600; line-height: 1.5;
            white-space: nowrap; overflow: hidden; text-overflow: ellipsis; border: 1px solid transparent; }
        .ma-chip-here { background: #dcfce7; color: #166534; border-color: #86efac; }
        .ma-chip-other { background: #fef3c7; color: #92400e; border-color: #fcd34d; }
        .ma-chip-none { background: #f1f5f9; color: #64748b; border-color: #e2e8f0; }
        .ma-chip-info { background: #f8fafc; color: #475569; border-color: #e2e8f0; }
        .ma-chip-more { background: #fff; color: #334155; border-color: #cbd5e1; }
        .ma-chip-hot { background: #ffedd5; color: #c2410c; border-color: #fdba74; }
        .ma-chip-cold { background: #e0f2fe; color: #0369a1; border-color: #7dd3fc; }
        /* price tiers are outlined so they never read as stock colors */
        .ma-chip-t1 { background: #fff; color: #15803d; border-color: #86efac; }
        .ma-chip-t2 { background: #fff; color: #a16207; border-color: #facc15; }
        .ma-chip-t3 { background: #fff; color: #be123c; border-color: #fda4af; }
        .ma-chip-load { background: #f8fafc; color: #94a3b8; border-color: #e2e8f0; }
        /* Dialog: comparables */
        #ma-ai-group .ma-bento-2 { grid-template-columns: repeat(2, 1fr); }
        .ma-muted { font-size: 13.5px; color: #64748b; padding: 4px 2px; }
        .ma-comp-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; font-size: 14px; color: #0f172a; }
        .ma-mini { border: 1px solid #c7d2fe; background: #eef2ff; color: #3730a3; border-radius: 999px; padding: 5px 10px; font-size: 12px; font-weight: 700; cursor: pointer; }
        .ma-comp-row { display: flex; gap: 8px; overflow-x: auto; padding-bottom: 4px; scroll-snap-type: x mandatory; -webkit-overflow-scrolling: touch; }
        .ma-comp { flex: 0 0 136px; scroll-snap-align: start; display: flex; flex-direction: column; gap: 3px; text-align: left; border: 1px solid #e2e8f0; border-radius: 12px; padding: 6px;
            background: #fff; cursor: pointer; font-size: 11.5px; color: #334155; position: relative; }
        .ma-comp:active { transform: scale(.97); }
        .ma-comp-img { width: 100%; height: 84px; object-fit: contain; border-radius: 8px; background: #f8fafc; }
        .ma-noimg { display: flex; align-items: center; justify-content: center; font-size: 26px; }
        .ma-comp-tag { position: absolute; top: 4px; left: 4px; font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 999px; color: #fff; z-index: 1; }
        .ma-comp-tag.down { background: #16a34a; } .ma-comp-tag.up { background: #7c3aed; }
        .ma-comp-name { font-weight: 600; color: #0f172a; line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; min-height: 2.6em; }
        .ma-comp-price { font-weight: 700; color: #0f172a; }
        .ma-comp-price b { font-size: 11px; } .ma-comp-price b.down { color: #16a34a; } .ma-comp-price b.up { color: #7c3aed; }
        .ma-comp .h { color: #92400e; font-weight: 700; } .ma-comp .o { color: #94a3b8; }
        /* Wizard */
        .ma-wiz-step { font-size: 12px; color: #64748b; font-weight: 600; }
        .ma-wiz-opts { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
        .ma-wiz-opt { border: 1px solid #e2e8f0; background: #f8fafc; border-radius: 12px; padding: 12px 6px; font-size: 14px; font-weight: 700; color: #1e293b; cursor: pointer; text-align: center; line-height: 1.3; }
        .ma-wiz-opt small { display: block; font-weight: 500; font-size: 11px; color: #64748b; }
        .ma-wiz-opt:active { transform: scale(.96); }
        .ma-res { display: flex; gap: 10px; align-items: center; border: 1px solid #e2e8f0; border-radius: 12px; padding: 8px; background: #fff; cursor: pointer; text-align: left; width: 100%; }
        .ma-res img, .ma-res .ma-noimg { width: 60px; height: 60px; border-radius: 8px; object-fit: contain; background: #f8fafc; flex-shrink: 0; }
        .ma-res-name { font-size: 13.5px; font-weight: 700; color: #0f172a; line-height: 1.3; }
        .ma-res-star { flex-shrink: 0; width: 40px; height: 40px; display: flex; align-items: center; justify-content: center; font-size: 22px; color: #94a3b8; cursor: pointer; border-radius: 10px; }
        .ma-res-star.on { background: #fef3c7; }
        .ma-res-star:active, .ma-star-btn:active { transform: scale(.9); }
        .ma-res-act { flex-shrink: 0; width: 36px; height: 40px; display: flex; align-items: center; justify-content: center; font-size: 19px; cursor: pointer; border-radius: 10px; background: #f1f5f9; }
        .ma-br-row { margin: -4px 0 2px 70px; }
        .ma-br-list { display: flex; flex-wrap: wrap; gap: 4px 6px; font-size: 12px; color: #334155; padding: 6px 8px; background: #f8fafc; border-radius: 10px; }
        .ma-br-list span { background: #fff; border: 1px solid #e2e8f0; border-radius: 999px; padding: 1px 8px; }
        .ma-br-list span.me { background: #fef3c7; border-color: #fcd34d; color: #92400e; font-weight: 700; }
        .ma-comp-br { margin-top: 2px; font-size: 11px; font-weight: 700; color: #0f766e; background: #f0fdfa; border: 1px solid #99f6e4; border-radius: 8px; padding: 3px 6px; text-align: center; }
        .ma-comp-brs:empty { display: none; }
        .ma-comp-brs { margin-top: 6px; }
        .ma-comp-brs-t { font-size: 12px; font-weight: 700; color: #0f172a; margin-bottom: 4px; }
        .ma-shape-row { flex-wrap: wrap; }
        .ma-shape-btn { flex: 1; border: 1px dashed #cbd5e1; background: #fff; color: #64748b; border-radius: 10px; padding: 7px 8px; font-size: 12.5px; font-weight: 700; cursor: pointer; }
        .ma-shape-btn.on { border-style: solid; border-color: #a78bfa; background: #f5f3ff; color: #5b21b6; }
        .ma-res-sec { font-size: 12.5px; font-weight: 700; color: #92400e; margin-top: 2px; }
        .ma-star-all { background: #fef3c7; color: #92400e; border: 1px solid #fcd34d; }
        .ma-star-btn { flex-shrink: 0; width: 46px; height: 42px; border-radius: 12px; border: 2px dashed #fcd34d; background: #fffbeb; font-size: 20px; cursor: pointer; color: #b45309; }
        .ma-star-btn.on { border-style: solid; background: #fef3c7; }
        .ma-res-meta { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; font-size: 12px; margin-top: 3px; color: #334155; }
        /* Category picker */
        .ma-cat-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
        .ma-cat-g { border: 1px solid rgba(0,0,0,.06); border-radius: 14px; padding: 10px 4px; display: flex; flex-direction: column; align-items: center; gap: 2px; cursor: pointer; line-height: 1.2; text-align: center; }
        .ma-cat-g .e { font-size: 28px; }
        .ma-cat-g .t { font-size: 12.5px; font-weight: 700; }
        .ma-cat-g .n { font-size: 10.5px; opacity: .75; }
        .ma-cat-g:active, .ma-cat-i:active { transform: scale(.96); }
        .ma-cat-items { display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px; }
        .ma-cat-i { display: flex; justify-content: space-between; align-items: center; gap: 6px; padding: 11px 12px; border-radius: 12px; border: 1px solid rgba(0,0,0,.08);
            background: var(--bg); color: #1e293b; font-size: 14px; font-weight: 600; cursor: pointer; text-align: left; }
        .ma-cat-i small { color: var(--c); font-weight: 700; font-size: 12px; }
        .ma-cat-i.zero { opacity: .5; }
        .ma-cat-i.on { border: 2px solid var(--c); }
        /* Image search button (stock pages) */
        .ma-img-btn { flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; border-radius: 10px;
            background: #eff6ff; border: 1px solid #bfdbfe; font-size: 16px; cursor: pointer; position: relative; z-index: 2; vertical-align: middle; }
        .ma-img-btn:active { transform: scale(.92); }
        #ma-alarm .ma-img-btn { width: 30px; height: 30px; background: rgba(255,255,255,.2); border-color: rgba(255,255,255,.35); float: right; }
        /* Cart sheet */
        .ma-cart-card { border: 1px solid #e2e8f0; border-radius: 14px; padding: 10px; display: flex; flex-direction: column; gap: 8px; background: #fff; }
        .ma-cart-top { display: flex; gap: 10px; align-items: flex-start; }
        .ma-cart-top img, .ma-cart-noimg { width: 72px; height: 72px; border-radius: 10px; object-fit: cover; background: #f1f5f9; flex-shrink: 0; display: flex; align-items: center; justify-content: center; font-size: 26px; }
        .ma-cart-name { font-size: 14px; font-weight: 700; color: #0f172a; line-height: 1.3; }
        .ma-cart-meta { font-size: 11.5px; color: #64748b; }
        .ma-cart-prices { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 12.5px; color: #475569; margin-top: 4px; }
        .ma-cart-variants { display: flex; flex-direction: column; gap: 4px; }
        .ma-cart-variant { display: flex; justify-content: space-between; gap: 8px; align-items: center; border: 1px solid #fcd34d; background: #fffbeb; color: #78350f;
            border-radius: 10px; padding: 7px 10px; font-size: 12.5px; cursor: pointer; text-align: left; }
        .ma-cart-variant .r { font-size: 11px; color: #92400e; white-space: nowrap; }
        .ma-cart-variant.out { border-color: #e2e8f0; background: #f8fafc; color: #64748b; }
        .ma-cart-variant.out .r { color: #94a3b8; }
        .ma-cart-variant.on { border: 2px solid #16a34a; background: #f0fdf4; color: #14532d; }
        .ma-cart-actions { display: flex; align-items: center; gap: 8px; }
        .ma-qty { display: flex; align-items: center; border: 1px solid #cbd5e1; border-radius: 10px; overflow: hidden; }
        .ma-qty button { width: 32px; height: 32px; border: none; background: #f1f5f9; font-size: 18px; font-weight: 700; cursor: pointer; color: #334155; }
        .ma-qty span { min-width: 32px; text-align: center; font-weight: 700; }
        .ma-cart-icon { width: 34px; height: 34px; border: none; border-radius: 10px; background: #f1f5f9; cursor: pointer; font-size: 15px; }
        .ma-cart-total { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 6px; padding: 10px 12px; border-radius: 12px; background: #0f172a; color: #fff; font-size: 14px; }
        .ma-cart-total b { font-size: 16px; }
        .ma-variant-row { display: flex; justify-content: space-between; gap: 8px; padding: 8px 10px; border-radius: 10px; background: #f8fafc; font-size: 13px; }
        .ma-variant-row.here { background: #fffbeb; border: 1px solid #fcd34d; }

        /* Alarm banner */
        #ma-alarm { position: fixed; left: 8px; right: 8px; top: 8px; z-index: 10000001; max-width: 520px; margin: 0 auto; background: #4c1d95; color: #fff; border-radius: 18px;
            box-shadow: 0 16px 40px rgba(76,29,149,.45); padding: 14px 16px; display: none; flex-direction: column; gap: 8px; animation: maShake .5s ease-in-out 0s 3; }
        @keyframes maShake { 0%,100% { transform: translateX(0); } 25% { transform: translateX(-6px); } 75% { transform: translateX(6px); } }
        #ma-alarm .t { font-size: 17px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
        #ma-alarm .item { background: rgba(255,255,255,.12); border-radius: 12px; padding: 8px 10px; font-size: 13.5px; }
        #ma-alarm .item b { font-weight: 700; }
        #ma-alarm .item small { opacity: .85; display: block; font-size: 12px; }

        /* Sound unlock bar */
        #ma-unlock { position: fixed; left: 50%; transform: translateX(-50%); bottom: calc(64px + env(safe-area-inset-bottom, 0px)); z-index: 10000000; background: #dc2626; color: #fff; border: none; border-radius: 999px;
            padding: 12px 20px; font-size: 14.5px; font-weight: 700; box-shadow: 0 8px 24px rgba(220,38,38,.45); cursor: pointer; display: none; animation: maBlink 1.2s ease-in-out infinite; white-space: nowrap; }
        #ma-unlock.ok { background: #16a34a; box-shadow: 0 8px 24px rgba(22,163,74,.35); animation: none; }
        @keyframes maBlink { 50% { opacity: .55; } }

        /* Portal summary */
        #ma-portal-summary { margin: 0 0 10px; padding: 10px 12px; border-radius: 12px; background: #f5f3ff; border: 1.5px solid #c4b5fd; color: #4c1d95; font-size: 13px; display: flex; flex-direction: column; gap: 6px; }
        #ma-portal-summary .big { font-size: 15px; font-weight: 700; }
        #ma-portal-summary button { background: #7c3aed; color: #fff; border: none; border-radius: 10px; padding: 9px 12px; font-size: 13.5px; font-weight: 700; cursor: pointer; }
        .ma-wait { display: inline-block; margin-left: 6px; padding: 1px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; background: #ede9fe; color: #5b21b6; }
        .ma-wait.late { background: #fee2e2; color: #b91c1c; }
        article.ma-late { border-color: #ef4444 !important; box-shadow: 0 0 0 2px #fecaca; }

        /* ---- V64 readability pass: bigger text, 44px tap targets, one meaning per color ---- */
        .ma-sheet { gap: 12px; color: #0f172a; font-size: 15px; }
        .ma-sheet-title { font-size: 18px; }
        .ma-x { width: 40px; height: 40px; font-size: 16px; }
        .ma-btn { min-height: 44px; font-size: 15px; border-radius: 14px; }
        .ma-input { min-height: 46px; font-size: 16px; border-radius: 14px; }
        .ma-input:focus { border-color: #2563eb; box-shadow: 0 0 0 3px #dbeafe; }
        .ma-primary { background: #2563eb; color: #fff; }
        .ma-ghost { background: #f1f5f9; color: #334155; }
        .ma-ai { background: #7c3aed; color: #fff; }
        .ma-danger { background: #fee2e2; color: #b91c1c; }
        .ma-bento-btn { font-size: 14px; min-height: 56px; box-shadow: none; }
        .ma-bento-btn small { font-size: 11.5px; }
        .ma-cart-btn { min-height: 46px; font-size: 15px; }
        .ma-cart-add { background: #eff6ff; color: #1d4ed8; border: 2px dashed #93c5fd; }
        .ma-star-btn { height: 46px; }
        .ma-comp { font-size: 12.5px; flex-basis: 148px; }
        .ma-comp .h { color: #166534; } .ma-comp .o { color: #92400e; }
        .ma-comp-name { font-size: 13px; }
        .ma-wiz-step { font-size: 14px; color: #334155; }
        .ma-wiz-opt { font-size: 15px; min-height: 60px; background: #fff; border: 1.5px solid #e2e8f0; }
        .ma-wiz-opt small { font-size: 12px; }
        .ma-res { padding: 10px; border-radius: 14px; }
        .ma-res-name { font-size: 15px; }
        .ma-res-meta { font-size: 13px; }
        .ma-res-meta b { color: #dc2626; font-size: 15px; }
        .ma-res-act, .ma-res-star { width: 44px; height: 44px; }
        .ma-res-sec { font-size: 14px; }
        .ma-body > * { flex-shrink: 0; }
        .ma-star-jump { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0 2px; }
        .ma-star-jump .ma-chip { cursor: pointer; border: 1.5px solid transparent; min-height: 34px; }
        .ma-star-jump .ma-chip.on { background: #1d4ed8; color: #fff; border-color: #1d4ed8; }
        .ma-br-list { font-size: 13px; }
        .ma-br-list span.me { background: #dcfce7; border-color: #86efac; color: #166534; }
        .ma-shape-btn { min-height: 42px; font-size: 13.5px; flex: 1 1 30%; }
        .ma-cat-g .t { font-size: 13.5px; } .ma-cat-g .n { font-size: 11.5px; }
        .ma-cat-i { font-size: 15px; min-height: 48px; }
        .ma-cart-name { font-size: 15px; } .ma-cart-meta { font-size: 12.5px; } .ma-cart-prices { font-size: 13.5px; }
        .ma-cart-variant { font-size: 13.5px; min-height: 44px; border-color: #86efac; background: #f0fdf4; color: #14532d; }
        .ma-cart-variant .r { font-size: 12px; color: #166534; }
        .ma-cart-variant.on { border: 2px solid #2563eb; background: #eff6ff; color: #1e3a8a; }
        .ma-qty button { width: 44px; height: 44px; }
        .ma-cart-icon { width: 44px; height: 44px; font-size: 17px; }
        .ma-variant-row { font-size: 14px; padding: 10px 12px; }
        .ma-variant-row.here { background: #f0fdf4; border: 1px solid #86efac; }
        .ma-switch { font-size: 15px; min-height: 48px; }
        .ma-toast { font-size: 14.5px; }
        #ma-unlock { bottom: calc(76px + env(safe-area-inset-bottom, 0px)); }
        .ma-legend { display: flex; flex-wrap: wrap; gap: 6px; font-size: 12px; }
        /* ➕ cart button on the site's product card */
        .ma-card-cart { position: relative; z-index: 2; align-self: flex-start; margin-top: 4px; border: 1.5px solid #93c5fd; background: #eff6ff; color: #1d4ed8; border-radius: 10px; padding: 6px 12px; min-height: 36px; font-size: 13.5px; font-weight: 700; cursor: pointer; }
        .ma-cart-top { cursor: pointer; border-radius: 12px; }
        .ma-cart-top:active { background: #f1f5f9; }
        .ma-cart-open { display: inline-block; font-size: 12.5px; font-weight: 700; color: #1d4ed8; white-space: nowrap; }
        .ma-card-cart.on { background: #dcfce7; border-color: #86efac; color: #15803d; }
        .ma-fab.on .l { color: #15803d; font-weight: 700; }
        /* 💬 needs list */
        .ma-need-all { background: #eef2ff; color: #3730a3; border: 1px solid #c7d2fe; }
        .ma-need { border: 1px solid #e2e8f0; border-radius: 16px; padding: 10px; background: #f8fafc; display: flex; flex-direction: column; gap: 6px; }
        .ma-need-head { display: flex; align-items: center; gap: 4px; }
        .ma-need-say { flex: 1; font-size: 15px; font-weight: 700; color: #0f172a; }
        .ma-need-why { font-size: 13px; color: #475569; }
        .ma-need-miss { font-size: 13px; color: #b45309; padding: 4px 2px; }
        .ma-need-hints { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
        .ma-need-hints .ma-chip { cursor: pointer; border: 0; min-height: 32px; }
        .ma-need-pick { display: flex; align-items: center; gap: 6px; font-size: 14px; border: 1px solid #e2e8f0; border-radius: 12px; padding: 4px 4px 4px 10px; background: #fff; }
        .ma-need-pick span { flex: 1; min-width: 0; }
        .ma-need-opt { display: flex; align-items: center; gap: 8px; text-align: left; width: 100%; min-height: 48px; padding: 8px 12px; border-radius: 14px; border: 1.5px solid #e2e8f0; background: #fff; font-size: 15px; font-weight: 600; color: #0f172a; cursor: pointer; }
        .ma-need-opt small { margin-left: auto; color: #64748b; font-weight: 500; }
        .ma-need-opt.on { border-color: #86efac; background: #f0fdf4; }
        /* 🔁 price ladder (comparables) */
        .ma-lad { display: flex; gap: 8px; align-items: center; border: 1px solid #e2e8f0; border-radius: 14px; padding: 6px 6px 6px 8px; background: #fff; cursor: pointer; margin-top: 6px; }
        .ma-lad:active { background: #f8fafc; transform: scale(.99); }
        .ma-lad img, .ma-lad .ma-noimg { width: 48px; height: 48px; border-radius: 10px; object-fit: contain; background: #f8fafc; flex-shrink: 0; font-size: 20px; }
        .ma-lad-mid { flex: 1; min-width: 0; }
        .ma-lad-name { font-size: 14px; font-weight: 600; color: #0f172a; line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
        .ma-lad .ma-res-act { width: 40px; height: 40px; font-size: 17px; }
        .ma-lad-diff { font-weight: 700; font-size: 12.5px; }
        .ma-lad-diff.down { color: #15803d; } .ma-lad-diff.up { color: #b45309; }
        .ma-lad-sec { font-size: 13.5px; font-weight: 700; margin-top: 8px; }
        .ma-lad-sec.down { color: #15803d; } .ma-lad-sec.up { color: #b45309; }
        .ma-lad-here { margin-top: 8px; padding: 8px 12px; border-radius: 12px; background: #eff6ff; border: 1.5px solid #93c5fd; color: #1e3a8a; font-size: 14px; font-weight: 700; text-align: center; }
        .ma-lad + .ma-br-row { margin: 4px 0 0 56px; }
        /* ⋯ more sheet */
        .ma-more-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
        .ma-more-btn { border: 1.5px solid #e2e8f0; background: #fff; border-radius: 16px; min-height: 84px; padding: 8px 4px; display: flex; flex-direction: column; align-items: center; justify-content: center;
            gap: 3px; cursor: pointer; font-size: 14px; font-weight: 600; color: #0f172a; position: relative; text-align: center; line-height: 1.25; }
        .ma-more-btn .i { font-size: 26px; }
        .ma-more-btn small { font-size: 11.5px; font-weight: 500; color: #64748b; }
        .ma-more-btn.on { border-color: #86efac; background: #f0fdf4; }
        .ma-more-btn.warn { border-color: #fca5a5; background: #fef2f2; }
        .ma-more-btn:active { transform: scale(.96); }
        /* 🔍 search sheet */
        .ma-sbar { display: flex; gap: 8px; position: sticky; top: 0; background: #fff; z-index: 1; padding-bottom: 2px; }
        .ma-shint { font-size: 13px; color: #64748b; }
        .ma-srow { display: flex; gap: 10px; align-items: center; border: 1px solid #e2e8f0; border-radius: 14px; padding: 8px 10px; background: #fff; cursor: pointer; text-align: left; width: 100%; }
        .ma-srow:active { background: #f8fafc; }
        .ma-srow img, .ma-srow .ma-noimg { width: 56px; height: 56px; border-radius: 10px; object-fit: contain; background: #f8fafc; flex-shrink: 0; }
        .ma-srow .n { font-size: 15px; font-weight: 600; color: #0f172a; line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
        .ma-srow .m { font-size: 12px; color: #64748b; }
        .ma-srow .p { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-top: 2px; }
        .ma-srow .p b { color: #dc2626; font-size: 15.5px; }
        .ma-srow.out .n { color: #64748b; }
        /* 🕒 waiting customers */
        .ma-wait-card { border: 1.5px solid #e2e8f0; border-radius: 16px; padding: 12px; background: #fff; display: flex; flex-direction: column; gap: 6px; }
        .ma-wait-card.due { border-color: #fcd34d; background: #fffbeb; }
        .ma-wait-card.news { border-color: #86efac; background: #f0fdf4; }
        .ma-wait-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
        .ma-wait-head b { font-size: 16px; color: #0f172a; }
        .ma-wait-head small { font-size: 12.5px; color: #64748b; white-space: nowrap; }
        .ma-wait-card.due .ma-wait-head small { color: #92400e; font-weight: 700; }
        .ma-wait-card.news .ma-wait-head small { color: #166534; font-weight: 700; }
        .ma-wait-note { font-size: 13.5px; color: #475569; }
        .ma-wait-item { display: flex; justify-content: space-between; gap: 8px; font-size: 13.5px; padding: 6px 8px; border-radius: 10px; background: rgba(255,255,255,.7); border: 1px solid #f1f5f9; cursor: pointer; }
        .ma-wait-item .r { white-space: nowrap; font-weight: 600; }
        .ma-wait-acts { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
        .ma-wait-acts .ma-btn { min-height: 40px; font-size: 13.5px; padding: 6px; }
        .ma-form { display: flex; flex-direction: column; gap: 8px; }
        .ma-form label { font-size: 13.5px; font-weight: 600; color: #334155; }
        .ma-err { font-size: 13px; color: #b91c1c; }
        `;
        document.head.appendChild(st);
    }

    // =====================================================================
    // 4. TOAST / SHEET helpers
    // =====================================================================
    function showToast(message, icon = '✨') {
        let c = document.getElementById('ma-toasts');
        if (!c) { c = document.createElement('div'); c.id = 'ma-toasts'; c.className = 'ma-ui'; document.body.appendChild(c); }
        const t = document.createElement('div');
        t.className = 'ma-toast';
        t.innerHTML = `<span style="font-size:18px;">${icon}</span><span>${esc(message)}</span>`;
        c.appendChild(t);
        setTimeout(() => { t.style.transition = 'all .25s'; t.style.opacity = '0'; setTimeout(() => t.remove(), 260); }, 2600);
    }

    // สร้าง bottom sheet ทั่วไป: คืน {overlay, body, open, close}
    function makeSheet(id, title, maxWidth) {
        let ov = document.getElementById(id);
        if (!ov) {
            ov = document.createElement('div');
            ov.id = id;
            ov.className = 'ma-ui ma-overlay';
            ov.innerHTML = `<div class="ma-sheet" ${maxWidth ? `style="max-width:${maxWidth}px"` : ''}>
                <div class="ma-handle"></div>
                <div class="ma-sheet-head"><span class="ma-sheet-title"></span><button class="ma-x" title="ปิด (Esc)">✕</button></div>
                <div class="ma-body ma-scroll" style="display:flex;flex-direction:column;gap:10px;padding-right:4px;"></div></div>`;
            ov.addEventListener('click', e => { if (e.target === ov) ov.style.display = 'none'; });
            ov.querySelector('.ma-x').onclick = () => { ov.style.display = 'none'; };
            document.body.appendChild(ov);
        }
        ov.querySelector('.ma-sheet-title').innerHTML = title;
        const body = ov.querySelector('.ma-body');
        return { overlay: ov, body, open: () => { if (ov.nextSibling) document.body.appendChild(ov); ov.style.display = 'flex'; }, close: () => { ov.style.display = 'none'; } };
    }

    document.addEventListener('keydown', e => {
        if (e.key === 'Escape') document.querySelectorAll('.ma-overlay').forEach(m => { m.style.display = 'none'; });
    });

    // =====================================================================
    // 5. SOUND / WAKE LOCK / NOTIFICATION
    // =====================================================================
    let audioCtx = null;
    let wakeLock = null;

    function audioReady() { return !!audioCtx && audioCtx.state === 'running'; }

    async function unlockAudio() {
        try {
            if (navigator.audioSession) { try { navigator.audioSession.type = 'playback'; } catch (e) { } } // iOS 17+: ดังทะลุสวิตช์ปิดเสียง
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return false;
            if (!audioCtx) audioCtx = new AC();
            if (audioCtx.state !== 'running') await audioCtx.resume();
            beep(0.15, 880);
        } catch (e) { /* ignore */ }
        if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
            try { Notification.requestPermission(); } catch (e) { }
        }
        if (CFG.wake) requestWake();
        updateUnlockBar();
        return audioReady();
    }

    function beep(dur, freq) {
        if (!audioReady()) return;
        const t = audioCtx.currentTime;
        const o = audioCtx.createOscillator();
        const g = audioCtx.createGain();
        o.type = 'square'; o.frequency.value = freq;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.6, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        o.connect(g).connect(audioCtx.destination);
        o.start(t); o.stop(t + dur + 0.02);
    }

    // ไซเรนสองโทน ~1.6 วินาที ดังสุด
    function sirenBurst() {
        if (!audioReady()) return;
        const t0 = audioCtx.currentTime;
        const comp = audioCtx.createDynamicsCompressor();
        comp.connect(audioCtx.destination);
        const g = audioCtx.createGain();
        g.gain.value = 1.0;
        g.connect(comp);
        for (let i = 0; i < 8; i++) {
            const o = audioCtx.createOscillator();
            o.type = 'square';
            o.frequency.value = i % 2 ? 660 : 990;
            const st = t0 + i * 0.2;
            o.connect(g);
            o.start(st); o.stop(st + 0.18);
        }
    }

    async function requestWake() {
        if (!CFG.wake || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
        try {
            if (wakeLock && !wakeLock.released) return;
            wakeLock = await navigator.wakeLock.request('screen');
        } catch (e) { /* ปฏิเสธ = ข้าม */ }
    }
    function releaseWake() { try { if (wakeLock) wakeLock.release(); } catch (e) { } wakeLock = null; }

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            if (audioCtx && audioCtx.state !== 'running') audioCtx.resume().catch(() => { }).finally(updateUnlockBar);
            requestWake();
            pollTick();
        }
    });
    // แตะตรงไหนก็ได้ = ปลดล็อกเสียงด้วย
    ['pointerdown', 'touchend', 'keydown'].forEach(ev => document.addEventListener(ev, () => { if (CFG.sound && !audioReady()) unlockAudio(); }, { capture: true, passive: true }));

    function updateUnlockBar() {
        let b = document.getElementById('ma-unlock');
        if (!b) {
            b = document.createElement('button');
            b.id = 'ma-unlock';
            b.className = 'ma-ui';
            b.onclick = async e => { stopEvt(e); if (audioReady()) { b.style.display = 'none'; return; } await unlockAudio(); };
            document.body.appendChild(b);
        }
        if (!CFG.sound) { b.style.display = 'none'; return; }
        if (audioReady()) {
            b.className = 'ma-ui ok';
            b.textContent = '🔔 เปิดเสียงเตือนแล้ว';
            b.style.display = 'block';
            clearTimeout(b._t);
            b._t = setTimeout(() => { if (audioReady()) b.style.display = 'none'; }, 2500);
        } else {
            b.className = 'ma-ui';
            b.textContent = '🔕 แตะเพื่อเปิดเสียงเตือนเช็คของ';
            b.style.display = 'block';
        }
        syncDock();
    }

    function systemNotify(asks) {
        const title = `📦 มีคนขอให้เช็คของ (${asks.length})`;
        const text = asks.slice(0, 3).map(a => `${a.product_name || a.code} ×${a.asked_qty || 1} — ${a.asker_name || ''}`).join('\n');
        const onclick = () => { try { window.focus(); } catch (e) { } if (!IS_STOCK) window.open(PORTAL_URL, '_blank'); };
        // 1) Notification ของ browser (คอมพิวเตอร์) — Android Chromium จะ throw "Illegal constructor"
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
            try { const n = new Notification(title, { body: text, requireInteraction: true, tag: 'ma-stock-ask' }); n.onclick = onclick; return true; } catch (e) { }
        }
        // 2) แจ้งเตือนผ่าน extension (Tampermonkey)
        try {
            const gmN = (typeof GM !== 'undefined' && GM && GM.notification) || (typeof GM_notification === 'function' && GM_notification);
            if (gmN) { gmN({ title, text, timeout: 0, onclick }); return true; }
        } catch (e) { }
        return false; // เหลือแค่เสียง + แถบในหน้า
    }

    // ---- Alarm controller ----
    const ALARM = { active: false, ids: new Set(), timer: null, started: 0 };

    function startAlarm(newAsks) {
        newAsks.forEach(a => ALARM.ids.add(a.id));
        showAlarmBanner(newAsks);
        systemNotify(newAsks);
        if (navigator.vibrate) { try { navigator.vibrate([500, 200, 500, 200, 800]); } catch (e) { } }
        if (!CFG.sound) return;
        ALARM.started = Date.now();
        if (ALARM.active) return;
        ALARM.active = true;
        const loop = () => {
            if (!ALARM.active) return;
            if (Date.now() - ALARM.started > ALARM_MAX_MS) { stopAlarm(false); return; }
            sirenBurst();
            if (navigator.vibrate) { try { navigator.vibrate([400, 150, 400]); } catch (e) { } }
            ALARM.timer = setTimeout(loop, ALARM_REPEAT_MS);
        };
        loop();
    }

    function stopAlarm(hideBanner = true) {
        ALARM.active = false;
        clearTimeout(ALARM.timer);
        if (navigator.vibrate) { try { navigator.vibrate(0); } catch (e) { } }
        if (hideBanner) { ALARM.ids.clear(); const b = document.getElementById('ma-alarm'); if (b) b.style.display = 'none'; }
    }

    function showAlarmBanner(asks) {
        let b = document.getElementById('ma-alarm');
        if (!b) {
            b = document.createElement('div');
            b.id = 'ma-alarm';
            b.className = 'ma-ui';
            document.body.appendChild(b);
        }
        const items = asks.slice(0, 4).map(a => `<div class="item"><b>${esc(a.product_name || '')}</b> ×${esc(a.asked_qty || 1)}
            <small>${esc(a.code)} · ถามโดย ${esc(a.asker_name || '-')} · ทีม ${esc(a.asker_team || '-')}</small></div>`).join('');
        b.innerHTML = `<div class="t">🚨 มีคนขอให้เช็คของ${asks.length > 1 ? ` (${asks.length})` : ''}</div>${items}
            <div class="ma-row">
              <button class="ma-btn" data-act="go" style="flex:2;background:#fff;color:#4c1d95;">${IS_STOCK ? '👀 ดูคำขอ' : '➡️ ไปตอบที่ portal'}</button>
              <button class="ma-btn" data-act="mute" style="flex:1;background:rgba(255,255,255,.18);color:#fff;">🔕 ปิด</button>
            </div>`;
        b.querySelector('[data-act=go]').onclick = e => {
            stopEvt(e); stopAlarm();
            if (IS_STOCK) { if (location.pathname !== '/portal') location.href = '/portal'; else safePortalReload(); }
            else window.open(PORTAL_URL, '_blank');
        };
        b.querySelector('[data-act=mute]').onclick = e => { stopEvt(e); stopAlarm(); };
        b.querySelectorAll('.item').forEach((el, i) => {
            if (!asks[i] || !asks[i].product_name) return;
            el.prepend(makeImgBtn(asks[i].product_name));
            el.prepend(makeCopyBtn(asks[i].product_name, asks[i].code));
        });
        b.style.display = 'flex';
    }

    // =====================================================================
    // 6. PORTAL POLLING (leader tab only, ใช้ GM storage ข้ามโดเมน)
    // =====================================================================
    const POLL = { lastAt: 0, state: 'idle', pending: [], busy: false, isLeader: false };

    // ดึงทุกสตริงใน self.__next_f.push([1,"..."]) แล้วหา "asks":[ ... ]
    function parseAsksFromHtml(html) {
        const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
        let flight = '', m;
        while ((m = re.exec(html))) { try { flight += JSON.parse(m[1]); } catch (e) { } }
        if (!flight) return null;
        const byId = new Map();
        let idx = 0;
        while ((idx = flight.indexOf('"asks":[', idx)) !== -1) {
            const start = idx + 7;
            let depth = 0, inStr = false, escp = false, end = -1;
            for (let i = start; i < flight.length; i++) {
                const ch = flight[i];
                if (inStr) { if (escp) escp = false; else if (ch === '\\') escp = true; else if (ch === '"') inStr = false; continue; }
                if (ch === '"') inStr = true;
                else if (ch === '[') depth++;
                else if (ch === ']') { depth--; if (depth === 0) { end = i; break; } }
            }
            if (end === -1) break;
            try {
                const arr = JSON.parse(flight.slice(start, end + 1));
                arr.forEach(a => { if (a && a.id) byId.set(a.id, a); });
            } catch (e) { }
            idx = end;
        }
        return [...byId.values()];
    }

    async function fetchPortal() {
        let html, finalUrl;
        if (IS_STOCK) {
            const r = await pageFetch('/portal', { cache: 'no-store', credentials: 'include' });
            html = await r.text(); finalUrl = r.url;
        } else {
            const r = await gmRequest({ url: PORTAL_URL });
            html = r.responseText || ''; finalUrl = r.finalUrl || '';
        }
        if (/\/login/.test(finalUrl) || /next=%2Fportal/.test(html.slice(0, 5000)) && !/"asks":/.test(html)) return { login: false };
        const asks = parseAsksFromHtml(html);
        if (asks === null) return { login: false };
        return { login: true, asks };
    }

    async function claimLeader() {
        const now = Date.now();
        const L = await sGet('ma_leader', null);
        if (!L || L.id === TAB_ID || now - L.ts > LEADER_STALE_MS) {
            await sSet('ma_leader', { id: TAB_ID, ts: now, host: HOST });
            // อ่านซ้ำกันชนกัน 2 แท็บพร้อมกัน
            await sleep(150);
            const L2 = await sGet('ma_leader', null);
            return !!L2 && L2.id === TAB_ID;
        }
        return false;
    }

    async function pollTick() {
        if (POLL.busy || document.visibilityState !== 'visible') return;
        POLL.busy = true;
        try {
            POLL.isLeader = await claimLeader();
            if (!POLL.isLeader) {
                // ไม่ใช่ผู้นำ: แค่อ่าน snapshot ล่าสุดไว้โชว์ badge
                const snap = await sGet('ma_snapshot', null);
                if (snap) { POLL.pending = snap.pending || []; POLL.state = snap.state || 'ok'; POLL.lastAt = snap.at || 0; }
                // ถ้าผู้นำเลิกเตือนแล้ว และคำขอที่ดังอยู่หายไปจาก pending ก็หยุด
                if (ALARM.ids.size && !POLL.pending.some(a => ALARM.ids.has(a.id))) stopAlarm();
                syncDock(); renderPortalExtras();
                return;
            }
            const res = await fetchPortal();
            POLL.lastAt = Date.now();
            if (!res.login) {
                POLL.state = 'nologin';
                await sSet('ma_snapshot', { at: POLL.lastAt, state: 'nologin', pending: POLL.pending });
                syncDock();
                return;
            }
            POLL.state = 'ok';
            const pending = res.asks.filter(a => a.status === 'pending');
            POLL.pending = pending;

            const seen = await sGet('ma_seen', {});
            const firstRun = Object.keys(seen).length === 0 && !(await sGet('ma_seen_init', false));
            const fresh = [];
            pending.forEach(a => {
                if (!seen[a.id]) {
                    seen[a.id] = Date.now();
                    const age = Date.now() - new Date(a.asked_at).getTime();
                    if (!firstRun || age < NEW_ASK_MAX_AGE_MS) fresh.push(a);
                }
            });
            // ล้าง id ที่เก่ากว่า 3 วัน
            const cutoff = Date.now() - 3 * 864e5;
            Object.keys(seen).forEach(k => { if (seen[k] < cutoff) delete seen[k]; });
            await sSet('ma_seen', seen);
            if (firstRun) await sSet('ma_seen_init', true);
            await sSet('ma_snapshot', { at: POLL.lastAt, state: 'ok', pending });

            if (fresh.length) startAlarm(fresh);
            // หยุดเสียงเมื่อคำขอที่ดังอยู่ถูกตอบแล้ว
            if (ALARM.ids.size && !pending.some(a => ALARM.ids.has(a.id))) stopAlarm();
        } catch (e) {
            POLL.state = 'error';
        } finally {
            POLL.busy = false;
            syncDock();
            renderPortalExtras();
        }
    }

    // =====================================================================
    // 7. PORTAL PAGE EXTRAS (stock.musicarms.net/portal)
    // =====================================================================
    function portalInputsDirty() {
        return [...document.querySelectorAll('section[aria-label="เช็คของสาขา"] input')].some(i => i.value);
    }
    function safePortalReload() {
        if (portalInputsDirty() && !confirm('มีช่องที่กรอกค้างอยู่ รีเฟรชแล้วจะหาย ต้องการรีเฟรชไหม?')) return;
        location.reload();
    }

    function renderPortalExtras() {
        if (!IS_STOCK || location.pathname !== '/portal') return;
        const sec = document.querySelector('section[aria-label="เช็คของสาขา"]');
        const articles = [...document.querySelectorAll('section[aria-label="เช็คของสาขา"] article')];
        const domCodes = new Set();
        const byCode = new Map(POLL.pending.map(a => [a.code, a]));
        articles.forEach(art => {
            const inp = art.querySelector('input[aria-label^="จำนวนที่พบ "]');
            const code = inp ? inp.getAttribute('aria-label').replace('จำนวนที่พบ ', '').trim() : null;
            if (!code) return;
            domCodes.add(code);
            const a = byCode.get(code);
            const timeEl = art.querySelector('[data-stock-ask-time]');
            if (!a || !timeEl) return;
            const mins = minutesSince(a.asked_at);
            let w = art.querySelector('.ma-wait');
            if (!w) { w = document.createElement('span'); w.className = 'ma-wait ma-ui'; timeEl.appendChild(w); }
            setText(w, `รอ ${fmtWait(mins)}`);
            const late = mins >= WAIT_RED_MIN;
            if (w.classList.contains('late') !== late) w.classList.toggle('late', late);
            if (art.classList.contains('ma-late') !== late) art.classList.toggle('ma-late', late);
        });

        const host = sec || document.querySelector('main') || document.body;
        let box = document.getElementById('ma-portal-summary');
        if (!box) {
            box = document.createElement('div');
            box.id = 'ma-portal-summary';
            box.className = 'ma-ui';
            if (sec) sec.parentElement.insertBefore(box, sec); else host.prepend(box);
        }
        const n = POLL.pending.length;
        const oldest = POLL.pending.reduce((m, a) => Math.max(m, minutesSince(a.asked_at)), 0);
        const missing = POLL.pending.filter(a => !domCodes.has(a.code)).length;
        const t = POLL.lastAt ? new Date(POLL.lastAt).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '-';
        let html = `<div class="big">📦 คำขอเช็คของค้าง ${n} ใบ${n ? ` · เก่าสุดรอ ${fmtWait(oldest)}` : ''}</div>
            <div>อัปเดตล่าสุด ${t} · เช็คอัตโนมัติทุก ${POLL_MS / 1000} วิ${POLL.state === 'nologin' ? ' · ⚠️ หลุดล็อกอิน' : ''}</div>`;
        if (missing > 0) html += `<button data-act="reload">🔄 มีคำขอใหม่ ${missing} ใบ ยังไม่แสดงในหน้า — แตะเพื่อโหลด</button>`;
        setHTML(box, html);
        const rb = box.querySelector('[data-act=reload]');
        if (rb) rb.onclick = e => { stopEvt(e); safePortalReload(); };
        if (sec && box.nextElementSibling !== sec) sec.parentElement.insertBefore(box, sec);
    }

    // =====================================================================
    // 8. SALES: product index (study/all) + fetchVariants server action
    // =====================================================================
    // IndexedDB on the page origin: big caches (product index ~2MB) that GM storage/localStorage can't hold
    const IDB = (() => {
        let dbp = null;
        const open = () => dbp || (dbp = new Promise((res, rej) => {
            const r = indexedDB.open('ma-sales-assistant', 1);
            r.onupgradeneeded = () => r.result.createObjectStore('kv');
            r.onsuccess = () => res(r.result);
            r.onerror = () => rej(r.error);
        }));
        const run = (mode, fn) => open().then(db => new Promise((res, rej) => {
            const t = db.transaction('kv', mode);
            const req = fn(t.objectStore('kv'));
            t.oncomplete = () => res(req.result);
            t.onerror = () => rej(t.error);
        }));
        return {
            get: k => run('readonly', st => st.get(k)).catch(() => undefined),
            set: (k, v) => run('readwrite', st => st.put(v, k)).catch(() => { }),
        };
    })();

    const STUDY_FIELDS = ['key', 'sku', 'name', 'category', 'brand', 'retail', 'platform', 'wholesale', 'img', 'link', 'salesQty', 'stock', 'lastBuyDate', 'variantCount'];
    const STUDY = { loaded: false, loading: null, refreshing: null, at: 0, bySku: new Map(), byName: new Map(), byKey: new Map() };

    function indexStudy(rows, at) {
        const bySku = new Map(), byName = new Map(), byKey = new Map();
        rows.forEach(r => {
            const p = {};
            STUDY_FIELDS.forEach((f, i) => { p[f] = r[i]; });
            if (p.sku) bySku.set(String(p.sku).trim(), p);
            if (p.name) byName.set(String(p.name).trim(), p);
            if (p.key) byKey.set(p.key, p);
        });
        Object.assign(STUDY, { bySku, byName, byKey, at, loaded: true });
        TIERS = null;
    }

    function refreshStudy() {
        if (STUDY.refreshing) return STUDY.refreshing;
        const req = IS_SALES
            ? pageFetch('/api/products/study/all', { credentials: 'include' }).then(r => r.json())
            : gmRequest({ url: 'https://sales.musicarms.net/api/products/study/all' }).then(r => JSON.parse(r.responseText));
        STUDY.refreshing = req
            .then(arr => {
                if (!Array.isArray(arr) || !arr.length) throw new Error('empty study');
                const rows = arr.map(p => STUDY_FIELDS.map(f => p[f] == null ? null : p[f]));
                const at = Date.now();
                indexStudy(rows, at);
                IDB.set('study', { at, rows });
            })
            .finally(() => { STUDY.refreshing = null; });
        return STUDY.refreshing;
    }

    // cached index first (instant), network refresh in the background when it is getting old
    function loadStudy() {
        if (STUDY.loaded) {
            if (Date.now() - STUDY.at > STUDY_FRESH_MS) refreshStudy().catch(() => { });
            return Promise.resolve();
        }
        if (STUDY.loading) return STUDY.loading;
        STUDY.loading = (async () => {
            const cached = await IDB.get('study');
            if (cached && Array.isArray(cached.rows) && Date.now() - cached.at < STUDY_MAX_AGE_MS) {
                indexStudy(cached.rows, cached.at);
                if (Date.now() - cached.at > STUDY_FRESH_MS) refreshStudy().catch(() => { });
                return;
            }
            await refreshStudy();
        })().catch(() => { }).finally(() => { STUDY.loading = null; });
        return STUDY.loading;
    }

    const ACTIONS = { ids: {}, scanning: null, fromDb: false };

    async function scanActionIds() {
        if (ACTIONS.scanning) return ACTIONS.scanning;
        ACTIONS.scanning = (async () => {
            const srcs = [...document.querySelectorAll('script[src*="/_next/"]')].map(s => s.src);
            const re = /createServerReference\)\("([0-9a-f]{40,})"[^)]{0,200}?"(\w+)"\)/g;
            const found = {};
            for (const src of srcs) {
                try {
                    const t = await (await fetch(src)).text();
                    let m;
                    while ((m = re.exec(t))) found[m[2]] = m[1];
                    if (found.fetchVariants) break;
                } catch (e) { }
            }
            Object.assign(ACTIONS.ids, found);
            if (found.fetchVariants) IDB.set('actions', { ...ACTIONS.ids });
        })().finally(() => { ACTIONS.scanning = null; });
        return ACTIONS.scanning;
    }

    // action IDs survive reloads (IDB); a stale ID after a site deploy is caught by the retry in callAction
    async function ensureAction(name) {
        if (ACTIONS.ids[name]) return;
        if (!ACTIONS.fromDb) {
            ACTIONS.fromDb = true;
            const c = await IDB.get('actions');
            if (c && typeof c === 'object') Object.assign(ACTIONS.ids, c);
            if (ACTIONS.ids[name]) return;
        }
        await scanActionIds();
    }

    async function callAction(name, args, retry = true) {
        await ensureAction(name);
        const id = ACTIONS.ids[name];
        if (!id) throw new Error('action not found: ' + name);
        const r = await pageFetch(location.pathname + location.search, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Accept': 'text/x-component', 'next-action': id, 'Content-Type': 'text/plain;charset=UTF-8' },
            body: JSON.stringify(args),
        });
        const text = await r.text();
        if (!r.ok || /Server action not found|Failed to find Server Action/i.test(text)) {
            if (retry) { if (ACTIONS.ids[name] === id) delete ACTIONS.ids[name]; await scanActionIds(); return callAction(name, args, false); }
            throw new Error('action failed ' + r.status);
        }
        const line = text.split('\n').find(l => l.startsWith('1:'));
        if (!line) throw new Error('bad payload');
        return JSON.parse(line.slice(2));
    }

    const VCACHE = new Map(); // key -> {at, variants}
    const VINFLIGHT = new Map();
    let vcacheLoad = null;
    function loadVCache() {
        if (!vcacheLoad) vcacheLoad = IDB.get('variants').then(list => {
            if (!Array.isArray(list)) return;
            const now = Date.now();
            list.forEach(([k, e]) => { if (e && now - e.at < VARIANT_STALE_MS && !VCACHE.has(k)) VCACHE.set(k, e); });
        });
        return vcacheLoad;
    }
    const saveVCache = debounce(() => {
        const list = [...VCACHE.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, VARIANT_CACHE_MAX);
        IDB.set('variants', list);
    }, 2000);

    function cachedVariants(key) {
        const c = VCACHE.get(key);
        return c && Date.now() - c.at < VARIANT_STALE_MS ? c : null;
    }

    async function getVariants(key, maxAge = VARIANT_TTL_MS) {
        const c = VCACHE.get(key);
        if (c && Date.now() - c.at < maxAge) return c.variants;
        if (VINFLIGHT.has(key)) return VINFLIGHT.get(key);
        const job = callAction('fetchVariants', [key]).then(res => {
            if (!res || res.loadFailed) throw new Error('loadFailed');
            const variants = res.variants || [];
            VCACHE.set(key, { at: Date.now(), variants });
            saveVCache();
            return variants;
        }).finally(() => VINFLIGHT.delete(key));
        VINFLIGHT.set(key, job);
        return job;
    }

    // ตัดคำที่ซ้ำกันทุกรุ่นย่อยออก (ระดับคำ ไม่ใช่ตัวอักษร)
    function variantLabels(variants) {
        const toks = variants.map(v => String(v.name || '').trim().split(/\s+/));
        if (toks.length < 2) return variants.map(v => v.name);
        let p = 0;
        const minLen = Math.min(...toks.map(t => t.length));
        while (p < minLen - 1 && toks.every(t => t[p].toLowerCase() === toks[0][p].toLowerCase())) p++;
        // ตัดคำท้ายที่ซ้ำกันทุกตัวด้วย เช่น "(เก้าอี้ LK236) 2pcs." แต่ต้องเหลืออย่างน้อย 1 คำ
        let s = 0;
        const last = (t, k) => t[t.length - 1 - k].toLowerCase();
        while (toks.every(t => t.length - p - s > 1) && toks.every(t => last(t, s) === last(toks[0], s))) s++;
        return toks.map((t, i) => t.slice(p, t.length - s).join(' ') || variants[i].name);
    }

    function branchQty(v, branch) {
        return (v.branches || []).filter(b => b.branch === branch).reduce((s, b) => s + (b.qty || 0), 0);
    }

    // =====================================================================
    // 9. SALES: product cards (chips, velocity, budget)
    // =====================================================================
    const QUEUE = { list: [], active: 0 };
    function enqueue(job) { QUEUE.list.push(job); pump(); }
    function pump() {
        while (QUEUE.active < VARIANT_CONCURRENCY && QUEUE.list.length) {
            const job = QUEUE.list.shift();
            QUEUE.active++;
            Promise.resolve().then(job).catch(() => { }).finally(() => { QUEUE.active--; pump(); });
        }
    }

    let io = null;
    function getIO() {
        if (io) return io;
        io = new IntersectionObserver(entries => {
            entries.forEach(en => {
                if (!en.isIntersecting) return;
                io.unobserve(en.target);
                const card = en.target;
                enqueue(() => loadCardVariants(card));
            });
        }, { rootMargin: '900px 0px' });
        return io;
    }

    function readCard(card) {
        const sku = (card.querySelector('.font-mono') || {}).textContent || '';
        const nameEl = card.querySelector('.line-clamp-2');
        const name = nameEl ? nameEl.textContent.trim() : '';
        const link = (card.querySelector('a[aria-label^="เปิดหน้าเว็บ"]') || {}).href || '';
        const m = card.textContent.match(/ปลีก\s*฿\s*([\d,]+)/);
        const price = m ? parseInt(m[1].replace(/,/g, ''), 10) : 0;
        const p = STUDY.bySku.get(sku.trim()) || STUDY.byName.get(name);
        return { sku: sku.trim(), name, link, price, product: p || null, nameEl };
    }

    function ensureChipRow(card) {
        let row = card.querySelector(':scope .ma-chips');
        if (row) return row;
        const info = readCard(card);
        if (!info.nameEl) return null;
        row = document.createElement('div');
        row.className = 'ma-chips ma-ui';
        row.innerHTML = '<span class="ma-chip ma-chip-load">🎨 กำลังโหลดสี…</span>';
        let after = info.nameEl;
        const next = info.nameEl.nextElementSibling;
        if (next && /ซื้อเข้าล่าสุด/.test(next.textContent)) after = next;
        after.insertAdjacentElement('afterend', row);
        ['click', 'pointerdown', 'mousedown', 'touchstart'].forEach(ev => row.addEventListener(ev, e => {
            if (ev === 'click') { stopEvt(e); onChipRowClick(card, e); } else e.stopPropagation();
        }));
        return row;
    }

    function onChipRowClick(card, e) {
        if (card.dataset.maRetry) {
            delete card.dataset.maRetry;
            const row = card.querySelector('.ma-chips');
            if (row) row.innerHTML = '<span class="ma-chip ma-chip-load">🎨 กำลังโหลดสี…</span>';
            enqueue(() => loadCardVariants(card));
            return;
        }
        openVariantSheet(readCard(card));
    }

    // price tier within the product's category: thirds of in-stock retail prices (needs >= 6 products)
    let TIERS = null;
    function tierCuts(category) {
        if (!STUDY.loaded) return null;
        if (!TIERS) {
            const by = new Map();
            STUDY.byKey.forEach(p => {
                if ((p.stock || 0) <= 0 || !(p.retail > 0)) return;
                const k = catNorm(p.category);
                if (!by.has(k)) by.set(k, []);
                by.get(k).push(p.retail);
            });
            TIERS = new Map();
            by.forEach((arr, k) => {
                if (arr.length < 6) return;
                arr.sort((a, b) => a - b);
                TIERS.set(k, [arr[Math.floor(arr.length / 3)], arr[Math.floor(arr.length * 2 / 3)]]);
            });
        }
        return TIERS.get(catNorm(category)) || null;
    }

    function tierChip(price, product) {
        const cuts = product && tierCuts(product.category);
        const v = price || (product && product.retail);
        if (!cuts || !v) return '';
        const [lo, hi] = cuts;
        const t = v < lo ? ['฿ ประหยัด', 'ma-chip-t1'] : v < hi ? ['฿฿ กลาง', 'ma-chip-t2'] : ['฿฿฿ พรีเมียม', 'ma-chip-t3'];
        return `<span class="ma-chip ${t[1]}" title="เทียบในหมวด ${esc(product.category)}: ต่ำกว่า ${baht(lo)} = ประหยัด · ${baht(lo)}–${baht(hi)} = กลาง">${t[0]}</span>`;
    }

    function velocityChip(card, product) {
        const t = card.textContent;
        if (/ขายดีมาก|ขายดี(?!มาก)/.test(t) && !/ไม่ขยับ/.test(t)) return '<span class="ma-chip ma-chip-hot">🔥 ขายดี</span>';
        if (/ไม่ขยับ/.test(t) && product && product.lastBuyDate) {
            const days = (Date.now() - new Date(product.lastBuyDate).getTime()) / 864e5;
            if (days > 180) return `<span class="ma-chip ma-chip-cold" title="ไม่มียอดขาย 30 วัน และซื้อเข้ามา ${Math.floor(days)} วันแล้ว">🧊 ค้างนาน ควรเชียร์</span>`;
        }
        return '';
    }

    function renderChips(card, variants) {
        const row = ensureChipRow(card);
        if (!row) return;
        const info = readCard(card);
        const labels = variantLabels(variants);
        const branch = CFG.branch;
        const here = [], other = [];
        variants.forEach((v, i) => {
            const q = branchQty(v, branch);
            if (q > 0) here.push({ label: labels[i], q });
            else if ((v.stock || 0) > 0) other.push({ label: labels[i], q: v.stock });
        });
        here.sort((a, b) => b.q - a.q);
        let html = tierChip(info.price, info.product) + velocityChip(card, info.product);
        // green = in my branch, amber = only at other branches, gray = sold out everywhere
        if (variants.length <= 1) {
            const q = variants[0] ? branchQty(variants[0], branch) : 0;
            html += q > 0 ? `<span class="ma-chip ma-chip-here">✅ มีในสาขา ×${q}</span>`
                : (variants[0] && variants[0].stock > 0 ? '<span class="ma-chip ma-chip-other">🏬 มีสาขาอื่น</span>' : '<span class="ma-chip ma-chip-none">หมดทุกสาขา</span>');
        } else if (here.length) {
            here.slice(0, 4).forEach(h => { html += `<span class="ma-chip ma-chip-here" title="${esc(h.label)}">${esc(h.label)} ×${h.q}</span>`; });
            if (here.length > 4) html += `<span class="ma-chip ma-chip-more">+${here.length - 4}</span>`;
            if (other.length) html += `<span class="ma-chip ma-chip-other" title="${esc(other.map(o => o.label).join(', '))}">+${other.length} สีที่สาขาอื่น</span>`;
        } else if (other.length) {
            html += '<span class="ma-chip ma-chip-other">🏬 มีสาขาอื่น</span>';
            other.slice(0, 3).forEach(o => { html += `<span class="ma-chip ma-chip-other" title="สาขาอื่น">${esc(o.label)}</span>`; });
            if (other.length > 3) html += `<span class="ma-chip ma-chip-more">+${other.length - 3}</span>`;
        } else {
            html += '<span class="ma-chip ma-chip-none">หมดทุกสาขา</span>';
        }
        row.innerHTML = html;
    }

    async function loadCardVariants(card) {
        if (!card.isConnected) return;
        await loadStudy();
        const info = readCard(card);
        const row = ensureChipRow(card);
        if (!info.product || !info.product.key) {
            if (row) row.innerHTML = tierChip(info.price, info.product) + velocityChip(card, info.product) + '<span class="ma-chip ma-chip-info">ไม่พบข้อมูลรุ่นย่อย</span>';
            return;
        }
        card.dataset.maKey = info.product.key;
        try {
            const variants = await getVariants(info.product.key);
            if (card.dataset.maKey === info.product.key) renderChips(card, variants);
        } catch (e) {
            if (row) row.innerHTML = '<span class="ma-chip ma-chip-info">โหลดสีไม่ได้ · แตะเพื่อลองใหม่</span>';
            card.dataset.maRetry = '1';
        }
    }

    function processCards() {
        const anchors = document.querySelectorAll('a[aria-label^="เปิดหน้าเว็บ"]');
        anchors.forEach(a => {
            const card = a.parentElement;
            if (!card || card.closest('[role=dialog]')) return;
            const info = readCard(card);
            const sig = info.sku + '|' + info.name;
            // React อาจ reuse node → ถ้าสินค้าเปลี่ยนให้เริ่มใหม่
            if (card.dataset.maSig !== sig) {
                card.dataset.maSig = sig;
                delete card.dataset.maKey;
                const old = card.querySelector('.ma-chips');
                if (old) old.remove();
                card.querySelectorAll('.ma-card-cart').forEach(b => b.remove());
            }
            if (!card.dataset.maKey && info.product && card.querySelector('.ma-chips .ma-chip-load')) {
                const c = cachedVariants(info.product.key);
                if (c) renderChips(card, c.variants);
            }
            const hadRow = !!card.querySelector('.ma-chips');
            if (!hadRow) {
                ensureChipRow(card);
                const p = info.product;
                const c = p && cachedVariants(p.key);
                if (c) renderChips(card, c.variants);
                if (!c || Date.now() - c.at > VARIANT_TTL_MS) getIO().observe(card);
            }
            ensureCardCart(card, info);
            applyBudget(card, info.price);
        });
    }

    // ➕ ตะกร้า on the site's own product card (outside the drawer)
    function ensureCardCart(card, info) {
        const all = card.querySelectorAll('.ma-card-cart');
        for (let k = 1; k < all.length; k++) all[k].remove();
        let btn = all[0];
        if (!btn) {
            btn = document.createElement('button');
            btn.className = 'ma-card-cart ma-ui';
            const row = card.querySelector('.ma-chips');
            (row || info.nameEl || card.lastElementChild).insertAdjacentElement('afterend', btn);
            ['pointerdown', 'mousedown', 'touchstart'].forEach(ev => btn.addEventListener(ev, e => e.stopPropagation()));
            btn.addEventListener('click', e => { stopEvt(e); const i = readCard(card); toggleCart({ ...i, price: i.price || (i.product && i.product.retail) || 0 }); });
        }
        btn.dataset.name = info.name;
        paintCardCart(btn);
    }
    function paintCardCart(btn) {
        const on = CART.some(c => c.name === btn.dataset.name);
        const cls = 'ma-card-cart ma-ui' + (on ? ' on' : '');
        if (btn.className !== cls) btn.className = cls;
        setText(btn, on ? '✅ อยู่ในตะกร้า' : '➕ ตะกร้า');
    }
    const syncCardCarts = () => document.querySelectorAll('.ma-card-cart').forEach(paintCardCart);

    function applyBudget(card, price) {
        const budget = SESSION.budget;
        if (!budget || !price) {
            if (card.dataset.maBudget) { card.style.removeProperty('outline'); card.style.removeProperty('background-color'); delete card.dataset.maBudget; }
            return;
        }
        const lo = budget * 0.85, hi = budget * 1.15;
        const state = price > hi ? 'over' : price < lo ? 'under' : 'in';
        if (card.dataset.maBudget === state) return;
        card.dataset.maBudget = state;
        const style = { in: ['#22c55e', '#f0fdf4'], under: ['#f59e0b', '#fffbeb'], over: ['#ef4444', '#fef2f2'] }[state];
        card.style.setProperty('outline', `3px solid ${style[0]}`, 'important');
        card.style.setProperty('outline-offset', '-3px', 'important');
        card.style.setProperty('background-color', style[1], 'important');
    }

    function openVariantSheet(info) {
        const sh = makeSheet('ma-variant-sheet', `🎨 ${esc(info.name)}`, 520);
        const p = info.product;
        if (!p) { sh.body.innerHTML = '<div>ไม่พบข้อมูลรุ่นย่อย</div>'; sh.open(); return; }
        sh.body.innerHTML = '<div style="color:#64748b">กำลังโหลด…</div>';
        sh.open();
        getVariants(p.key).then(variants => {
            const labels = variantLabels(variants);
            const rows = variants.map((v, i) => ({ v, label: labels[i], here: branchQty(v, CFG.branch) }))
                .sort((a, b) => b.here - a.here || (b.v.stock || 0) - (a.v.stock || 0));
            sh.body.innerHTML = rows.map(r => {
                const others = (r.v.branches || []).filter(b => b.branch !== CFG.branch && b.qty > 0).map(b => `${esc(b.branch)} ${b.qty}`).join(' · ');
                return `<div class="ma-variant-row ${r.here ? 'here' : ''}">
                    <div><b>${esc(r.label)}</b><div style="font-size:11px;color:#64748b">${esc(r.v.sku)} · ปลีก ${baht(r.v.retail)}</div>
                    ${others ? `<div style="font-size:11.5px;color:#475569">สาขาอื่น: ${others}</div>` : ''}</div>
                    <div style="text-align:right;white-space:nowrap;font-weight:700;color:${r.here ? '#92400e' : '#94a3b8'}">${r.here ? `${esc(CFG.branch)} ×${r.here}` : (r.v.stock ? 'ไม่มีในสาขา' : 'หมด')}</div></div>`;
            }).join('') + `<button class="ma-btn" id="ma-v-cart"></button><button class="ma-btn" id="ma-v-star"></button>`
                + (isGuitarish(p) ? `<div class="ma-row ma-shape-row">${shapeButtonsHtml(p)}</div>` : '')
                + (info.searchable ? `<button class="ma-btn" id="ma-v-search" style="background:#0f766e;color:#fff;">📄 เปิดการ์ดตัวนี้</button>` : '');
            const sb = sh.body.querySelector('#ma-v-search');
            if (sb) sb.onclick = () => openInDrawer({ ...info.searchable, here: hereQtyOf(variants) });
            const cb = sh.body.querySelector('#ma-v-cart');
            const paint = () => {
                const inCart = CART.some(c => c.name === info.name);
                cb.style.cssText = inCart ? 'background:#dcfce7;color:#15803d;' : 'background:#eff6ff;color:#1d4ed8;';
                cb.textContent = inCart ? '✅ อยู่ในตะกร้าแล้ว — แตะเพื่อเอาออก' : '➕ เก็บลงตะกร้า';
            };
            paint();
            cb.onclick = () => { toggleCart(info); paint(); };
            const stb = sh.body.querySelector('#ma-v-star');
            const paintStar = () => {
                const on = STARS.has(p.key);
                stb.style.cssText = on ? 'background:#fef3c7;color:#92400e;' : 'background:#f8fafc;color:#475569;border:1px solid #e2e8f0;';
                stb.textContent = on ? '⭐ ตัวขายประจำ — แตะเพื่อเอาดาวออก' : '☆ กดดาว: ตั้งเป็นตัวขายประจำ';
            };
            paintStar();
            stb.onclick = () => { toggleStar(p.key, info.name); paintStar(); if (info.onStar) info.onStar(); };
            bindShapeButtons(sh.body, p);
        }).catch(() => { sh.body.innerHTML = '<div>โหลดไม่สำเร็จ ลองใหม่อีกครั้ง</div>'; });
    }

    // =====================================================================
    // 10. PROMPTS + GOOGLE AI MODE
    // =====================================================================
    const INSTRUMENT_RE = /กีตาร์|เบส|กลอง|คีย์บอร์ด|เปียโน|ซินธ|UKULELE|อูคูเลเล|ขลุ่ย|ไวโอลิน|วิโอลา|เชลโล|แซ็?ก|ทรัมเป็ต|ทรอมโบน|คลาริเน็ต|ฟลุ[ตท]|เครื่องเป่า|คาฮอ[นง]|ฉาบ|แฉ|ไซโลโฟน|เมโลเดียน|ฮาร์โมนิ|แบนโจ|แมนโดลิน|ระนาด|อังกะลุง|ทิมปานี|บองโก|ทิมบาเล|PAD/i;
    const ACCESSORY_RE = /กระเป๋า|ขาตั้ง|ขาแขวน|สาย|ปิ๊ก|คาโป|คาร์โป้|ไม้กลอง|หนังกลอง|กระเดื่อง|เคส|แอมป์|ADAPTER|PEDAL|INTERFACE|ไมค์|หูฟัง|ลำโพง|มิกเซอร์|เอฟเฟค/i;

    function productKind(category) {
        if (!category) return 'unknown';
        if (ACCESSORY_RE.test(category)) return 'other';
        if (INSTRUMENT_RE.test(category)) return 'instrument';
        return 'other';
    }

    function promptMain(name, category) {
        const kind = productKind(category);
        const head = `${name}${category ? ` (หมวด ${category})` : ''} — สรุปให้พนักงานขายหน้าร้าน ภาษาไทย กระชับ เป็นข้อ`;
        if (kind === 'instrument') return `${head} อิงสเปคผู้ผลิตและรีวิวจริง ถ้าไม่แน่ใจให้บอกตรงๆ
1) สเปคหลัก (ตาราง key-value: บอดี้/คอ/ฟิงเกอร์บอร์ด/ปิ๊กอัพ/ภาคไฟฟ้า หรือสเปคหลักตามประเภทเครื่อง)
2) ข้อดี 3-4 ข้อ ที่ผู้เล่นสัมผัสได้จริง
3) ข้อเสีย/ข้อจำกัด 2 ข้อ ตามจริง
4) เหมาะกับใคร / แนวเพลงไหน / ไม่เหมาะกับใคร
5) 3 จุดที่ควรให้ลูกค้าลองจับ-ลองฟังหน้าร้าน
6) คู่แข่งราคาใกล้เคียง 2 รุ่น ต่างกันตรงไหน`;
        if (kind === 'other') return `${head} อิงรีวิวผู้ใช้จริง
1) ข้อดีที่คนส่วนใหญ่ชอบ 3-5 ข้อ (เรียงจากที่ถูกพูดถึงบ่อยสุด)
2) ข้อเสียที่คนบ่นบ่อย 1-2 ข้อ
3) สเปคที่ลูกค้ามักถาม (สั้นๆ)
4) เหมาะกับการใช้งานแบบไหน
5) ของที่ควรขายคู่กัน
6) ประโยคปิดการขาย 1 ประโยค`;
        return `${head} อิงสเปคผู้ผลิตและรีวิวจริง
ถ้าเป็นเครื่องดนตรี: เริ่มด้วยตารางสเปคหลัก แล้วข้อดี 3-4 ข้อ, ข้อเสีย 2 ข้อ, เหมาะกับใคร, จุดที่ควรให้ลูกค้าลองหน้าร้าน, คู่แข่งราคาใกล้เคียง 2 รุ่น
ถ้าเป็นสินค้าอื่น: เริ่มด้วยข้อดีที่คนส่วนใหญ่ชอบ 3-5 ข้อ แล้วข้อเสียที่คนบ่นบ่อย, สเปคที่ลูกค้ามักถาม, เหมาะกับการใช้งานแบบไหน, ของที่ควรขายคู่, ประโยคปิดการขาย 1 ประโยค`;
    }

    const promptKnob = name => `${name} มีปุ่ม/knob/สวิตช์อะไรบ้าง แต่ละตัวปรับอะไร ตอบเป็นข้อสั้นที่สุด พร้อมค่าตั้งเริ่มต้นแนะนำ 1 เซ็ต`;

    function promptCompare(items) {
        const list = items.map(i => `${i.name}${i.price ? ` (${baht(i.price)})` : ''}`).join(', ');
        return `เทียบ ${list} ให้พนักงานขายหน้าร้าน ภาษาไทย กระชับ:
1) จุดที่ต่างกันชัดๆ ไม่เกิน 5 ข้อ เรียงจากสำคัญสุด แต่ละข้อบอกว่าตัวไหนเป็นยังไง และลูกค้าจะรู้สึกต่างยังไงตอนใช้จริง (ถ้าต่างกันจริงไม่ถึง 5 ข้อ ให้บอกเท่าที่มี ห้ามเติมข้อที่ไม่ต่างจริง)
2) ตารางสเปคเฉพาะที่ต่างกันและมีผลกับการใช้งานจริง
3) ข้อดี/ข้อเสียของแต่ละตัว
4) ฟันธงตามโจทย์ลูกค้า: เน้นงบ / เน้นเสียงหรือคุณภาพ / เน้นพกพา-ใช้ง่าย
5) ให้ลูกค้าลองเทียบจุดไหนหน้าร้าน`;
    }

    function openGoogleAI(prompt) {
        const url = 'https://www.google.com/search?udm=50&q=' + encodeURIComponent(prompt);
        window.open(url, '_blank', 'noopener');
        showToast('เปิด Google AI แล้ว (ถ้าถาม "Continue?" กด Yes)', '🌐');
    }

    // =====================================================================
    // 11. SALES: product modal (AI buttons, cart, recent)
    // =====================================================================
    function readDialog(dlg) {
        const h2 = dlg.querySelector('h2');
        const name = h2 ? h2.textContent.trim() : '';
        const skuEl = dlg.querySelector('.font-mono');
        const sku = skuEl ? skuEl.textContent.trim() : '';
        const product = STUDY.bySku.get(sku) || STUDY.byName.get(name) || null;
        const m = dlg.textContent.match(/ปลีก\s*฿\s*([\d,]+)/);
        const price = m ? parseInt(m[1].replace(/,/g, ''), 10) : (product ? product.retail : 0);
        const link = (product && product.link) || '';
        return { name, sku, product, price, link, h2 };
    }

    function groupOf(category) {
        const c = catNorm(category);
        return CAT_GROUPS.find(g => g.items.some(i => catNorm(i) === c)) || CAT_GROUPS[CAT_GROUPS.length - 1];
    }

    // stock pill: green = in my branch, amber = other branches only, gray = sold out (here undefined = not checked yet)
    const stockChip = x => x.here > 0 ? `<span class="ma-chip ma-chip-here">📍 มี ${x.here}</span>`
        : x.here === undefined && x.stock > 0 ? '<span class="ma-chip ma-chip-load">เช็คสาขา…</span>'
        : x.here === null && x.stock > 0 ? '<span class="ma-chip ma-chip-info">🏬 มีของ · แตะดูสาขา</span>'
        : x.stock > 0 ? '<span class="ma-chip ma-chip-other">🏬 สาขาอื่น</span>' : '<span class="ma-chip ma-chip-none">หมดทุกสาขา</span>';
    const hereQtyOf = variants => variants.reduce((s, v) => s + branchQty(v, CFG.branch), 0);

    // attach in-branch qty to each product (variants fetched in parallel, cached)
    function withHereQty(list) {
        return Promise.all(list.map(async x => {
            try { return { ...x, here: hereQtyOf(await getVariants(x.key, VARIANT_STALE_MS)) }; }
            catch (e) { return { ...x, here: 0 }; }
        }));
    }

    // in-branch first, then (optionally) brands other than `brand`, then best sellers; one per brand before repeating
    function pickTop(list, n, brand) {
        const nb = b => String(b || '').trim().toLowerCase();
        const sorted = [...list].sort((a, b) => (b.here > 0) - (a.here > 0)
            || (brand ? (nb(a.brand) !== nb(brand)) - (nb(b.brand) !== nb(brand)) : 0) * -1
            || (b.salesQty || 0) - (a.salesQty || 0));
        const out = [], brands = new Set();
        sorted.forEach(x => { if (out.length < n && !brands.has(nb(x.brand))) { out.push(x); brands.add(nb(x.brand)); } });
        sorted.forEach(x => { if (out.length < n && !out.includes(x)) out.push(x); });
        return out;
    }

    // same category, in stock somewhere; 5 cheaper + 5 upgrades. Each side widens ±25% → ±50% → whole category until it has 5.
    const COMP_PER_SIDE = 5;
    async function findComparables(p, base) {
        const cat = catNorm(p.category);
        const pool = [...STUDY.byKey.values()].filter(x => x.key !== p.key && x.stock > 0 && x.retail > 0 && catNorm(x.category) === cat);
        const bySales = (a, b) => (b.salesQty || 0) - (a.salesQty || 0);
        const side = isDown => {
            for (const w of [0.25, 0.5, Infinity]) {
                const list = pool.filter(x => isDown ? x.retail <= base && x.retail >= base * (1 - w) : x.retail > base && x.retail <= base * (1 + w));
                if (list.length >= COMP_PER_SIDE || w === Infinity) return list.sort(bySales).slice(0, COMP_PER_SIDE * 2);
            }
        };
        const [d, u] = await Promise.all([withHereQty(side(true)), withHereQty(side(false))]);
        const byPrice = (a, b) => a.retail - b.retail;
        return { down: pickTop(d, COMP_PER_SIDE, p.brand).sort(byPrice), up: pickTop(u, COMP_PER_SIDE, p.brand).sort(byPrice) };
    }

    function productThumb(x, cls) {
        return x.img ? `<img class="${cls}" src="${esc(x.img)}" loading="lazy" alt="">` : `<div class="${cls} ma-noimg">🎵</div>`;
    }

    // one rung of the price ladder: tap = open that product's drawer, 📋 = copy name, 🏬 = branch list
    function ladderRow(x, base) {
        const diff = x.retail - base;
        return `<div class="ma-lad" data-key="${esc(x.key)}" role="button">${productThumb(x, '')}
            <div class="ma-lad-mid"><div class="ma-lad-name">${esc(x.name)}</div>
              <div class="ma-res-meta"><b>${baht(x.retail)}</b><span class="ma-lad-diff ${diff > 0 ? 'up' : 'down'}">${diff > 0 ? '+' : '−'}${baht(Math.abs(diff))}</span>${stockChip(x)}</div></div>
            <span class="ma-res-act" data-copy role="button" title="คัดลอกชื่อ">📋</span>
            <span class="ma-res-act" data-br role="button" title="เช็คทุกสาขา">🏬</span></div>`;
    }

    // ---- swap the site's open product drawer to another product (search it in the site list, click its 🏬 สาขา button)
    // NAV.stack = products to go back to; NAV.origin = the site's search/branch filter before we changed them
    const NAV = { stack: [], origin: null, busy: false, returnTo: null };
    // bring back the sheet we came from (its contents are untouched), closing the drawer first
    function returnToSheet() {
        const r = NAV.returnTo;
        if (!r) return;
        NAV.returnTo = null;
        const dlg = document.querySelector('[role=dialog]');
        const close = dlg && dlg.querySelector('button[aria-label="ปิด"]');
        if (close) close.click();
        const ov = document.getElementById(r.id);
        if (ov) { document.body.appendChild(ov); ov.style.display = 'flex'; }
    }
    const siteSearchInput = () => [...document.querySelectorAll('input')].find(i => /ค้น/.test(i.placeholder || ''));
    const siteCards = () => [...document.querySelectorAll('a[aria-label^="เปิดหน้าเว็บ"]')].map(a => a.parentElement).filter(c => c && !c.closest('[role=dialog]'));
    function findSiteCard(x) {
        return siteCards().find(c => { const i = readCard(c); return (x.sku && i.sku === x.sku) || (x.name && i.name === x.name); }) || null;
    }
    const drawerOpenButton = card => [...card.querySelectorAll('button')].find(b => /สาขา/.test(b.textContent) && !b.closest('.ma-ui'));
    async function waitFor(fn, ms) {
        const end = Date.now() + ms;
        while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(150); }
        return null;
    }
    function setBranchFilter(mine) {
        const sel = getSelectByOption(o => o.text.includes(CFG.branch));
        if (!sel) return false;
        const isMine = sel.options[sel.selectedIndex].text.includes(CFG.branch);
        if (isMine === mine) return false;
        const opt = mine ? [...sel.options].find(o => o.text.includes(CFG.branch)) : ([...sel.options].find(o => /ทั้งบริษัท|ทั้งหมด/.test(o.text)) || sel.options[0]);
        setReactValue(sel, opt.value);
        return true;
    }

    async function openInDrawer(x, isBack) {
        if (NAV.busy || !x) return;
        const inp = siteSearchInput();
        if (!inp) { openProductSheet(x); return; }
        const dlg = document.querySelector('[role=dialog]');
        const cur = dlg ? readDialog(dlg) : null;
        if (!NAV.origin) {
            const bSel = getSelectByOption(o => o.text.includes(CFG.branch));
            NAV.origin = { search: inp.value, branch: bSel ? bSel.value : null };
        }
        if (!isBack && cur && cur.name && cur.name !== x.name) {
            const cp = cur.product || {};
            NAV.stack.push({ name: cur.name, sku: cur.sku, key: cp.key, here: cp.key && cachedVariants(cp.key) ? hereQtyOf(cachedVariants(cp.key).variants) : undefined });
        }
        NAV.busy = true;
        showToast(`กำลังเปิด ${x.name}`, '🔁');
        try {
            const close = dlg && dlg.querySelector('button[aria-label="ปิด"]');
            if (close) close.click();
            document.querySelectorAll('.ma-overlay').forEach(m => { m.style.display = 'none'; });
            if (x.here === 0) setBranchFilter(false); // known: not in my branch, so the branch-filtered list can't show it
            setReactValue(inp, x.sku || x.name);
            let card = await waitFor(() => findSiteCard(x), 2500);
            if (!card && setBranchFilter(false)) card = await waitFor(() => findSiteCard(x), 2500);
            const btn = card && drawerOpenButton(card);
            if (!btn) throw new Error('card not found');
            btn.click();
            const opened = await waitFor(() => { const d = document.querySelector('[role=dialog]'); return d && readDialog(d).name === x.name; }, 3000);
            if (!opened) throw new Error('drawer did not open');
        } catch (e) {
            if (!isBack && cur && NAV.stack.length && NAV.stack[NAV.stack.length - 1].name === cur.name) NAV.stack.pop();
            showToast('เปิดการ์ดไม่ได้ (ลองปิดตัวกรอง 🎉 โปรโมชั่น) — แสดงสี/สาขาแทน', '⚠️');
            if (NAV.returnTo) returnToSheet();
            openProductSheet(x);
        } finally {
            NAV.busy = false;
        }
    }
    function navBack() {
        const prev = NAV.stack.pop();
        if (prev) openInDrawer(prev, true);
    }
    // drawer closed by the user after we moved around: put the site's search box and branch filter back
    function restoreNavIfClosed() {
        if (NAV.busy || !NAV.origin || document.querySelector('[role=dialog]')) return;
        const o = NAV.origin;
        NAV.origin = null; NAV.stack = []; NAV.returnTo = null;
        const inp = siteSearchInput();
        if (inp && inp.value !== o.search) setReactValue(inp, o.search);
        const bSel = getSelectByOption(op => op.text.includes(CFG.branch));
        if (bSel && o.branch != null && bSel.value !== o.branch) setReactValue(bSel, o.branch);
        setTimeout(syncDock, 300);
    }

    // close the site's product drawer, show the product in the site's own list (switching to company-wide if it isn't in my branch)
    function searchInSite(x) {
        const dlg = document.querySelector('[role=dialog]');
        const close = dlg && dlg.querySelector('button[aria-label="ปิด"]');
        if (close) close.click();
        document.querySelectorAll('.ma-overlay').forEach(m => { m.style.display = 'none'; });
        const inp = [...document.querySelectorAll('input')].find(i => /ค้น/.test(i.placeholder || ''));
        if (!inp) { showToast('ไม่เจอช่องค้นในหน้านี้', '⚠️'); return; }
        const bSel = getSelectByOption(o => o.text.includes(CFG.branch));
        if (x.here === 0 && bSel && bSel.options[bSel.selectedIndex].text.includes(CFG.branch)) toggleBranch();
        setReactValue(inp, x.sku || x.name);
        inp.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }

    function openProductSheet(x) {
        openVariantSheet({ name: x.name, sku: x.sku, product: x, price: x.retail, link: x.link || '', searchable: x, onStar: x.onStar });
    }

    async function renderComparables(box, info) {
        const p = info.product;
        const base = info.price || (p && p.retail);
        if (!p || !base) { box.innerHTML = '<div class="ma-muted">ไม่มีข้อมูลพอสำหรับหารุ่นเทียบ</div>'; return; }
        box.innerHTML = '<div class="ma-muted">🔁 กำลังหารุ่นเทียบ…</div>';
        const { down, up } = await findComparables(p, base);
        if (!box.isConnected) return;
        const all = [...down, ...up];
        if (!all.length) { box.innerHTML = '<div class="ma-muted">ไม่เจอรุ่นหมวดเดียวกันที่มีของ</div>'; return; }
        // price ladder: cheaper on top (cheapest first) → the product being viewed → upgrades below
        box.innerHTML = `<div class="ma-comp-head"><b>🔁 รุ่นเทียบ</b><button class="ma-mini" data-act="compare">⚖️ ต่างกันยังไง</button></div>
            <div class="ma-lad-sec down">⬇️ ถูกกว่า ${down.length} รุ่น</div>
            ${down.length ? down.map(x => ladderRow(x, base)).join('') : '<div class="ma-muted">ไม่มีรุ่นที่ถูกกว่าในหมวดนี้</div>'}
            <div class="ma-lad-here">📍 ตัวที่ดูอยู่ · ${baht(base)}</div>
            <div class="ma-lad-sec up">⬆️ แพงกว่า ${up.length} รุ่น</div>
            ${up.length ? up.map(x => ladderRow(x, base)).join('') : '<div class="ma-muted">ไม่มีรุ่นที่แพงกว่าในหมวดนี้</div>'}`;
        const byKey = new Map(all.map(x => [x.key, x]));
        box.querySelectorAll('.ma-lad').forEach(row => {
            row.onclick = e => {
                stopEvt(e);
                const x = byKey.get(row.dataset.key);
                if (e.target.closest('[data-copy]')) {
                    // synchronous up to copyText: iOS only allows clipboard writes inside the tap
                    copyText(x.name).then(ok => showToast(ok ? `คัดลอกแล้ว: ${x.name}` : 'คัดลอกไม่ได้', ok ? '📋' : '⚠️'));
                    return;
                }
                if (e.target.closest('[data-br]')) {
                    const next = row.nextElementSibling;
                    if (next && next.classList.contains('ma-br-row')) { next.remove(); return; }
                    const wrap = document.createElement('div');
                    wrap.className = 'ma-br-row';
                    row.insertAdjacentElement('afterend', wrap);
                    toggleBranchBox(wrap, x.key);
                    return;
                }
                openInDrawer(x);
            };
        });
        box.querySelector('[data-act=compare]').onclick = e => {
            stopEvt(e);
            openGoogleAI(promptCompare([{ name: info.name, price: base }, ...all.map(x => ({ name: x.name, price: x.retail }))]));
        };
    }

    function processDialog() {
        const dlg = document.querySelector('[role=dialog]');
        if (!dlg) { restoreNavIfClosed(); return; }
        const info = readDialog(dlg);
        if (!info.h2 || !info.name) return;
        const existing = dlg.querySelector('#ma-ai-group');
        if (existing && existing.dataset.name === info.name && (existing.dataset.study === '1' || !STUDY.loaded)) { syncCartButton(); return; }
        if (existing) existing.remove();
        if (!existing || existing.dataset.name !== info.name) pushRecent(info);

        const g = document.createElement('div');
        g.id = 'ma-ai-group';
        g.className = 'ma-ui';
        g.dataset.name = info.name;
        g.dataset.study = STUDY.loaded ? '1' : '0';
        const category = info.product && info.product.category;
        const kind = productKind(category);
        const prev = NAV.stack[NAV.stack.length - 1];
        g.innerHTML = `${NAV.returnTo ? `<button class="ma-btn ma-primary" data-act="return">← กลับไป ${NAV.returnTo.label}</button>` : ''}${prev ? `<button class="ma-btn ma-ghost" data-act="back">← กลับไป ${esc(prev.name)}</button>` : ''}<div class="ma-comp-box"></div>
          <div class="ma-row"><button class="ma-cart-btn ma-cart-add" data-act="cart" style="flex:1"></button>
            <button class="ma-star-btn" data-act="star" title="ตัวขายประจำ"></button></div>
          ${isGuitarish(info.product) ? `<div class="ma-row ma-shape-row">${shapeButtonsHtml(info.product)}</div>` : ''}
          <button class="ma-btn ma-ghost" data-act="need">💬 ใส่ในความต้องการลูกค้า</button>
          <button class="ma-btn ma-ghost" data-act="wait">🕒 ลูกค้าขอไปคิดก่อน — จดไว้ตามทีหลัง</button>
          <div class="ma-bento ma-bento-2">
            <button class="ma-bento-btn ma-ai" data-act="main"><span class="i">🌐</span>${kind === 'other' ? 'ข้อดี-ข้อเสีย' : 'สเปค & ข้อดีเสีย'}<small>Google AI</small></button>
            <button class="ma-bento-btn ma-ai" data-act="knob"><span class="i">🎛️</span>ปุ่ม / Knob<small>Google AI</small></button>
          </div>`;
        g.addEventListener('click', e => {
            const b = e.target.closest('[data-act]');
            if (!b || !g.contains(b)) return;
            const act = b.dataset.act;
            if (!['main', 'knob', 'cart', 'star', 'wait', 'back', 'return', 'need'].includes(act)) return;
            stopEvt(e);
            const cur = readDialog(dlg);
            if (act === 'main') openGoogleAI(promptMain(cur.name, cur.product && cur.product.category));
            else if (act === 'knob') openGoogleAI(promptKnob(cur.name));
            else if (act === 'back') navBack();
            else if (act === 'return') returnToSheet();
            else if (act === 'need') openNeedPicker(cur.product);
            else if (act === 'wait') openWaitForm(cur.product ? [cur.product] : []);
            else if (act === 'cart') toggleCart(cur);
            else if (act === 'star') { toggleStar(cur.product && cur.product.key, cur.name); paintDrawerStar(); }
        });
        const starBtn = g.querySelector('[data-act=star]');
        const paintDrawerStar = () => {
            const key = info.product && info.product.key;
            const on = !!key && STARS.has(key);
            starBtn.textContent = on ? '⭐' : '☆';
            starBtn.classList.toggle('on', on);
            starBtn.title = on ? 'ตัวขายประจำ — แตะเพื่อเอาดาวออก' : 'กดดาว: ตั้งเป็นตัวขายประจำ';
        };
        paintDrawerStar();
        if (info.product) bindShapeButtons(g, info.product);
        // วางต่อจากกล่องราคา (element ถัดจาก h2)
        const anchor = info.h2.nextElementSibling || info.h2;
        anchor.insertAdjacentElement('afterend', g);
        syncCartButton();
        const box = g.querySelector('.ma-comp-box');
        if (STUDY.loaded) renderComparables(box, info).catch(() => { box.innerHTML = '<div class="ma-muted">หารุ่นเทียบไม่สำเร็จ</div>'; });
        else box.innerHTML = '<div class="ma-muted">🔁 กำลังโหลดข้อมูลสินค้า…</div>';
    }

    function pushRecent(info) {
        RECENT = RECENT.filter(r => r.name !== info.name);
        RECENT.unshift({ name: info.name, sku: info.sku, price: info.price, link: info.link, category: info.product && info.product.category, at: Date.now() });
        RECENT = RECENT.slice(0, 10);
        saveRecent();
    }

    function toggleCart(info) {
        const i = CART.findIndex(c => c.name === info.name);
        if (i >= 0) { CART.splice(i, 1); showToast(`เอา "${info.name}" ออกจากตะกร้าแล้ว`, '➖'); }
        else {
            const p = info.product || {};
            CART.push({ name: info.name, sku: info.sku, price: info.price, link: info.link, key: p.key, category: p.category,
                img: p.img || '', brand: p.brand || '', qty: 1, variantSku: '', at: Date.now() });
            showToast(`เก็บลงตะกร้าแล้ว (${CART.length})`, '➕');
        }
        saveCart();
        syncCartButton();
        syncCardCarts();
        syncDock();
    }

    function syncCartButton() {
        const g = document.getElementById('ma-ai-group');
        if (!g) return;
        const btn = g.querySelector('[data-act=cart]');
        const inCart = CART.some(c => c.name === g.dataset.name);
        const cls = 'ma-cart-btn ' + (inCart ? 'ma-cart-added' : 'ma-cart-add');
        if (btn.className !== cls) btn.className = cls;
        setText(btn, inCart ? `✅ อยู่ในตะกร้า (${CART.length}) — แตะเพื่อเอาออก` : '➕ เก็บลงตะกร้า');
    }

    // ---- ตะกร้า: ดูการ์ดสินค้าทั้งหมดไว้ทำใบเสนอราคา ----
    const cartProduct = c => (c.key && STUDY.byKey.get(c.key)) || STUDY.bySku.get(c.sku) || STUDY.byName.get(c.name) || null;

    async function openCartSheet() {
        const sh = makeSheet('ma-cart-sheet', '🛒 ตะกร้า', 640);
        sh.open();
        if (!CART.length) {
            sh.body.innerHTML = '<div style="color:#64748b;padding:12px 0;text-align:center;">ตะกร้ายังว่าง<br>เปิดรายละเอียดสินค้า (หรือแตะแถวสีบนการ์ด) แล้วกด ➕ เก็บลงตะกร้า</div>';
            return;
        }
        sh.body.innerHTML = '<div style="color:#64748b">กำลังโหลดข้อมูลสินค้า…</div>';
        await loadStudy();
        // โหลดรุ่นย่อยทุกตัวพร้อมกัน (ใช้ cache 10 นาที)
        const vmap = {};
        await Promise.all(CART.map(async c => {
            const p = cartProduct(c);
            if (p && p.key) { try { vmap[c.name] = await getVariants(p.key); } catch (e) { vmap[c.name] = null; } }
        }));
        renderCart(sh, vmap);
    }

    function renderCart(sh, vmap) {
        let totalQty = 0, totalRetail = 0;
        const cards = CART.map((c, i) => {
            const p = cartProduct(c) || {};
            const variants = vmap[c.name] || [];
            const labels = variantLabels(variants);
            const sel = variants.find(v => v.sku === c.variantSku);
            const retail = (sel && sel.retail) || p.retail || c.price || 0;
            const platform = (sel && sel.platform) || p.platform || 0;
            const wholesale = (sel && sel.wholesale) || p.wholesale || 0;
            const qty = Math.max(1, c.qty || 1);
            totalQty += qty; totalRetail += retail * qty;
            const img = c.img || p.img || '';
            const vRows = variants.length > 1 ? variants.map((v, k) => {
                const here = branchQty(v, CFG.branch);
                const on = v.sku === c.variantSku;
                return `<button class="ma-cart-variant ${on ? 'on' : ''} ${here ? '' : 'out'}" data-i="${i}" data-sku="${esc(v.sku)}">
                    <span>${on ? '◉' : '○'} ${esc(labels[k])}</span>
                    <span class="r">${esc(v.sku)} · ${baht(v.retail)} · ${here ? `มี ${here}` : (v.stock ? 'สาขาอื่น' : 'หมด')}</span></button>`;
            }).join('') : (variants[0] ? `<div class="ma-cart-meta">${branchQty(variants[0], CFG.branch) ? `✅ มีในสาขา ${branchQty(variants[0], CFG.branch)} ชิ้น` : '⚠️ ไม่มีในสาขา'}</div>` : '');
            return `<div class="ma-cart-card">
                <div class="ma-cart-top" data-act="open" data-i="${i}" role="button" title="เปิดการ์ดสินค้า">
                  ${img ? `<img src="${esc(img)}" alt="" loading="lazy">` : '<div class="ma-cart-noimg">🎵</div>'}
                  <div style="flex:1;min-width:0;">
                    <div class="ma-cart-meta">${(c.brand || p.brand) ? esc(c.brand || p.brand) + ' · ' : ''}<span style="font-family:monospace">${esc(sel ? sel.sku : (c.sku || p.sku || ''))}</span></div>
                    <div class="ma-cart-name">${esc(c.name)} <span class="ma-cart-open">📄 เปิดการ์ด ›</span></div>
                    ${sel ? `<div class="ma-cart-meta" style="color:#92400e;font-weight:600;">สี/รุ่นที่เลือก: ${esc(labels[variants.indexOf(sel)])}</div>` : ''}
                    <div class="ma-cart-prices">
                      <span>ปลีก <b style="color:#dc2626">${baht(retail)}</b></span>
                      ${platform ? `<span>แพลตฟอร์ม <b>${baht(platform)}</b></span>` : ''}
                      ${wholesale ? `<span>ส่ง <b>${baht(wholesale)}</b></span>` : ''}
                    </div>
                  </div>
                </div>
                ${vRows ? `<div class="ma-cart-variants">${variants.length > 1 ? '<div class="ma-cart-meta">แตะเลือกสี/รุ่นย่อยที่จะเสนอราคา:</div>' : ''}${vRows}</div>` : ''}
                <div class="ma-cart-actions">
                  <div class="ma-qty"><button data-i="${i}" data-act="minus">−</button><span>${qty}</span><button data-i="${i}" data-act="plus">+</button></div>
                  <div style="flex:1;text-align:right;font-weight:700;color:#0f172a;">${baht(retail * qty)}</div>
                  ${c.link || p.link ? `<button class="ma-cart-icon" data-i="${i}" data-act="web" title="เปิดหน้าเว็บสินค้า">🔗</button>` : ''}
                  <button class="ma-cart-icon" data-i="${i}" data-act="del" title="เอาออก">🗑️</button>
                </div>
              </div>`;
        }).join('');
        sh.body.innerHTML = cards + `
            <div class="ma-cart-total">
              <div>${CART.length} รายการ · ${totalQty} ชิ้น</div>
              <div>รวมราคาปลีก <b>${baht(totalRetail)}</b></div>
            </div>
            <button class="ma-btn ma-primary" data-act="wait">🕒 ลูกค้าขอไปคิดก่อน — จดของในตะกร้าไว้</button>
            <div class="ma-row">
              <button class="ma-btn ma-ai" data-act="compare" style="flex:2;${CART.length < 2 ? 'opacity:.5;' : ''}">⚖️ เทียบด้วย Google AI</button>
              <button class="ma-btn ma-danger" data-act="clear" style="flex:1;">ล้างตะกร้า</button>
            </div>`;
        sh.body.onclick = e => {
            const b = e.target.closest('[data-act],[data-sku]');
            if (!b) return;
            stopEvt(e);
            const i = +b.dataset.i;
            if (b.dataset.act === 'open') {
                const c = CART[i], p = cartProduct(c) || {}, vs = vmap[c.name];
                sh.close();
                openInDrawer({ ...p, name: c.name, sku: c.sku || p.sku, retail: c.price || p.retail, here: vs && vs.length ? hereQtyOf(vs) : undefined });
                return;
            }
            const c = CART[i];
            if (b.dataset.act === 'wait') { openWaitForm(CART.map(cartProduct).filter(Boolean)); return; }
            if (b.dataset.sku !== undefined && c) { c.variantSku = c.variantSku === b.dataset.sku ? '' : b.dataset.sku; }
            else if (b.dataset.act === 'plus' && c) c.qty = (c.qty || 1) + 1;
            else if (b.dataset.act === 'minus' && c) c.qty = Math.max(1, (c.qty || 1) - 1);
            else if (b.dataset.act === 'web' && c) { window.open(c.link || (cartProduct(c) || {}).link, '_blank', 'noopener'); return; }
            else if (b.dataset.act === 'del' && c) CART.splice(i, 1);
            else if (b.dataset.act === 'compare') { if (CART.length >= 2) openGoogleAI(promptCompare(CART)); return; }
            else if (b.dataset.act === 'clear') { if (!confirm('ล้างสินค้าทั้งหมดในตะกร้า?')) return; CART = []; }
            saveCart(); syncDock(); syncCartButton();
            if (!CART.length) { openCartSheet(); return; }
            renderCart(sh, vmap);
        };
    }

    // =====================================================================
    // 12. SALES: category / budget / recent / settings sheets
    // =====================================================================
    const SESSION = { budget: 0 };

    function getSelectByOption(pred) {
        return [...document.querySelectorAll('select')].find(s => [...s.options].some(pred));
    }

    function selectCategory(name) {
        const sel = getSelectByOption(o => /^หมวด:/.test(o.text.trim()));
        if (!sel) { showToast('ไม่เจอตัวเลือกหมวด', '⚠️'); return; }
        const opt = name === 'ทั้งหมด' ? [...sel.options].find(o => /ทั้งหมด/.test(o.text)) : [...sel.options].find(o => catNorm(o.text) === catNorm(name));
        if (!opt) { showToast(`ไม่มีหมวด "${name}"`, '⚠️'); return; }
        setReactValue(sel, opt.value);
        showToast(`หมวด "${name}"`, '🗂️');
    }

    // 12 emoji groups covering every category on the site; unknown categories fall into 🧰
    const CAT_GROUPS = [
        { e: '🎸', t: 'กีตาร์ & เบส', c: '#c2410c', bg: '#fff7ed', items: ['กีตาร์ไฟฟ้า', 'กีตาร์โปร่ง', 'กีตาร์โปร่งไฟฟ้า', 'กีตาร์เบส', 'กีตาร์คลาสสิค', 'UKULELE'] },
        { e: '🥁', t: 'กลอง', c: '#b91c1c', bg: '#fef2f2', items: ['กลองไฟฟ้า', 'กลองชุด', 'กลองสแนร์', 'กลองทอม', 'กลองใหญ่', 'กระเดื่อง', 'ฉาบ/แฉ/ฉิ่ง', 'คาฮอน', 'กลอง PAD', 'ไม้กลอง', 'หนัง', 'อุปกรณ์กลอง', 'เพอร์คัทชั่น', 'แทมโบลีน', 'กลองบองโก้', 'กลองทิมบาเลย์', 'กลองทิมปานี', 'กลองทรีโอ', 'กลองพาเหรด', 'กลองเทนเนอร์', 'กลองยาว', 'ไม้ตี', 'ไม้คฑา'] },
        { e: '🎹', t: 'คีย์บอร์ด & เปียโน', c: '#7e22ce', bg: '#faf5ff', items: ['เปียโนไฟฟ้า', 'เปียโน', 'คีย์บอร์ด', 'ซินธิไซเซอร์', 'เมโลเดี้ยน', 'อุปกรณ์เปียโน'] },
        { e: '🎻', t: 'เครื่องสาย ไทย & เป่า', c: '#9a3412', bg: '#fef3c7', items: ['ไวโอลีน', 'อุปกรณ์ไวโอลีน', 'เครื่องเป่าทองเหลือง', 'ขลุ่ย', 'เมาท์ออแกรน', 'ลิ้น', 'ปากเป่า/สายเป่า', 'เครื่องดนตรีไทย', 'พิณ'] },
        { e: '🎤', t: 'ไมค์', c: '#15803d', bg: '#f0fdf4', items: ['ไมค์', 'ไมค์คอนเดนเซอร์'] },
        { e: '🔊', t: 'ลำโพง PA & มิกซ์', c: '#1d4ed8', bg: '#eff6ff', items: ['ลำโพง Studio', 'เครื่องเสียง', 'เครื่องเสียง PA', 'เครื่องเสียง ติดตั้ง', 'มิกซ์', 'เพาเวอร์แอมป์', 'โปรเซสเซอร์'] },
        { e: '📢', t: 'แอมป์', c: '#0e7490', bg: '#ecfeff', items: ['แอมป์ไฟฟ้า', 'แอมป์เบส', 'แอมป์โปร่ง', 'แอมป์คีย์บอร์ด', 'แอมป์กลอง', 'แอมป์ปลั๊ก', 'หัวแอมป์', 'ตู้คาบิเนต'] },
        { e: '🎛️', t: 'เอฟเฟค', c: '#44403c', bg: '#f5f5f4', items: ['เอฟเฟค', 'มัลติเอฟเฟค', 'PEDAL', 'เอฟเฟคร้อง', 'บอร์ดเอฟเฟค', 'ฟุตสวิทซ์', 'พาวเวอร์ซัพพลาย', 'ADAPTER', 'ไวเลสกีตาร์'] },
        { e: '🎧', t: 'หูฟัง', c: '#be185d', bg: '#fdf2f8', items: ['หูฟัง', 'หูฟัง Monitor', 'หูฟัง In Ear', 'หูฟัง DJ', 'แอมป์หูฟัง', 'ไวเลสอินเอียร์'] },
        { e: '🎚️', t: 'บันทึกเสียง DJ & MIDI', c: '#4338ca', bg: '#eef2ff', items: ['INTERFACE', 'มิดี้คีย์บอร์ด', 'มิดี้คอนโทรลเลอร์', 'คอนโทรลเลอร์', 'เครื่องเล่นดีเจ', 'เครื่องบันทึกเสียง', 'เครื่องอัดเสียง', 'เครื่องเล่นแผ่นเสียง', 'ซอฟแวร์'] },
        { e: '🧵', t: 'สาย & สายแจ็ค', c: '#a16207', bg: '#fefce8', items: ['สายกีตาร์ไฟฟ้า', 'สายกีตาร์โปร่ง', 'สายกีตาร์คลาสสิค', 'สายเบส', 'สายUKULELE', 'สายไวโอลีน', 'สายแจ็ค', 'สายไมค์', 'หัวแจ๊ค', 'ไดเร็กบ๊อกซ์'] },
        { e: '🧰', t: 'อุปกรณ์ & อื่นๆ', c: '#334155', bg: '#f1f5f9', items: [] },
    ];
    const catNorm = s => String(s || '').trim().replace(/^หมวด:\s*/, '').replace(/กีต้าร์/g, 'กีตาร์');

    // in-stock product count per category (company-wide; per-branch stock is not in study data)
    function categoryCounts() {
        const m = new Map();
        STUDY.byKey.forEach(p => { if ((p.stock || 0) > 0) { const k = catNorm(p.category); m.set(k, (m.get(k) || 0) + 1); } });
        return m;
    }

    // groups with their categories (only those the site offers) and in-stock counts; call after loadStudy()
    function buildCatGroups() {
        const sel = getSelectByOption(o => /^หมวด:/.test(o.text.trim()));
        const siteCats = sel ? [...sel.options].map(o => o.text.trim()).filter(t => !/ทั้งหมด/.test(t)).map(catNorm)
            : [...new Set([...STUDY.byKey.values()].map(p => catNorm(p.category)).filter(Boolean))];
        const counts = categoryCounts();
        const known = new Set(CAT_GROUPS.flatMap(g => g.items.map(catNorm)));
        return CAT_GROUPS.map(g => {
            const items = g.items.length ? g.items.map(catNorm).filter(i => siteCats.includes(i)) : siteCats.filter(i => !known.has(i));
            const list = items.map(i => ({ name: i, n: counts.get(i) || 0 })).sort((a, b) => b.n - a.n);
            return { ...g, list, total: list.reduce((s, x) => s + x.n, 0) };
        }).filter(g => g.list.length);
    }

    async function openCategorySheet() {
        const sel = getSelectByOption(o => /^หมวด:/.test(o.text.trim()));
        if (!sel) { showToast('ไม่เจอตัวเลือกหมวด', '⚠️'); return; }
        const current = catNorm(sel.options[sel.selectedIndex].text);
        const sh = makeSheet('ma-cat-sheet', '🗂️ เลือกหมวด');
        sh.body.innerHTML = '<div style="color:#64748b">กำลังโหลด…</div>';
        sh.open();
        await loadStudy();
        const groups = buildCatGroups();

        const showGroups = () => {
            sh.body.innerHTML = `<div class="ma-cat-grid">${groups.map((g, i) => `<button class="ma-cat-g" data-g="${i}" style="background:${g.bg};color:${g.c}">
                    <span class="e">${g.e}</span><span class="t">${esc(g.t)}</span><span class="n">${g.total.toLocaleString()} รุ่น</span></button>`).join('')}</div>
                <button class="ma-btn" data-cat="ทั้งหมด" style="background:#334155;color:#fff;">📦 ทุกหมวด${current && !/ทั้งหมด/.test(current) ? ` (ตอนนี้: ${esc(current)})` : ''}</button>`;
            sh.body.querySelectorAll('[data-g]').forEach(b => { b.onclick = () => showItems(groups[+b.dataset.g]); });
            bindCats();
        };
        const showItems = g => {
            sh.body.innerHTML = `<div class="ma-row"><button class="ma-btn" data-back style="background:#f1f5f9;color:#334155;padding:8px 12px;">← กลับ</button>
                    <b style="color:${g.c};font-size:16px">${g.e} ${esc(g.t)}</b></div>
                <div class="ma-cat-items">${g.list.map(x => `<button class="ma-cat-i${x.name === current ? ' on' : ''}${x.n ? '' : ' zero'}" data-cat="${esc(x.name)}" style="--c:${g.c};--bg:${g.bg}">
                    <span>${esc(x.name)}</span><small>${x.n}</small></button>`).join('')}</div>`;
            sh.body.querySelector('[data-back]').onclick = showGroups;
            bindCats();
        };
        const bindCats = () => sh.body.querySelectorAll('[data-cat]').forEach(b => { b.onclick = () => { selectCategory(b.dataset.cat); sh.close(); }; });
        showGroups();
    }

    // 🙋 customer-wants wizard: group → sub-category → (guitars: shape) → budget → level → 5 picks (in my branch first)
    const WIZ_BUDGETS = [3000, 5000, 10000, 20000, 30000, 'max', 0];
    const WIZ_LEVELS = [['🌱', 'มือใหม่', 'เน้นคุ้ม'], ['🎵', 'เล่นเป็น', 'กลางๆ'], ['⭐', 'มืออาชีพ', 'เน้นคุณภาพ'], ['🎯', 'ทุกระดับ', 'ไม่กรอง · 10 รุ่น']];
    const LEVEL_ALL = 3;
    // guitar body shapes, detected from product names (overridable per product, see shapeOf)
    const SEMI_HOLLOW_RE = /semi[\s-]*hollow|เซมิ\s*ฮอลโลว/i;
    // names: known models, matched on the product name ('+' = parts that must all appear; spaces/punctuation ignored).
    // kind: 'ac' = acoustic guitars only, 'el' = electric guitars only (not bass, not acoustic), 'body' = electric guitar or bass. Applies to the name regex too.
    const WIZ_SHAPES = [
        { id: 'small', e: '🧒', t: 'ไซส์เล็ก', d: 'Mini / Junior / Parlor / Travel', re: /\bmini|\btravel|\bparlou?r|\bjunior|\bjr\b|\bbaby\b|short\s*scale|\b3\/4\b|\b1\/2\b|\b3[0-8]\s*(?:นิ้ว|")|ไซส์เล็ก|ไซส์เด็ก|ขนาดเล็ก/i,
            names: ['squier+mini', 'squier+junior', 'fender+junior', 'jackson+minion', 'vox+apc2', 'blackstar+carryon', 'donner+hushx', 'enya+sonicjt', 'kazuki+babystrat'] },
        { id: 'size34', kind: 'ac', e: '🧸', t: 'ตัวเล็กสุด 34"', d: 'ขนาด 1/2 เด็ก / เดินทาง', re: /\b34\s*(?:นิ้ว|")/i,
            names: ['yamaha+jr2', 'enya+ebx1', 'enya+eb01'] },
        { id: 'size36', kind: 'ac', e: '🎒', t: 'Mini / Travel 36"', d: 'ตัวเล็กพกง่าย', re: /\b36\s*(?:นิ้ว|")/i,
            names: ['lava+me436', 'lava+me336', 'anuenue+mc15', 'anuenue+mc20', 'anuenue+mc10', 'veelah+minicamper', 'veelah+togo', 'enya+emx1', 'gregbennett+st6', 'gusta+brookie1mini', 'preme+play1mini'] },
        { id: 'size38', kind: 'ac', e: '📏', t: '38 นิ้ว', d: 'ย่อมลงจากไซส์ปกติ', re: /\b38\s*(?:นิ้ว|")/i,
            names: ['lava+me438', 'lava+me338', 'natasha+asteroid', 'preme+l38c', 'will+bm38c', 'enjoy+my38c', 'preme+g38c', 'will+m38'] },
        { id: 'parlor', kind: 'ac', e: '🪕', t: 'บอดี้เล็ก คอเกือบเต็ม', d: 'Parlor / 39 นิ้ว', re: /parlou?r|\b39\s*(?:นิ้ว|")/i,
            names: ['fender+ps220', 'kazuki+kz39'] },
        { id: 'headless', kind: 'body', e: '✂️', t: 'ไม่มีหัว', d: 'Headless', re: /headless|หัวตัด|ไม่มีหัว/i,
            names: ['strandberg', 'ibanez+qx527', 'ibanez+q547', 'ibanez+ichi10', 'ibanez+q54', 'ibanez+qx52', 'schecter+synyster+tr', 'legator+g7x', 'sire+x6', 'cort+spaceg6', 'eart+gw', 'donner+hushx', 'donner+hlx500', 'enya+sonicjt', 'enya+novago'] },
        { id: 'lefty', e: '🫲', t: 'มือซ้าย', d: 'Left-handed', re: /left[\s-]*hand|\blefty\b|\blh\b|มือซ้าย/i },
        { id: 'semihollow', kind: 'body', e: '🌗', t: 'Semi Hollow', d: 'บอดี้กลวงครึ่ง', re: SEMI_HOLLOW_RE,
            names: ['gibson+es339', 'gibson+es335', 'epiphone+dg335', 'epiphone+riviera', 'epiphone+es339', 'epiphone+es335', 'fender+thinline', 'fender+starcaster', 'squier+starcaster', 'squier+thinline', 'prs+zachmyers', 'ibanez+as93', 'ibanez+as63', 'strandberg+salen+jazz', 'eart+e325'] },
        // full hollow body: says hollow but is not a semi-hollow
        { id: 'hollow', kind: 'body', e: '⭕', t: 'Hollow', d: 'บอดี้กลวง', re: { test: n => /hollow|ฮอลโลว/i.test(n) && !SEMI_HOLLOW_RE.test(n) },
            names: ['epiphone+broadway', 'epiphone+casino', 'prs+edsheeran', 'kazuki+hj01'] },
        { id: 'chambered', kind: 'body', e: '🕳️', t: 'Chambered', d: 'เจาะโพรงข้างใน หน้าตาเหมือนตัวตัน', re: /chambered/i,
            names: ['yamaha+revstar', 'gusta+glp05c'] },
        { id: 'short24', kind: 'el', e: '📐', t: 'คอสั้น 24"', d: 'Mustang / Jaguar / Duo-Sonic', re: /\b24(?:\.\d+)?\s*(?:นิ้ว|")\s*scale/i,
            names: ['fender+jagstang', 'fender+jaguar', 'fender+mustang', 'fender+duosonic', 'squier+sonic+mustang'] },
    ];
    const isBassP = p => /เบส|bass/i.test(`${p.category || ''} ${p.name || ''}`);
    const isAcousticP = p => /โปร่ง|acoustic|คลาสสิก|classical/i.test(p.category || '');
    function shapeKindOk(s, p) {
        if (s.kind === 'ac') return isAcousticP(p);
        if (s.kind === 'el') return !isAcousticP(p) && !isBassP(p);
        if (s.kind === 'body') return !isAcousticP(p);
        return true;
    }
    // compact product names once; name patterns are compiled on first use (compact() is defined further down)
    const SHAPE_NAME_CACHE = new Map();
    function shapeNameHit(s, p) {
        if (!s.names) return false;
        if (!s.namesC) s.namesC = s.names.map(n => n.split('+').map(x => compact(searchNorm(x))));
        let hay = SHAPE_NAME_CACHE.get(p.key || p.name);
        if (hay == null) { hay = compact(searchNorm(p.name)); SHAPE_NAME_CACHE.set(p.key || p.name, hay); }
        return s.namesC.some(parts => parts.every(x => hay.includes(x)));
    }
    // shared overrides baked into the script: product key -> { small: true|false, headless: true|false }
    // (staff export their own tags from ⚙️ and send them in; paste the entries here)
    const BUILTIN_SHAPE_TAGS = {};

    // manual override (this device) → built-in override → name detection
    function defaultShape(p, id) {
        const built = BUILTIN_SHAPE_TAGS[p.key];
        if (built && typeof built[id] === 'boolean') return built[id];
        const s = WIZ_SHAPES.find(x => x.id === id);
        return !!s && shapeKindOk(s, p) && (s.re.test(p.name || '') || shapeNameHit(s, p));
    }
    function shapeOf(p, id) {
        const mine = SHAPE_TAGS[p.key];
        return mine && typeof mine[id] === 'boolean' ? mine[id] : defaultShape(p, id);
    }

    function toggleShapeTag(p, id) {
        const now = !shapeOf(p, id);
        const rest = { ...(SHAPE_TAGS[p.key] || {}) };
        delete rest[id];
        if (now !== defaultShape(p, id)) rest[id] = now; // only store when it differs from the default
        if (Object.keys(rest).length) SHAPE_TAGS[p.key] = rest; else delete SHAPE_TAGS[p.key];
        saveShapeTags();
        const s = WIZ_SHAPES.find(x => x.id === id);
        showToast(`${s.e} ${now ? 'ติดป้าย' : 'เอาป้ายออก'} ${s.t}: ${p.name}`, s.e);
        return now;
    }

    const isGuitarish = p => !!p && groupOf(p.category).e === '🎸';
    // two toggle buttons (🧒 / ✂️) for a guitar/bass product; returns '' for other products
    function shapeButtonsHtml(p) {
        if (!isGuitarish(p)) return '';
        return WIZ_SHAPES.filter(s => shapeKindOk(s, p)).map(s => `<button class="ma-shape-btn${shapeOf(p, s.id) ? ' on' : ''}" data-shape-tag="${s.id}">${s.e} ${s.t}</button>`).join('');
    }
    function bindShapeButtons(root, p) {
        root.querySelectorAll('[data-shape-tag]').forEach(b => {
            b.onclick = e => { stopEvt(e); const on = toggleShapeTag(p, b.dataset.shapeTag); b.classList.toggle('on', on); };
        });
    }

    function exportShapeTags() {
        const entries = Object.entries(SHAPE_TAGS);
        if (!entries.length) { showToast('ยังไม่ได้ติดป้ายเองเลย', 'ℹ️'); return; }
        const lines = entries.map(([k, v]) => {
            const p = STUDY.byKey.get(k);
            return `    '${k}': ${JSON.stringify(v)}, // ${p ? p.name : '?'}`;
        });
        copyText(`// MA shape tags (${CFG.branch}) ${new Date().toLocaleDateString('th-TH')}\n${lines.join('\n')}`)
            .then(ok => showToast(ok ? `คัดลอกป้าย ${entries.length} รุ่นแล้ว ส่งให้คนดูแลสคริปต์ได้เลย` : 'คัดลอกไม่ได้', ok ? '📋' : '⚠️'));
    }

    // per-branch totals across all variants: [[branch, qty], ...] biggest first
    function branchTotals(variants) {
        const m = new Map();
        variants.forEach(v => (v.branches || []).forEach(b => { if (b.qty > 0) m.set(b.branch, (m.get(b.branch) || 0) + b.qty); }));
        return [...m.entries()].sort((a, b) => b[1] - a[1]);
    }
    function branchListHtml(variants) {
        const list = branchTotals(variants);
        if (!list.length) return '<div class="ma-br-list">หมดทุกสาขา</div>';
        return `<div class="ma-br-list">${list.map(([b, q]) => `<span class="${b === CFG.branch ? 'me' : ''}">${b === CFG.branch ? '📍 ' : ''}${esc(b)} ×${q}</span>`).join('')}</div>`;
    }
    // toggle a branch list box for product key under/inside `host`
    function toggleBranchBox(host, key) {
        const open = host.querySelector(':scope > .ma-br-box');
        if (open) { open.remove(); return; }
        const box = document.createElement('div');
        box.className = 'ma-br-box';
        box.innerHTML = '<div class="ma-br-list">🏬 กำลังเช็คทุกสาขา…</div>';
        host.appendChild(box);
        getVariants(key, VARIANT_TTL_MS).then(v => { box.innerHTML = branchListHtml(v); }).catch(() => { box.innerHTML = '<div class="ma-br-list">โหลดไม่สำเร็จ</div>'; });
    }

    function priceTierOf(p) {
        const c = tierCuts(p.category);
        if (!c) return 1;
        return p.retail < c[0] ? 0 : p.retail < c[1] ? 1 : 2;
    }

    function wizardPool(st) {
        const cats = new Set(st.cats);
        return [...STUDY.byKey.values()].filter(p => p.stock > 0 && p.retail > 0 && cats.has(catNorm(p.category)) && (!st.shape || shapeOf(p, st.shape)));
    }

    // returns { picks, relaxed } — relaxed: a shape filter left nothing in budget/level, so budget/level were ignored
    async function wizardPicks(st) {
        const pool = wizardPool(st);
        const bySales = (a, b) => (b.salesQty || 0) - (a.salesQty || 0);
        const all = st.level === LEVEL_ALL;
        const count = all ? 10 : 5;
        let list;
        if (st.budget) {
            const [lo, hi] = st.budget === 'max' ? [40000, Infinity] : [st.budget * 0.75, st.budget * 1.25];
            list = pool.filter(p => p.retail >= lo && p.retail <= hi)
                .sort((a, b) => (all ? 0 : Math.abs(priceTierOf(a) - st.level) - Math.abs(priceTierOf(b) - st.level)) || bySales(a, b));
        } else {
            list = pool.filter(p => all || priceTierOf(p) === st.level).sort(bySales);
        }
        const relaxed = !list.length && !!st.shape && pool.length > 0;
        if (relaxed) list = [...pool].sort(bySales);
        const checked = await withHereQty(list.slice(0, count + 7));
        // pick in-branch first, then show cheapest → most expensive
        const picks = [...checked.filter(x => x.here > 0), ...checked.filter(x => !(x.here > 0))].slice(0, count).sort((a, b) => a.retail - b.retail);
        return { picks, relaxed };
    }

    async function openWizard() {
        const sh = makeSheet('ma-wiz-sheet', '🙋 ลูกค้าอยากได้อะไร', 560);
        sh.body.innerHTML = '<div class="ma-muted">กำลังโหลดข้อมูลสินค้า…</div>';
        sh.open();
        await loadStudy();
        if (!STUDY.loaded) { sh.body.innerHTML = '<div class="ma-muted">โหลดข้อมูลสินค้าไม่สำเร็จ ลองใหม่อีกครั้ง</div>'; return; }
        const groups = buildCatGroups();
        const st = { g: null, cats: null, shape: '', budget: 0, level: 1 };
        const back = to => `<button class="ma-btn" data-back="${to}" style="background:#f1f5f9;color:#334155;padding:7px 12px;font-size:13px;">← ย้อน</button>`;
        const bindBack = fns => sh.body.querySelectorAll('[data-back]').forEach(b => { b.onclick = fns[b.dataset.back]; });
        // shape options with stock in the chosen sub-category (guitar group only)
        const shapeOpts = () => st.g.e !== '🎸' ? [] : WIZ_SHAPES.map(s => ({ ...s, n: wizardPool({ cats: st.cats, shape: s.id }).length })).filter(s => s.n);
        const hasShape = () => shapeOpts().length > 0;
        const total = () => hasShape() ? 5 : 4;
        const head = (n, label, to) => `<div class="ma-row">${to ? back(to) : ''}<span class="ma-wiz-step">${n}/${total()} · ${label}</span></div>`;

        // one product row; ☆/⭐ on the right toggles "regular seller", the rest opens colors/branches
        const resRow = (x, i, extra = '') => `<div class="ma-res" data-i="${i}">${productThumb(x, '')}
            <div style="flex:1;min-width:0"><div class="ma-res-name">${esc(x.name)}</div>
            <div class="ma-res-meta"><b>${baht(x.retail)}</b>${extra}${tierChip(x.retail, x)}${stockChip(x)}</div></div>
            <span class="ma-res-act" data-br role="button" title="เช็คทุกสาขา">🏬</span>
            <span class="ma-res-star${STARS.has(x.key) ? ' on' : ''}" data-star="${i}" role="button" title="ตัวขายประจำ">${starIcon(x.key)}</span></div>`;
        const bindRows = (list, rerender) => sh.body.querySelectorAll('.ma-res').forEach(row => {
            const x = list[+row.dataset.i];
            row.onclick = e => {
                const star = e.target.closest('[data-star]');
                if (star) { stopEvt(e); toggleStar(x.key, x.name); star.textContent = starIcon(x.key); star.classList.toggle('on', STARS.has(x.key)); return; }
                if (e.target.closest('[data-br]')) {
                    stopEvt(e);
                    const next = row.nextElementSibling;
                    if (next && next.classList.contains('ma-br-row')) { next.remove(); return; }
                    const wrap = document.createElement('div');
                    wrap.className = 'ma-br-row';
                    row.insertAdjacentElement('afterend', wrap);
                    toggleBranchBox(wrap, x.key);
                    return;
                }
                NAV.returnTo = { id: 'ma-wiz-sheet', label: '🙋 ลูกค้าอยากได้อะไร' };
                openInDrawer(x);
            };
        });
        const starredIn = (cats, shapeId) => [...STARS].map(k => STUDY.byKey.get(k))
            .filter(p => p && (!cats || cats.has(catNorm(p.category))) && (!shapeId || shapeOf(p, shapeId)));

        const step1 = () => {
            const nStar = starredIn(null).length;
            sh.body.innerHTML = `<div class="ma-wiz-step">1 · ลูกค้ามองหาอะไร</div>
                <button class="ma-btn ma-star-all" data-starred>⭐ ตัวขายประจำ (${nStar})</button>
                <button class="ma-btn ma-need-all" data-needs>💬 แนะนำตามที่ลูกค้าบอก (${NEEDS.length})</button>
                <div class="ma-cat-grid">${groups.map((g, i) => `<button class="ma-cat-g" data-g="${i}" style="background:${g.bg};color:${g.c}">
                <span class="e">${g.e}</span><span class="t">${esc(g.t)}</span></button>`).join('')}</div>`;
            sh.body.querySelectorAll('[data-g]').forEach(b => { b.onclick = () => { st.g = groups[+b.dataset.g]; step2(); }; });
            sh.body.querySelector('[data-starred]').onclick = starredAll;
            sh.body.querySelector('[data-needs]').onclick = needsView;
        };

        // 💬 customer says → products I picked myself (💬 button on a product card). No name matching.
        // n.items = model names from the default list, shown as 🔎 chips that run a search. Stock fills in after first paint.
        const needsView = arg => {
            const qty = arg instanceof Map ? arg : null; // also called as a click handler (gets an Event)
            const list = [];
            if (!NEED_GROUPS.some(g => g.id === st.needG)) st.needG = 'el';
            const chips = `<div class="ma-chips ma-star-jump">${NEED_GROUPS.map(g => `<button class="ma-chip ma-chip-info${st.needG === g.id ? ' on' : ''}" data-ng="${g.id}">${g.t} ${NEEDS.filter(n => n.g === g.id).length}</button>`).join('')}</div>`;
            const cards = NEEDS.map((n, ni) => {
                if (n.g !== st.needG) return '';
                const picks = (n.picks || []).map(needProduct).map(x => (qty && qty.get(x.key)) || x);
                const hintList = (n.items || []).filter(t => !hintPicked(t, n.picks));
                const rows = picks.map(x => resRow(x, list.push(x) - 1)).join('');
                const hints = hintList.length ? `<div class="ma-need-hints"><span class="ma-need-why">ค้นรุ่น:</span>${hintList.map(t => `<button class="ma-chip ma-chip-info" data-hint="${esc(t)}">🔎 ${esc(t)}</button>`).join('')}</div>` : '';
                return `<div class="ma-need">
                    <div class="ma-need-head"><div class="ma-need-say">💬 ${esc(n.say)}</div>
                      <button class="ma-res-act" data-nedit="${ni}" title="แก้ไข">✏️</button><button class="ma-res-act" data-ndel="${ni}" title="ลบ">🗑️</button></div>
                    ${n.why ? `<div class="ma-need-why">เหตุผล: ${esc(n.why)}</div>` : ''}
                    ${rows || '<div class="ma-need-miss">ยังไม่ได้ใส่สินค้า — เปิดการ์ดสินค้าแล้วกด 💬 ใส่ในความต้องการลูกค้า</div>'}${hints}</div>`;
            }).join('');
            sh.body.innerHTML = `<div class="ma-row">${back('s1')}<span class="ma-wiz-step">💬 ลูกค้าบอกว่า… → แนะนำ</span></div>
                ${chips}${cards || '<div class="ma-muted">ยังไม่มีหัวข้อในกลุ่มนี้ กด ➕ เพิ่มได้เลย</div>'}
                <button class="ma-btn ma-primary" data-nadd>➕ เพิ่มความต้องการ</button>
                <button class="ma-btn ma-ghost" data-nreset>↺ คืนหัวข้อเริ่มต้น</button>`;
            bindRows(list, needsView);
            bindBack({ s1: step1 });
            sh.body.querySelectorAll('[data-hint]').forEach(b => { b.onclick = () => searchFor(b.dataset.hint); });
            sh.body.querySelectorAll('[data-ng]').forEach(b => { b.onclick = () => { st.needG = b.dataset.ng; needsView(); }; });
            sh.body.querySelectorAll('[data-nedit]').forEach(b => { b.onclick = () => needForm(+b.dataset.nedit); });
            sh.body.querySelectorAll('[data-ndel]').forEach(b => {
                b.onclick = () => {
                    const n = NEEDS[+b.dataset.ndel];
                    if (!confirm(`ลบ "${n.say}"?`)) return;
                    NEEDS.splice(+b.dataset.ndel, 1); saveNeeds(); needsView();
                };
            });
            sh.body.querySelector('[data-nadd]').onclick = () => needForm(-1);
            sh.body.querySelector('[data-nreset]').onclick = () => {
                if (!confirm(`คืนหัวข้อเริ่มต้น ${DEFAULT_NEEDS.length} ข้อ ทั้ง 3 กลุ่ม? (หัวข้อและสินค้าที่ใส่เองในเครื่องนี้จะหาย)`)) return;
                NEEDS = defaultNeeds(); saveNeeds(); needsView();
            };
            if (qty || !list.length) return;
            const token = sh.body.dataset.nv = String(Math.random());
            withHereQty(list.filter(x => STUDY.byKey.has(x.key))).then(arr => {
                if (sh.body.dataset.nv !== token || !sh.body.querySelector('.ma-need')) return; // user moved on
                const top = sh.body.scrollTop;
                needsView(new Map(arr.map(x => [x.key, x])));
                sh.body.scrollTop = top;
            }).catch(() => { });
        };
        // add (idx = -1) or edit one need: wording, reason, remove picked products, model-name hints
        const needForm = idx => {
            const n = idx >= 0 ? NEEDS[idx] : { g: st.needG || 'el', say: '', why: '', items: [], picks: [] };
            let picks = [...(n.picks || [])];
            sh.body.innerHTML = `<div class="ma-row">${back('nv')}<span class="ma-wiz-step">${idx >= 0 ? '✏️ แก้ไข' : '➕ เพิ่ม'}ความต้องการ</span></div>
                <div class="ma-form">
                  <label>กลุ่ม</label><select class="ma-input" id="ma-n-g">${NEED_GROUPS.map(g => `<option value="${g.id}"${n.g === g.id ? ' selected' : ''}>${g.t}</option>`).join('')}</select>
                  <label>ลูกค้าบอกว่า</label><input class="ma-input" id="ma-n-say" value="${esc(n.say)}" placeholder="เช่น ร็อก / เมทัล">
                  <label>เหตุผล (ไม่ใส่ก็ได้)</label><input class="ma-input" id="ma-n-why" value="${esc(n.why || '')}">
                  <label>สินค้าที่ใส่ไว้ (เพิ่มจากปุ่ม 💬 ในการ์ดสินค้า)</label><div id="ma-n-picks"></div>
                  <label>ชื่อรุ่นช่วยค้น 🔎 (บรรทัดละรุ่น ไม่ใส่ก็ได้)</label>
                  <textarea class="ma-input" id="ma-n-items" rows="3">${esc((n.items || []).join('\n'))}</textarea>
                  <div class="ma-err" id="ma-n-err" style="display:none"></div>
                  <button class="ma-btn ma-primary" id="ma-n-save">💾 บันทึก</button>
                </div>`;
            const $ = id => sh.body.querySelector(id);
            const paintPicks = () => {
                $('#ma-n-picks').innerHTML = picks.length ? picks.map((pk, i) => `<div class="ma-need-pick"><span>${esc(pk.name)}</span><button class="ma-res-act" data-unpick="${i}" title="เอาออก">✖</button></div>`).join('')
                    : '<div class="ma-need-why">ยังไม่มี</div>';
                $('#ma-n-picks').querySelectorAll('[data-unpick]').forEach(b => { b.onclick = () => { picks.splice(+b.dataset.unpick, 1); paintPicks(); }; });
            };
            paintPicks();
            bindBack({ nv: needsView });
            $('#ma-n-save').onclick = () => {
                const say = $('#ma-n-say').value.trim();
                const err = $('#ma-n-err');
                if (!say) { err.textContent = 'ใส่ว่าลูกค้าบอกว่าอะไร'; err.style.display = ''; return; }
                const item = { g: $('#ma-n-g').value, say, why: $('#ma-n-why').value.trim(), items: $('#ma-n-items').value.split('\n').map(x => x.trim()).filter(Boolean), picks };
                if (idx >= 0) NEEDS[idx] = item; else NEEDS.push(item);
                saveNeeds();
                st.needG = item.g;
                showToast('บันทึกแล้ว', '💾');
                needsView();
            };
        };
        // every starred product, grouped by category (A→Z), cheapest first inside each group
        const starredAll = async () => {
            sh.body.innerHTML = '<div class="ma-muted">กำลังเช็คของในสาขา…</div>';
            const found = await withHereQty(starredIn(null));
            const byCat = new Map();
            found.forEach(x => { const c = catNorm(x.category) || 'อื่นๆ'; if (!byCat.has(c)) byCat.set(c, []); byCat.get(c).push(x); });
            const cats = [...byCat.keys()].sort((a, b) => a.localeCompare(b, 'th'));
            const list = [];
            // each category is one block; the chips on top show only the chosen one (st.starCat survives re-renders after ☆)
            const html = cats.map(c => {
                const items = byCat.get(c).sort((a, b) => a.retail - b.retail);
                const rows = items.map(x => resRow(x, list.push(x) - 1)).join('');
                return `<div class="ma-star-cat" data-cat-sec="${esc(c)}"><div class="ma-res-sec">${esc(c)} · ${items.length} รุ่น</div>${rows}</div>`;
            }).join('');
            if (!cats.includes(st.starCat)) st.starCat = '';
            const chip = (c, label) => `<button class="ma-chip ma-chip-info${st.starCat === c ? ' on' : ''}" data-fcat="${esc(c)}">${label}</button>`;
            const filter = cats.length > 1 ? `<div class="ma-chips ma-star-jump">${chip('', `ทั้งหมด ${list.length}`)}${cats.map(c => chip(c, `${esc(c)} ${byCat.get(c).length}`)).join('')}</div>` : '';
            sh.body.innerHTML = `<div class="ma-row">${back('s1')}<span class="ma-wiz-step">⭐ ตัวขายประจำ ${list.length} รุ่น · ถูก → แพง</span></div>
                ${list.length ? filter + html : '<div class="ma-muted">ยังไม่มีตัวขายประจำ — กด ☆ ที่สินค้าในผลลัพธ์ หรือในหน้ารายละเอียดสินค้า</div>'}`;
            const applyFilter = () => {
                sh.body.querySelectorAll('[data-cat-sec]').forEach(sec => { sec.style.display = !st.starCat || sec.dataset.catSec === st.starCat ? '' : 'none'; });
                sh.body.querySelectorAll('[data-fcat]').forEach(b => b.classList.toggle('on', b.dataset.fcat === st.starCat));
            };
            sh.body.querySelectorAll('[data-fcat]').forEach(b => { b.onclick = () => { st.starCat = b.dataset.fcat; applyFilter(); }; });
            applyFilter();
            bindRows(list, starredAll);
            bindBack({ s1: step1 });
        };
        const step2 = () => {
            const g = st.g;
            sh.body.innerHTML = `<div class="ma-row">${back('s1')}<span class="ma-wiz-step">2 · ${g.e} แบบไหน</span></div>
                <div class="ma-cat-items">${g.list.filter(x => x.n).map(x => `<button class="ma-cat-i" data-cat="${esc(x.name)}" style="--c:${g.c};--bg:${g.bg}"><span>${esc(x.name)}</span><small>${x.n}</small></button>`).join('')}</div>`;
            sh.body.querySelectorAll('[data-cat]').forEach(b => { b.onclick = () => { st.cats = [b.dataset.cat]; st.shape = ''; if (hasShape()) stepShape(); else step3(); }; });
            bindBack({ s1: step1 });
        };
        const stepShape = () => {
            const opts = shapeOpts();
            sh.body.innerHTML = `${head(3, 'รูปแบบ', 's2')}
                <div class="ma-wiz-opts"><button class="ma-wiz-opt" data-shape=""><span style="font-size:24px">🎸</span><br>ปกติ<small>ทุกแบบ</small></button>
                ${opts.map(s => `<button class="ma-wiz-opt" data-shape="${s.id}"><span style="font-size:24px">${s.e}</span><br>${s.t}<small>${esc(s.d)} · ${s.n} รุ่น</small></button>`).join('')}</div>`;
            sh.body.querySelectorAll('[data-shape]').forEach(b => { b.onclick = () => { st.shape = b.dataset.shape; step3(); }; });
            bindBack({ s2: step2 });
        };
        const step3 = () => {
            const n = hasShape() ? 4 : 3;
            sh.body.innerHTML = `${head(n, 'งบประมาณ', hasShape() ? 'sShape' : 's2')}
                <div class="ma-wiz-opts">${WIZ_BUDGETS.map(b => `<button class="ma-wiz-opt" data-b="${b}">${b === 'max' ? '50k+' : b ? (b / 1000) + 'k' : '🤷 ไม่รู้'}${b && b !== 'max' ? '<small>±25%</small>' : ''}</button>`).join('')}</div>`;
            sh.body.querySelectorAll('[data-b]').forEach(b => { b.onclick = () => { const v = b.dataset.b; st.budget = v === 'max' ? 'max' : +v; step4(); }; });
            bindBack({ s2: step2, sShape: stepShape });
        };
        const step4 = () => {
            sh.body.innerHTML = `${head(total(), 'ระดับผู้เล่น', 's3')}
                <div class="ma-wiz-opts" style="grid-template-columns:repeat(2,1fr)">${WIZ_LEVELS.map((l, i) => `<button class="ma-wiz-opt" data-l="${i}"><span style="font-size:24px">${l[0]}</span><br>${l[1]}<small>${l[2]}</small></button>`).join('')}</div>`;
            sh.body.querySelectorAll('[data-l]').forEach(b => { b.onclick = () => { st.level = +b.dataset.l; results(); }; });
            bindBack({ s3: step3 });
        };
        const results = async () => {
            const lv = WIZ_LEVELS[st.level];
            const shape = st.shape && WIZ_SHAPES.find(s => s.id === st.shape);
            const bLabel = st.budget === 'max' ? '50k+' : st.budget ? baht(st.budget) : 'ไม่ระบุงบ';
            sh.body.innerHTML = `<div class="ma-muted">กำลังเช็คของในสาขา…</div>`;
            let res = { picks: [], relaxed: false };
            // starred products in this sub-category/shape (and budget range if one was given), cheapest first
            let starred = starredIn(new Set(st.cats), st.shape).filter(p => p.stock > 0);
            if (st.budget) {
                const [lo, hi] = st.budget === 'max' ? [40000, Infinity] : [st.budget * 0.75, st.budget * 1.25];
                starred = starred.filter(p => p.retail >= lo && p.retail <= hi);
            }
            try { [res, starred] = await Promise.all([wizardPicks(st), withHereQty(starred)]); } catch (e) { }
            starred.sort((a, b) => a.retail - b.retail);
            const starKeys = new Set(starred.map(x => x.key));
            const picks = res.picks.filter(x => !starKeys.has(x.key));
            const rows = [...starred, ...picks];
            sh.body.innerHTML = `<div class="ma-row">${back('s4')}<span class="ma-wiz-step">${st.g.e} ${esc(st.cats[0])}${shape ? ` · ${shape.e} ${shape.t}` : ''} · ${bLabel} · ${lv[0]} ${lv[1]}</span></div>
                ${starred.length ? `<div class="ma-res-sec">⭐ ตัวขายประจำ · ถูก → แพง</div>${starred.map((x, i) => resRow(x, i)).join('')}` : ''}
                ${res.relaxed ? `<div class="ma-muted" style="color:#b45309">${shape.e} ${shape.t} ไม่มีรุ่นที่ตรงงบ/ระดับ — แสดงทุกรุ่นที่มีแทน</div>` : ''}
                ${picks.length ? `${starred.length ? '<div class="ma-res-sec">💡 แนะนำเพิ่ม · ถูก → แพง</div>' : ''}${picks.map((x, i) => resRow(x, starred.length + i)).join('')}`
                    : (starred.length ? '' : '<div class="ma-muted">ไม่เจอสินค้าที่ตรงเงื่อนไข ลองเปลี่ยนงบหรือระดับ</div>')}
                <button class="ma-btn" data-restart style="background:#334155;color:#fff;">🔁 เริ่มใหม่</button>`;
            bindRows(rows, results);
            sh.body.querySelector('[data-restart]').onclick = step1;
            bindBack({ s4: step4 });
        };
        step1();
    }

    function openBudgetSheet() {
        const sh = makeSheet('ma-budget-sheet', '💰 งบลูกค้า (±15%)', 460);
        const presets = [3, 5, 8, 10, 15, 20, 25, 30, 40, 50];
        sh.body.innerHTML = `<div style="font-size:12.5px;color:#64748b;display:flex;gap:12px;justify-content:center;"><span>🟢 ในงบ</span><span>🟠 ต่ำกว่างบ</span><span>🔴 เกินงบ</span></div>
            <input class="ma-input" id="ma-budget-in" type="number" inputmode="numeric" placeholder="งบลูกค้า (บาท) แล้วกด Enter" style="font-size:18px;font-weight:700;text-align:center;">
            <div style="display:grid;grid-template-columns:repeat(5,1fr);gap:6px;">${presets.map(p => `<button class="ma-btn" data-v="${p * 1000}" style="background:#f1f5f9;color:#334155;padding:10px 0;font-size:13px;">${p}k</button>`).join('')}</div>
            <div class="ma-row"><button class="ma-btn" id="ma-budget-clear" style="flex:1;background:#fee2e2;color:#b91c1c;">ล้างงบ</button>
            <button class="ma-btn" id="ma-budget-ok" style="flex:2;background:#16a34a;color:#fff;">ใช้งบนี้</button></div>`;
        const inp = sh.body.querySelector('#ma-budget-in');
        inp.value = SESSION.budget || '';
        const apply = () => {
            const v = parseInt(inp.value, 10);
            SESSION.budget = isNaN(v) || v <= 0 ? 0 : v;
            sh.close(); processCards(); syncDock();
            if (SESSION.budget) showToast(`ตั้งงบ ${baht(SESSION.budget)}`, '💰');
        };
        inp.onkeydown = e => { if (e.key === 'Enter') apply(); };
        sh.body.querySelectorAll('[data-v]').forEach(b => { b.onclick = () => { inp.value = b.dataset.v; apply(); }; });
        sh.body.querySelector('#ma-budget-clear').onclick = () => { inp.value = ''; apply(); showToast('ล้างงบแล้ว', '🔄'); };
        sh.body.querySelector('#ma-budget-ok').onclick = apply;
        sh.open();
        setTimeout(() => inp.focus(), 100);
    }

    // last 10 products opened; tap = open that product's card (same as tapping a comparable)
    async function openRecentSheet() {
        const sh = makeSheet('ma-recent-sheet', '🕘 ดูล่าสุด (10 ตัว)', 520);
        sh.open();
        if (!RECENT.length) { sh.body.innerHTML = '<div class="ma-muted">ยังไม่มีรายการ เปิดดูรายละเอียดสินค้าแล้วจะถูกเก็บไว้ที่นี่</div>'; return; }
        const base = RECENT.slice(0, 10).map(r => {
            const p = cartProduct(r);
            return { ...(p || {}), key: p ? p.key : '', name: r.name, sku: r.sku || (p && p.sku) || '', retail: r.price || (p && p.retail) || 0, link: r.link || (p && p.link) || '', at: r.at };
        });
        const paint = list => {
            sh.body.innerHTML = '<div class="ma-muted">แตะเพื่อเปิดการ์ดสินค้า</div>' + list.map((x, i) => `<div class="ma-lad" data-i="${i}" role="button">${productThumb(x, '')}
                <div class="ma-lad-mid"><div class="ma-lad-name">${esc(x.name)}</div>
                  <div class="ma-res-meta"><b>${baht(x.retail)}</b>${x.key ? stockChip(x) : ''}<span class="ma-muted" style="font-size:12px">${new Date(x.at).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' })}</span></div></div>
                <span class="ma-res-act" data-copy role="button" title="คัดลอกชื่อ">📋</span></div>`).join('');
            sh.body.querySelectorAll('.ma-lad').forEach(row => {
                row.onclick = e => {
                    stopEvt(e);
                    const x = list[+row.dataset.i];
                    if (e.target.closest('[data-copy]')) {
                        copyText(x.name).then(ok => showToast(ok ? `คัดลอกแล้ว: ${x.name}` : 'คัดลอกไม่ได้', ok ? '📋' : '⚠️'));
                        return;
                    }
                    sh.close();
                    openInDrawer(x);
                };
            });
        };
        paint(base.map(x => ({ ...x, here: x.key ? undefined : null })));
        const withQty = await Promise.all(base.map(async x => x.key ? (await withHereQty([x]))[0] : x));
        if (sh.body.isConnected && sh.body.querySelector('.ma-lad')) paint(withQty);
    }

    function openSettingsSheet() {
        const sh = makeSheet('ma-settings-sheet', `⚙️ ตั้งค่า <small style="font-weight:400;color:#94a3b8;font-size:11px">v${VERSION}</small>`, 480);
        const branchSel = getSelectByOption(o => /📍/.test(o.text));
        const branches = branchSel ? [...branchSel.options].map(o => o.text.replace('📍', '').trim()).filter(t => t && t !== 'ทั้งบริษัท') : [];
        const st = { ok: '🟢 เชื่อมต่อ portal ปกติ', nologin: '🔴 ยังไม่ได้ล็อกอิน stock.musicarms.net — เปิด portal แล้วล็อกอิน', error: '🟠 ดึง portal ไม่สำเร็จ (จะลองใหม่)', idle: '⚪ ยังไม่เริ่มเช็ค' }[POLL.state] || POLL.state;
        sh.body.innerHTML = `
            <label style="font-size:13px;color:#475569;font-weight:600;">สาขาของฉัน</label>
            <input class="ma-input" id="ma-set-branch" list="ma-branch-list" value="${esc(CFG.branch)}">
            <datalist id="ma-branch-list">${branches.map(b => `<option value="${esc(b)}">`).join('')}</datalist>
            <label class="ma-switch"><span>🔔 เสียงเตือนเมื่อมีคนขอเช็คของ</span><input type="checkbox" id="ma-set-sound" ${CFG.sound ? 'checked' : ''}></label>
            <label class="ma-switch"><span>☀️ กันจอดับระหว่างเปิดหน้านี้</span><input type="checkbox" id="ma-set-wake" ${CFG.wake ? 'checked' : ''}></label>
            ${IS_SALES ? `<label class="ma-switch"><span>⬆️ เปิดหน้าแล้วเรียงราคาสูงก่อน</span><input type="checkbox" id="ma-set-sort" ${CFG.sortHigh ? 'checked' : ''}></label>` : ''}
            <div style="font-size:12.5px;background:#f8fafc;border-radius:12px;padding:10px;color:#334155;line-height:1.6;">
              ${st}<br>แท็บนี้${POLL.isLeader ? 'เป็นตัวหลักที่เช็ค portal' : 'รับข้อมูลจากแท็บหลัก'} · เช็คล่าสุด ${POLL.lastAt ? new Date(POLL.lastAt).toLocaleTimeString('th-TH') : '-'}<br>
              เสียง: ${audioReady() ? '🟢 พร้อม' : '🔴 ยังไม่ปลดล็อก (แตะหน้าจอ 1 ครั้ง)'} · จอ: ${wakeLock && !wakeLock.released ? '🟢 กันดับอยู่' : '⚪ ปกติ'}
            </div>
            ${IS_SALES ? `<button class="ma-btn" id="ma-set-tags" style="background:#fffbeb;color:#92400e;border:1px solid #fcd34d;">📋 คัดลอกป้ายรูปทรงที่ติดเอง (${Object.keys(SHAPE_TAGS).length} รุ่น)</button>` : ''}
            <div class="ma-row">
              <button class="ma-btn" id="ma-set-test" style="flex:1;background:#7c3aed;color:#fff;">🚨 ทดสอบเสียงเตือน</button>
              <button class="ma-btn" id="ma-set-save" style="flex:1;background:#16a34a;color:#fff;">บันทึก</button>
            </div>`;
        const tagBtn = sh.body.querySelector('#ma-set-tags');
        if (tagBtn) tagBtn.onclick = async () => { await loadStudy(); exportShapeTags(); };
        sh.body.querySelector('#ma-set-test').onclick = async () => {
            await unlockAudio();
            startAlarm([{ id: 'test-' + Date.now(), code: 'TEST', product_name: 'ทดสอบเสียงเตือน', asked_qty: 1, asker_name: 'ระบบ', asker_team: '-' }]);
            setTimeout(() => stopAlarm(), 7000);
        };
        sh.body.querySelector('#ma-set-save').onclick = async () => {
            const nb = sh.body.querySelector('#ma-set-branch').value.trim() || DEFAULT_CFG.branch;
            const changedBranch = nb !== CFG.branch;
            CFG.branch = nb;
            CFG.sound = sh.body.querySelector('#ma-set-sound').checked;
            CFG.wake = sh.body.querySelector('#ma-set-wake').checked;
            const s = sh.body.querySelector('#ma-set-sort'); if (s) CFG.sortHigh = s.checked;
            await saveCfg();
            if (CFG.wake) requestWake(); else releaseWake();
            if (!CFG.sound) stopAlarm();
            updateUnlockBar();
            sh.close();
            showToast('บันทึกแล้ว', '✅');
            if (changedBranch && IS_SALES) { document.querySelectorAll('.ma-chips').forEach(r => r.remove()); processCards(); }
        };
        sh.open();
    }

    // =====================================================================
    // 12.5 SALES: 🔍 own instant search over the product index
    //      (ignores the site's branch/promo filters; Thai brand spellings, SKU, variant SKU/barcode, small typos)
    // =====================================================================
    // Thai spellings -> the Latin word used in product names; matched anywhere in the query so glued Thai text works
    const THAI_ALIASES = [
        ['เฟนเดอร์', 'fender'], ['เฟนเดอ', 'fender'], ['เฟ็นเดอ', 'fender'], ['สไควเออร์', 'squier'], ['สไควเออ', 'squier'], ['สไควร์', 'squier'],
        ['ยามาฮ่า', 'yamaha'], ['ยามาฮา', 'yamaha'], ['ไอบาเนซ', 'ibanez'], ['ไอบาเนส', 'ibanez'], ['กิ๊บสัน', 'gibson'], ['กิบสัน', 'gibson'],
        ['อิพิโฟน', 'epiphone'], ['เอพิโฟน', 'epiphone'], ['อีพีโฟน', 'epiphone'], ['โรแลนด์', 'roland'], ['โรแลน', 'roland'], ['คาสิโอ', 'casio'],
        ['คอร์ก', 'korg'], ['มาร์แชล', 'marshall'], ['เทย์เลอร์', 'taylor'], ['เทเลอร์', 'taylor'], ['มาร์ติน', 'martin'], ['คอร์ท', 'cort'],
        ['ชัวร์', 'shure'], ['กุสต้า', 'gusta'], ['กัสต้า', 'gusta'], ['แมนติก', 'mantic'], ['คาซูกิ', 'kazuki'], ['เบอริงเกอร์', 'behringer'],
        ['เพิร์ล', 'pearl'], ['ทามะ', 'tama'], ['คาวาอิ', 'kawai'], ['คาวาย', 'kawai'], ['บอส', 'boss'], ['ซูม', 'zoom'], ['ฟ็อกซ์', 'fox'],
        ['สแตรท', 'strat'], ['สแตท', 'strat'], ['สตรัท', 'strat'], ['เทเล', 'tele'], ['เลสพอล', 'les paul'], ['เลสพอล์', 'les paul'],
        ['แปซิฟิก้า', 'pacifica'], ['พาซิฟิก้า', 'pacifica'], ['ปาซิฟิก้า', 'pacifica'], ['อูคูเลเล่', 'ukulele'], ['อูคูเลเล', 'ukulele'], ['ยูคูเลเล่', 'ukulele'],
    ].sort((a, b) => b[0].length - a[0].length);
    const PUNCT_RE = /[\s\-_.\/'"()+,:;]+/g;
    const searchNorm = s => String(s || '').toLowerCase().replace(/กีต้าร์/g, 'กีตาร์');
    const compact = s => s.replace(PUNCT_RE, '');
    function applyAliases(q) {
        THAI_ALIASES.forEach(([th, en]) => { if (q.includes(th)) q = q.split(th).join(' ' + en + ' '); });
        return q;
    }
    function lev(a, b, max) {
        if (Math.abs(a.length - b.length) > max) return max + 1;
        let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
        for (let i = 1; i <= a.length; i++) {
            const cur = [i];
            let best = i;
            for (let j = 1; j <= b.length; j++) {
                cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
                if (cur[j] < best) best = cur[j];
            }
            if (best > max) return max + 1;
            prev = cur;
        }
        return prev[b.length];
    }
    let SEARCH_INDEX = null;
    function searchIndex() {
        if (SEARCH_INDEX && SEARCH_INDEX.at === STUDY.at) return SEARCH_INDEX.list;
        const list = [...STUDY.byKey.values()].map(p => {
            const text = searchNorm(`${p.name} ${p.brand || ''} ${p.sku || ''} ${catNorm(p.category)}`);
            return { p, hay: compact(text), words: text.split(PUNCT_RE).filter(w => w.length >= 3 && /[a-z]/.test(w)) };
        });
        SEARCH_INDEX = { at: STUDY.at, list };
        return list;
    }
    // exact code: product SKU, or a variant SKU / barcode we have already loaded colors for
    function findByCode(raw) {
        const code = String(raw || '').trim();
        if (!code || /\s/.test(code)) return null;
        const p = STUDY.bySku.get(code);
        if (p) return p;
        const lc = code.toLowerCase();
        for (const [key, e] of VCACHE) {
            if ((e.variants || []).some(v => [v.sku, v.barcode].concat(v.barcodes || []).some(c => c && String(c).toLowerCase() === lc))) return STUDY.byKey.get(key) || null;
        }
        return null;
    }
    // every query word must match (substring, or a 1-2 letter typo of a Latin word); best matches first
    function searchProducts(raw, limit = 40) {
        const q = applyAliases(searchNorm(raw));
        const toks = q.split(/\s+/).map(compact).filter(Boolean);
        if (!toks.length) return [];
        const exact = findByCode(raw);
        const out = [];
        searchIndex().forEach(it => {
            let score = 0;
            for (const t of toks) {
                if (it.hay.includes(t)) { score += t.length >= 3 ? 3 : 2; if (it.words.some(w => w.startsWith(t))) score += 1; continue; }
                const max = t.length >= 7 ? 2 : 1;
                if (t.length >= 4 && /[a-z]/.test(t) && it.words.some(w => lev(t, w.slice(0, t.length + max), max) <= max)) { score += 1; continue; }
                return;
            }
            out.push({ p: it.p, score });
        });
        out.sort((a, b) => b.score - a.score || ((b.p.stock > 0) - (a.p.stock > 0)) || (b.p.salesQty || 0) - (a.p.salesQty || 0));
        const list = out.slice(0, limit).map(x => x.p);
        if (exact) return [exact, ...list.filter(p => p !== exact)].slice(0, limit);
        return list;
    }

    // open 🔍 search with a query already typed (used by the 🔎 model-name chips)
    function searchFor(q) {
        openSearchSheet();
        const inp = document.getElementById('ma-s-in');
        if (inp) { inp.value = q; inp.dispatchEvent(new Event('input', { bubbles: true })); }
    }

    function searchRow(p, i) {
        return `<button class="ma-srow${p.stock > 0 ? '' : ' out'}" data-i="${i}">${productThumb(p, '')}
            <div style="flex:1;min-width:0"><div class="n">${esc(p.name)}</div>
            <div class="m">${esc([p.brand, p.sku, catNorm(p.category)].filter(Boolean).join(' · '))}</div>
            <div class="p"><b>${baht(p.retail)}</b><span>${tierChip(p.retail, p)} <span data-stock>${stockChip(p)}</span></span></div></div></button>`;
    }

    // must stay synchronous up to input.focus() so iOS opens the keyboard
    function openSearchSheet() {
        const sh = makeSheet('ma-search-sheet', '🔍 ค้นหาสินค้า', 560);
        let inp = sh.body.querySelector('#ma-s-in');
        if (!inp) {
            sh.body.innerHTML = `<div class="ma-sbar"><input class="ma-input" id="ma-s-in" type="search" enterkeyhint="search" autocomplete="off"
                    placeholder="ชื่อ แบรนด์ (พิมพ์ไทยได้) รหัส บาร์โค้ด"></div>
                <div class="ma-legend"><span class="ma-chip ma-chip-here">มีในสาขา</span><span class="ma-chip ma-chip-other">มีสาขาอื่น</span><span class="ma-chip ma-chip-none">หมดทุกสาขา</span></div>
                <div id="ma-s-res" style="display:flex;flex-direction:column;gap:8px;"></div>`;
            inp = sh.body.querySelector('#ma-s-in');
            const run = debounce(() => renderSearch(sh, inp.value), 120);
            inp.addEventListener('input', run);
            inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } });
        }
        sh.open();
        inp.focus();
        inp.select();
        renderSearch(sh, inp.value);
    }

    let SEARCH_SEQ = 0;
    async function renderSearch(sh, raw) {
        const box = sh.body.querySelector('#ma-s-res');
        const seq = ++SEARCH_SEQ;
        if (!STUDY.loaded) {
            box.innerHTML = '<div class="ma-muted">กำลังโหลดข้อมูลสินค้า…</div>';
            await loadStudy();
            if (seq !== SEARCH_SEQ) return;
            if (!STUDY.loaded) { box.innerHTML = '<div class="ma-muted">โหลดข้อมูลสินค้าไม่สำเร็จ ลองใหม่อีกครั้ง</div>'; return; }
        }
        const q = String(raw || '').trim();
        let list, head;
        if (!q) {
            list = RECENT.map(r => STUDY.bySku.get(r.sku) || STUDY.byName.get(r.name)).filter(Boolean);
            head = list.length ? '<div class="ma-shint">🕘 ดูล่าสุด</div>' : '<div class="ma-shint">พิมพ์ได้ทั้ง "เฟนเดอร์ สแตท", "pac112", รหัสสินค้า หรือบาร์โค้ด (บาร์โค้ดหาเจอเฉพาะรุ่นที่เคยโหลดสีแล้ว)</div>';
        } else {
            list = searchProducts(q);
            head = `<div class="ma-shint">${list.length ? `เจอ ${list.length}${list.length >= 40 ? '+' : ''} รุ่น · ตัวที่มีในสาขาขึ้นก่อน` : `ไม่เจอ "${esc(q)}"`}</div>`;
        }
        const rows = list.map(p => ({ ...p, here: cachedVariants(p.key) ? hereQtyOf(cachedVariants(p.key).variants) : undefined }));
        const paint = () => {
            box.innerHTML = head + rows.map(searchRow).join('')
                + (q ? `<button class="ma-btn ma-ghost" data-site>🔎 ค้น "${esc(q)}" ในหน้าเว็บแทน</button>` : '');
            // tap = open the product's card; the card gets a ← back button to these results
            box.querySelectorAll('.ma-srow').forEach(b => {
                b.onclick = () => {
                    NAV.returnTo = { id: 'ma-search-sheet', label: '🔍 ผลค้นหา' };
                    openInDrawer(rows[+b.dataset.i]);
                };
            });
            const site = box.querySelector('[data-site]');
            if (site) site.onclick = () => searchInSite({ name: q, here: 1 });
        };
        paint();
        // check my-branch stock for the top rows, then float in-branch ones up (stable within each group)
        const top = rows.slice(0, 15);
        await Promise.all(top.map(async x => {
            if (x.here !== undefined || !(x.stock > 0)) { if (x.here === undefined) x.here = 0; return; }
            try { x.here = hereQtyOf(await getVariants(x.key, VARIANT_STALE_MS)); } catch (e) { x.here = 0; }
        }));
        if (seq !== SEARCH_SEQ || !box.isConnected) return;
        const sortedTop = [...top.filter(x => x.here > 0), ...top.filter(x => !(x.here > 0))];
        rows.splice(0, top.length, ...sortedTop);
        rows.forEach(x => { if (x.here === undefined) x.here = null; }); // not checked: neutral chip, tap shows branches
        paint();
    }

    // =====================================================================
    // 12.6 SALES: 🕒 customers who went to think it over (this device only)
    // =====================================================================
    const WAIT_DUE_DAYS = 3;
    const WAIT_NEWS = new Map(); // wait id -> [{ key, text }] good news found on the last check
    const daysSince = t => Math.floor((Date.now() - t) / 86400000);
    const ageText = d => d <= 0 ? 'วันนี้' : d === 1 ? 'เมื่อวาน' : `${d} วันแล้ว`;
    const waitBase = w => Math.max(w.at || 0, w.pingAt || 0);
    const waitDue = w => daysSince(waitBase(w)) >= WAIT_DUE_DAYS;
    const waitAttention = () => WAITS.filter(w => waitDue(w) || (WAIT_NEWS.get(w.id) || []).length).length;

    function openWaitForm(products) {
        const items = (products || []).filter(p => p && p.key);
        const sh = makeSheet('ma-wait-form', '🕒 จดลูกค้าที่ขอไปคิดก่อน', 520);
        sh.body.innerHTML = `<div class="ma-form">
              <label for="ma-w-nick">ชื่อเล่น / จำลูกค้ายังไง *</label>
              <input class="ma-input" id="ma-w-nick" placeholder="น้องต้น เสื้อแดง มากับลูก">
              <div class="ma-err" id="ma-w-err" style="display:none">ใส่ชื่อเล่นก่อน จะได้จำได้ว่าใคร</div>
              <label for="ma-w-budget">งบ (ถ้ารู้)</label>
              <input class="ma-input" id="ma-w-budget" type="number" inputmode="numeric" placeholder="6000">
              <label for="ma-w-note">โน้ต</label>
              <input class="ma-input" id="ma-w-note" placeholder="ซื้อให้ลูกวันเกิด อยากได้สีฟ้า">
              <label>สินค้าที่ลูกค้าสนใจ</label>
              ${items.length ? items.map((p, i) => `<label class="ma-switch"><span>${esc(p.name)} · ${baht(p.retail)}</span><input type="checkbox" data-wi="${i}" checked></label>`).join('')
                : '<div class="ma-muted">ไม่มีสินค้าติดมา — เก็บสินค้าลงตะกร้าก่อน แล้วจดจากในตะกร้า หรือจดแค่ชื่อกับโน้ตก็ได้</div>'}
              <button class="ma-btn ma-primary" id="ma-w-save">💾 จดไว้</button></div>`;
        sh.open();
        const nick = sh.body.querySelector('#ma-w-nick');
        const err = sh.body.querySelector('#ma-w-err');
        nick.oninput = () => { err.style.display = 'none'; };
        setTimeout(() => nick.focus(), 100);
        const saveBtn = sh.body.querySelector('#ma-w-save');
        saveBtn.onclick = async () => {
            const name = nick.value.trim();
            if (!name) { err.style.display = 'block'; nick.focus(); return; }
            if (saveBtn.dataset.busy) return; // double tap on a phone must not record the customer twice
            saveBtn.dataset.busy = '1';
            saveBtn.textContent = 'กำลังจด…';
            const chosen = items.filter((p, i) => { const c = sh.body.querySelector(`[data-wi="${i}"]`); return c && c.checked; });
            const withHere = await withHereQty(chosen);
            WAITS.unshift({
                id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), nick: name,
                budget: parseInt(sh.body.querySelector('#ma-w-budget').value, 10) || 0,
                note: sh.body.querySelector('#ma-w-note').value.trim(), at: Date.now(), pingAt: 0,
                items: withHere.map(x => ({ key: x.key, name: x.name, retail: x.retail || 0, here: x.here || 0 })),
            });
            saveWaits(); syncDock(); sh.close();
            showToast(`จดแล้ว: ${name} — ดูได้ที่ ⋯ → 🕒 รอคิด`, '🕒');
        };
    }

    // compare each saved product with now: back in my branch, price drop, sold out here
    async function checkWait(w) {
        const res = await Promise.all((w.items || []).map(async it => {
            const p = STUDY.byKey.get(it.key);
            let here = null;
            try { here = hereQtyOf(await getVariants(it.key, VARIANT_TTL_MS)); } catch (e) { }
            const notes = [];
            if (here > 0 && !(it.here > 0)) notes.push({ good: true, text: `ของเข้าสาขาแล้ว ×${here}` });
            if (here === 0 && it.here > 0) notes.push({ good: false, text: 'ในสาขาหมดแล้ว' });
            if (p && it.retail && p.retail < it.retail) notes.push({ good: true, text: `ราคาลด ${baht(it.retail - p.retail)}` });
            if (p && it.retail && p.retail > it.retail) notes.push({ good: false, text: `ราคาขึ้น ${baht(p.retail - it.retail)}` });
            return { it, p, here, notes };
        }));
        WAIT_NEWS.set(w.id, res.flatMap(r => r.notes.filter(n => n.good)));
        return res;
    }
    async function refreshWaitNews() {
        if (!WAITS.length) return;
        await loadStudy();
        for (const w of WAITS.slice(0, 30)) { try { await checkWait(w); } catch (e) { } }
        syncDock();
    }

    async function openWaitSheet() {
        const sh = makeSheet('ma-wait-sheet', '🕒 ลูกค้ารอคิด', 560);
        sh.open();
        sh.body.innerHTML = '<div class="ma-muted">กำลังเช็คของและราคาล่าสุด…</div>';
        await loadStudy();
        const checked = await Promise.all(WAITS.map(async w => ({ w, res: await checkWait(w).catch(() => []) })));
        const rank = x => (WAIT_NEWS.get(x.w.id) || []).length ? 0 : waitDue(x.w) ? 1 : 2;
        checked.sort((a, b) => rank(a) - rank(b) || waitBase(b.w) - waitBase(a.w));
        const itemHtml = r => {
            const stock = r.here > 0 ? `<span style="color:#166534">มี ${r.here} ในสาขา</span>`
                : r.p && r.p.stock > 0 ? '<span style="color:#92400e">มีสาขาอื่น</span>' : '<span style="color:#64748b">หมด</span>';
            const notes = r.notes.map(n => `<span style="color:${n.good ? '#166534' : '#b91c1c'}">${esc(n.text)}</span>`).join(' · ');
            return `<div class="ma-wait-item" data-key="${esc(r.it.key)}"><span>${esc(r.it.name)}<br><small style="color:#64748b">${baht(r.p ? r.p.retail : r.it.retail)}</small></span>
                <span class="r">${stock}${notes ? `<br><small>${notes}</small>` : ''}</span></div>`;
        };
        sh.body.innerHTML = `<button class="ma-btn ma-primary" data-new>➕ จดลูกค้าใหม่${CART.length ? ` (ของในตะกร้า ${CART.length})` : ''}</button>
            ${checked.length ? '' : '<div class="ma-muted" style="text-align:center;padding:16px 0">ยังไม่มีลูกค้ารอคิด<br>ลูกค้าบอกว่า "ขอไปคิดก่อน" กด 🕒 ในหน้าสินค้าหรือในตะกร้า แล้วจดไว้</div>'}
            ${checked.map(({ w, res }) => {
                const news = (WAIT_NEWS.get(w.id) || []).length, due = waitDue(w), d = daysSince(waitBase(w));
                const tag = news ? '✨ มีข่าวดีไปบอกลูกค้า' : due ? `${ageText(d)} · ควรทัก` : (w.pingAt ? `ทักล่าสุด${ageText(d)}` : `จด${ageText(d)}`);
                return `<div class="ma-wait-card${news ? ' news' : due ? ' due' : ''}" data-id="${esc(w.id)}">
                    <div class="ma-wait-head"><b>${esc(w.nick)}</b><small>${tag}</small></div>
                    ${w.budget || w.note ? `<div class="ma-wait-note">${w.budget ? `งบ ${baht(w.budget)}` : ''}${w.budget && w.note ? ' · ' : ''}${esc(w.note || '')}</div>` : ''}
                    ${res.map(itemHtml).join('')}
                    <div class="ma-wait-acts" style="grid-template-columns:repeat(2,1fr)">
                      <button class="ma-btn ma-ghost" data-act="ping">💬 ทักแล้ว</button>
                      <button class="ma-btn ma-ghost" data-act="cart">🛒 ใส่ตะกร้า</button>
                      <button class="ma-btn" data-act="sold" style="background:#dcfce7;color:#166534">🎉 ขายได้แล้ว</button>
                      <button class="ma-btn ma-danger" data-act="del">🗑️ ลบ</button>
                    </div></div>`;
            }).join('')}`;
        sh.body.querySelector('[data-new]').onclick = () => openWaitForm(CART.map(cartProduct).filter(Boolean));
        sh.body.querySelectorAll('.ma-wait-card').forEach(card => {
            const w = WAITS.find(x => x.id === card.dataset.id);
            card.onclick = e => {
                const item = e.target.closest('[data-key]');
                if (item) { const p = STUDY.byKey.get(item.dataset.key); if (p) openProductSheet(p); return; }
                const b = e.target.closest('[data-act]');
                if (!b || !w) return;
                const act = b.dataset.act;
                if (act === 'ping') {
                    // the customer has been told: today's stock/price becomes the new baseline, so the same news doesn't come back
                    const entry = checked.find(c => c.w === w);
                    (entry ? entry.res : []).forEach(r => {
                        if (r.here !== null) r.it.here = r.here;
                        if (r.p && r.p.retail) r.it.retail = r.p.retail;
                    });
                    w.pingAt = Date.now(); WAIT_NEWS.delete(w.id);
                    showToast(`ทัก ${w.nick} แล้ว — จะเตือนอีกใน ${WAIT_DUE_DAYS} วัน`, '💬');
                }
                else if (act === 'cart') {
                    let n = 0;
                    w.items.forEach(it => {
                        const p = STUDY.byKey.get(it.key);
                        if (!p || CART.some(c => c.name === p.name)) return;
                        CART.push({ name: p.name, sku: p.sku, price: p.retail, link: p.link || '', key: p.key, category: p.category, img: p.img || '', brand: p.brand || '', qty: 1, variantSku: '', at: Date.now() });
                        n++;
                    });
                    saveCart(); syncCartButton();
                    showToast(n ? `ใส่ตะกร้า ${n} รายการ` : 'อยู่ในตะกร้าครบแล้ว', '🛒');
                    syncDock();
                    return;
                }
                else if (act === 'sold') { WAITS = WAITS.filter(x => x !== w); showToast(`ปิดการขาย ${w.nick} 🎉`, '🎉'); }
                else if (act === 'del') { if (!confirm(`ลบ "${w.nick}" ออกจากรายการรอคิด?`)) return; WAITS = WAITS.filter(x => x !== w); }
                saveWaits(); syncDock(); openWaitSheet();
            };
        });
    }

    // =====================================================================
    // 12.7 ⋯ more sheet (less-used tools, alarm state)
    // =====================================================================
    function bellAction() {
        if (ALARM.active || ALARM.ids.size) { stopAlarm(); return; }
        if (!audioReady()) { unlockAudio(); return; }
        if (POLL.pending.length) showAlarmBanner(POLL.pending);
        else showToast(`ไม่มีคำขอค้าง · เสียงพร้อม${POLL.state === 'nologin' ? ' · ⚠️ หลุดล็อกอิน portal' : ''}`, '🔔');
    }
    const bellProblem = () => POLL.state === 'nologin' || POLL.state === 'error';

    // every product name in the site's list as it is loaded now, one per line (must run inside the tap for iOS clipboard)
    function copyAllNames() {
        const names = [...new Set(siteCards().map(c => readCard(c).name).filter(Boolean))];
        if (!names.length) { showToast('ยังไม่มีสินค้าในหน้า', 'ℹ️'); return; }
        copyText(names.join('\n')).then(ok => showToast(ok ? `คัดลอกชื่อ ${names.length} รุ่นแล้ว (เฉพาะที่โหลดในหน้า)` : 'คัดลอกไม่ได้', ok ? '📋' : '⚠️'));
    }

    function openMoreSheet() {
        const sh = makeSheet('ma-more-sheet', '⋯ เพิ่มเติม', 520);
        const n = POLL.pending.length;
        const waitN = waitAttention();
        const bellSub = n ? `ค้าง ${n} ใบ` : POLL.state === 'nologin' ? 'หลุดล็อกอิน portal' : !CFG.sound ? 'ปิดเสียงอยู่' : audioReady() ? 'เสียงพร้อม' : 'แตะเพื่อเปิดเสียง';
        sh.body.innerHTML = `<div class="ma-more-grid">
              <button class="ma-more-btn${n || bellProblem() ? ' warn' : ''}" data-act="bell"><span class="i">${CFG.sound ? (audioReady() ? '🔔' : '🔕') : '🔇'}</span>เช็คของ<small>${esc(bellSub)}</small></button>
              <button class="ma-more-btn" data-act="search"><span class="i">🔍</span>ค้นหา<small>ชื่อไทย / รหัส / บาร์โค้ด</small></button>
              <button class="ma-more-btn${waitN ? ' warn' : ''}" data-act="wait"><span class="i">🕒</span>รอคิด<small>${WAITS.length ? `${WAITS.length} คน${waitN ? ` · ควรทัก ${waitN}` : ''}` : 'ลูกค้าขอไปคิดก่อน'}</small>${waitN ? `<span class="ma-badge">${waitN}</span>` : ''}</button>
              <button class="ma-more-btn${SESSION.budget ? ' on' : ''}" data-act="budget"><span class="i">💰</span>งบลูกค้า<small>${SESSION.budget ? baht(SESSION.budget) : 'ยังไม่ตั้ง'}</small></button>
              <button class="ma-more-btn" data-act="copyall"><span class="i">📋</span>คัดลอกชื่อ<small>ทุกตัวในหน้า (${siteCards().length})</small></button>
              <button class="ma-more-btn" data-act="settings"><span class="i">⚙️</span>ตั้งค่า<small>v${VERSION}</small></button>
            </div>
            <div style="font-size:13px;font-weight:600;color:#334155">ความหมายสี</div>
            <div class="ma-legend"><span class="ma-chip ma-chip-here">มีในสาขา</span><span class="ma-chip ma-chip-other">มีสาขาอื่น</span><span class="ma-chip ma-chip-none">หมดทุกสาขา</span>
              <span class="ma-chip ma-chip-t1">฿ ประหยัด</span><span class="ma-chip ma-chip-t2">฿฿ กลาง</span><span class="ma-chip ma-chip-t3">฿฿฿ พรีเมียม</span>
              <span class="ma-chip ma-ai" style="border:none">ปุ่มม่วง = AI</span></div>`;
        sh.body.querySelectorAll('[data-act]').forEach(b => {
            b.onclick = () => {
                const act = b.dataset.act;
                sh.close();
                if (act === 'bell') bellAction();
                else if (act === 'search') openSearchSheet();
                else if (act === 'wait') openWaitSheet();
                else if (act === 'budget') openBudgetSheet();
                else if (act === 'copyall') copyAllNames();
                else if (act === 'settings') openSettingsSheet();
            };
        });
        sh.open();
    }

    function toggleBranch() {
        const sel = getSelectByOption(o => o.text.includes(CFG.branch));
        if (!sel) { showToast(`ไม่เจอสาขา "${CFG.branch}" ในตัวเลือก`, '⚠️'); return; }
        const cur = sel.options[sel.selectedIndex].text;
        if (cur.includes(CFG.branch)) {
            const all = [...sel.options].find(o => /ทั้งบริษัท|ทั้งหมด/.test(o.text)) || sel.options[0];
            setReactValue(sel, all.value);
            showToast('ดูสต๊อกทั้งบริษัท', '🏢');
        } else {
            setReactValue(sel, [...sel.options].find(o => o.text.includes(CFG.branch)).value);
            showToast(`กรองเฉพาะสาขา "${CFG.branch}"`, '📍');
        }
        setTimeout(syncDock, 300);
    }

    // เปิดหน้าครั้งแรก: เลือกสาขา + เรียงราคาสูง (ครั้งเดียว)
    function initialFilters() {
        let tries = 0;
        const t = setInterval(() => {
            tries++;
            const selects = document.querySelectorAll('select');
            if (selects.length) {
                const bSel = getSelectByOption(o => o.text.includes(CFG.branch));
                if (bSel && !bSel.options[bSel.selectedIndex].text.includes(CFG.branch)) {
                    setReactValue(bSel, [...bSel.options].find(o => o.text.includes(CFG.branch)).value);
                }
                if (CFG.sortHigh) {
                    const sSel = getSelectByOption(o => /ราคาสูง/.test(o.text));
                    if (sSel) { const o = [...sSel.options].find(x => /ราคาสูง/.test(x.text)); if (o && sSel.value !== o.value) setReactValue(sSel, o.value); }
                }
                clearInterval(t);
            }
            if (tries > 10) clearInterval(t);
        }, 500);
    }

    // =====================================================================
    // 13. FLOATING DOCK
    // =====================================================================
    function createDock() {
        if (document.getElementById('ma-dock')) return;
        const d = document.createElement('div');
        d.id = 'ma-dock';
        d.className = 'ma-ui';
        // one row, icon + word; less-used tools live in ⋯ (sales). Draggable.
        const fab = (act, icon, label) => `<button class="ma-fab" data-act="${act}"><span class="i">${icon}</span><span class="l">${label}</span></button>`;
        d.innerHTML = IS_SALES
            ? fab('branch', '📍', 'สาขาฉัน') + fab('wizard', '🙋', 'ช่วยเลือก') + fab('cart', '🛒', 'ตะกร้า') + fab('recent', '🕘', 'ล่าสุด') + fab('cat', '🗂️', 'หมวด') + fab('more', '⋯', 'เพิ่มเติม')
            : fab('bell', '🔔', 'เช็คของ') + fab('settings', '⚙️', 'ตั้งค่า');
        document.body.appendChild(d);

        // ลากได้ (mouse + touch)
        let dragging = false, moved = false, sx = 0, sy = 0;
        const pt = e => e.touches ? e.touches[0] : e;
        const start = e => { const p = pt(e); sx = p.clientX; sy = p.clientY; dragging = true; moved = false; };
        const move = e => {
            if (!dragging) return;
            const p = pt(e);
            const dx = p.clientX - sx, dy = p.clientY - sy;
            if (!moved && Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
            moved = true;
            e.preventDefault();
            const r = d.getBoundingClientRect();
            d.style.transform = 'none'; d.style.bottom = 'auto';
            d.style.left = Math.max(0, Math.min(window.innerWidth - r.width, r.left + dx)) + 'px';
            d.style.top = Math.max(0, Math.min(window.innerHeight - r.height, r.top + dy)) + 'px';
            d.style.right = 'auto';
            sx = p.clientX; sy = p.clientY;
        };
        const end = () => { dragging = false; };
        d.addEventListener('touchstart', start, { passive: true });
        d.addEventListener('touchmove', move, { passive: false });
        d.addEventListener('touchend', end);
        d.addEventListener('mousedown', start);
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', end);

        d.addEventListener('click', e => {
            const b = e.target.closest('[data-act]');
            if (!b || moved) return;
            stopEvt(e);
            const act = b.dataset.act;
            if (act === 'bell') bellAction();
            else if (act === 'search') openSearchSheet();
            else if (act === 'branch') toggleBranch();
            else if (act === 'wizard') openWizard();
            else if (act === 'cart') openCartSheet();
            else if (act === 'recent') openRecentSheet();
            else if (act === 'wait') openWaitSheet();
            else if (act === 'cat') openCategorySheet();
            else if (act === 'more') { if (ALARM.active) stopAlarm(); openMoreSheet(); }
            else if (act === 'settings') openSettingsSheet();
        });
        syncDock();
    }

    function syncDock() {
        const d = document.getElementById('ma-dock');
        if (!d) return;
        const badge = n => n ? `<span class="ma-badge">${n}</span>` : '';
        const set = (act, icon, label, extra = '') => { const b = d.querySelector(`[data-act=${act}]`); if (b) setHTML(b, `<span class="i">${icon}</span><span class="l">${label}</span>${extra}`); return b; };
        const n = POLL.pending.length;
        // alarm state: on the stock site the bell sits on the dock; on sales it rolls up into ⋯
        const problemDot = bellProblem() ? '<span class="ma-dot" style="background:#ef4444"></span>' : '';
        const bell = set('bell', CFG.sound ? (audioReady() ? '🔔' : '🔕') : '🔇', 'เช็คของ', badge(n) + problemDot);
        if (bell) bell.title = POLL.state === 'nologin' ? 'หลุดล็อกอิน stock.musicarms.net' : `คำขอค้าง ${n} ใบ`;
        const bSel = IS_SALES && getSelectByOption(o => o.text.includes(CFG.branch));
        if (bSel) {
            const mine = bSel.options[bSel.selectedIndex].text.includes(CFG.branch);
            const bb = set('branch', mine ? '📍' : '🏢', mine ? 'สาขาฉัน' : 'ทั้งบริษัท');
            if (bb) { bb.classList.toggle('on', mine); bb.title = mine ? `กรองเฉพาะ ${CFG.branch} — แตะเพื่อดูทั้งบริษัท` : 'ดูทั้งบริษัท — แตะเพื่อกลับสาขาฉัน'; }
        }
        const more = set('more', '⋯', 'เพิ่มเติม', badge(n + (IS_SALES ? waitAttention() : 0)) + problemDot);
        if (more) more.title = [n ? `คำขอเช็คของค้าง ${n} ใบ` : '', IS_SALES && waitAttention() ? `ลูกค้ารอคิดที่ควรทัก ${waitAttention()} คน` : ''].filter(Boolean).join(' · ') || 'เครื่องมืออื่น';
        set('cart', '🛒', 'ตะกร้า', badge(CART.length));
    }

    // =====================================================================
    // 13.5 STOCK: ปุ่ม 🖼️ ค้นรูปสินค้าใน Google (นับเปิดของ / ของต้องส่ง / คำขอเช็คของ)
    // =====================================================================
    function cleanForImageSearch(name) {
        return String(name || '')
            .replace(/\([^)]*\)/g, ' ')          // ตัดของแถมในวงเล็บ เช่น (กระเป๋า DC015)
            .replace(/\b\d+\s*pcs\.?/gi, ' ')    // ตัด 2pcs.
            .replace(/\s+/g, ' ').trim();
    }
    function openImageSearch(name) {
        const q = cleanForImageSearch(name);
        if (!q) return;
        window.open('https://www.google.com/search?udm=2&q=' + encodeURIComponent(q), '_blank', 'noopener');
    }
    function makeImgBtn(name) {
        // ใช้ span แทน button เพราะบางแถวของเว็บเป็น <button> อยู่แล้ว (ซ้อน button ไม่ได้)
        const b = document.createElement('span');
        b.className = 'ma-img-btn ma-ui';
        b.setAttribute('role', 'button');
        b.title = 'ค้นรูปใน Google: ' + cleanForImageSearch(name);
        b.textContent = '🖼️';
        b.dataset.name = name;
        ['pointerdown', 'mousedown', 'touchstart'].forEach(ev => b.addEventListener(ev, e => e.stopPropagation(), { passive: true }));
        b.addEventListener('click', e => { stopEvt(e); openImageSearch(b.dataset.name); });
        return b;
    }

    // ---- 📋 copy a name the sales site's search can find (it matches product names, not variant codes/barcodes)
    const LATIN_WORD_RE = /[A-Za-z0-9][A-Za-z0-9.\-\/+]*/g;
    const latinWords = s => String(s || '').match(LATIN_WORD_RE) || [];
    const nameTokens = s => latinWords(s).map(t => t.toLowerCase().replace(/\.$/, ''));
    const tokenWeight = t => /[a-z]/.test(t) && /\d/.test(t) && t.length >= 4 ? 2 : 1; // model codes count double
    let NAME_INDEX = null;
    function salesNameFor(askName, code) {
        if (!STUDY.loaded) return null;
        const bySku = code && STUDY.bySku.get(String(code).trim());
        if (bySku) return bySku.name;
        if (!NAME_INDEX || NAME_INDEX.at !== STUDY.at) NAME_INDEX = { at: STUDY.at, list: [...STUDY.byKey.values()].map(p => ({ p, t: new Set(nameTokens(p.name)) })) };
        const at = [...new Set(nameTokens(cleanForImageSearch(askName)))];
        const total = at.reduce((s, t) => s + tokenWeight(t), 0);
        let best = null, score = 0;
        NAME_INDEX.list.forEach(({ p, t }) => {
            let hit = 0, n = 0;
            at.forEach(x => { if (t.has(x)) { hit += tokenWeight(x); n++; } });
            if (hit < Math.min(2, total) || hit * 2 < total) return;
            const sc = hit * 10 - (t.size - n) + (p.stock > 0 ? 1 : 0);
            if (sc > score) { score = sc; best = p; }
        });
        return best ? best.name : null;
    }

    function copyText(text) {
        try { if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text).then(() => true, () => legacyCopy(text)); } catch (e) { }
        return Promise.resolve(legacyCopy(text));
    }
    function legacyCopy(text) {
        const ta = document.createElement('textarea');
        ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
        document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, text.length);
        let ok = false; try { ok = document.execCommand('copy'); } catch (e) { }
        ta.remove();
        return ok;
    }

    function makeCopyBtn(name, code) {
        const b = document.createElement('span');
        b.className = 'ma-img-btn ma-ui';
        b.setAttribute('role', 'button');
        b.title = 'คัดลอกชื่อไว้ค้นในหน้าขาย';
        b.textContent = '📋';
        ['pointerdown', 'mousedown', 'touchstart'].forEach(ev => b.addEventListener(ev, e => e.stopPropagation(), { passive: true }));
        b.addEventListener('click', e => {
            stopEvt(e);
            // must stay synchronous up to copyText (iOS only allows clipboard writes inside the tap)
            const matched = salesNameFor(name, code);
            const cleaned = cleanForImageSearch(name);
            const text = matched || latinWords(cleaned).slice(0, 2).join(' ') || cleaned;
            copyText(text).then(ok => {
                if (!ok) { showToast('คัดลอกไม่ได้ — กดค้างที่ชื่อแล้วเลือกคัดลอกแทน', '⚠️'); return; }
                showToast(matched ? `คัดลอกแล้ว: ${text}` : `ไม่เจอชื่อตรงในหน้าขาย คัดลอกคำค้นแทน: ${text}`, matched ? '📋' : '🔎');
            });
        });
        return b;
    }

    function processImageButtons() {
        if (!IS_STOCK) return;
        // แถวสินค้าแบบ [SKU font-mono] + [ชื่อ .truncate] (หน้านับเปิดของ, ของต้องส่ง)
        document.querySelectorAll('.font-mono').forEach(mono => {
            if (mono.closest('.ma-ui') || mono.closest('#ma-portal-summary')) return;
            const box = mono.closest('.min-w-0');
            if (!box) return;
            // ชื่อสินค้า = ลูกของ box ที่เป็น .truncate หรือ .line-clamp-* (หน้าหลังรับงานใช้ line-clamp-2)
            const nameEl = [...box.children].find(c => c !== mono && !c.contains(mono) && /(^|\s)(truncate|line-clamp-\d)(\s|$)/.test(c.className || ''));
            if (!nameEl) return;
            const name = nameEl.textContent.trim();
            if (!name) return;
            let btn = box.parentElement.querySelector(':scope > .ma-img-btn');
            if (btn) { if (btn.dataset.name !== name) { btn.dataset.name = name; btn.title = 'ค้นรูปใน Google: ' + cleanForImageSearch(name); } return; }
            box.insertAdjacentElement('afterend', makeImgBtn(name));
        });
        // การ์ดคำขอเช็คของบน portal: "CODE · ชื่อสินค้า"
        document.querySelectorAll('section[aria-label="เช็คของสาขา"] article').forEach(art => {
            const head = art.firstElementChild;
            if (!head || head.querySelector('.ma-img-btn')) return;
            const parts = head.textContent.split('·');
            const name = parts.slice(1).join('·').trim() || head.textContent.trim();
            const code = parts.length > 1 ? parts[0].trim() : '';
            const b = makeImgBtn(name);
            b.style.marginLeft = '6px';
            head.appendChild(b);
            const c = makeCopyBtn(name, code);
            c.style.marginLeft = '6px';
            head.appendChild(c);
        });
    }

    // =====================================================================
    // 14. BOOT
    // =====================================================================
    async function boot() {
        await loadState();
        injectStyles();
        createDock();
        updateUnlockBar();

        const onMutate = debounce(() => {
            if (!document.getElementById('ma-dock')) createDock();
            if (IS_SALES) { processCards(); processDialog(); }
            if (IS_STOCK) { renderPortalExtras(); processImageButtons(); }
        }, 250);
        new MutationObserver(onMutate).observe(document.body, { childList: true, subtree: true });

        if (IS_SALES) {
            initialFilters();
            Promise.all([loadStudy(), loadVCache()]).then(() => { processCards(); processDialog(); setTimeout(() => refreshWaitNews().catch(() => { }), 4000); });
        }
        if (IS_STOCK) { renderPortalExtras(); processImageButtons(); }
        if (IS_STOCK && location.pathname.startsWith("/portal")) loadStudy();

        pollTick();
        setInterval(pollTick, POLL_MS);
        // อัปเดตเวลารอบนการ์ด portal ทุก 30 วิ
        if (IS_STOCK) setInterval(renderPortalExtras, 30000);
        // URL เปลี่ยน (SPA) → sync dock
        setInterval(syncDock, 1500);
    }

    if (document.body) boot(); else document.addEventListener('DOMContentLoaded', boot);
})();


