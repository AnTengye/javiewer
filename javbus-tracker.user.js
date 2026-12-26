// ==UserScript==
// @name         JavBus 影视追踪助手
// @namespace    http://tampermonkey.net/
// @version      2.10.0
// @description  自动检索JavBus页面影视列表显示浏览状态，并集成原 JAV老司机 的瀑布流、排版优化及多站评分。
// @author       Antengye
// @include        *://*javbus.com/*
// @include        *://www.*bus*/*
// @include        *://www.*javsee*/*
// @include        *://www.*seejav*/*
// @include        *://*javdb*.com/*
// @require      https://cdn.jsdelivr.net/npm/jquery@2.2.4/dist/jquery.min.js
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_listValues
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        GM_addStyle
// @grant        GM_setClipboard
// @grant        GM_registerMenuCommand
// @connect      f.bigorange.work
// @connect      *
// @run-at       document-body
// ==/UserScript==


// ==================== 影视追踪助手 ====================
(function () {
    'use strict';

    // ==================== 配置 ====================
    const CONFIG = {
        API_BASE: 'https://f.bigorange.work',
        CACHE_EXPIRY_DAYS: 30,
        BATCH_SIZE: 50,                   // 每批次查询的番号数量
        DEBOUNCE_DELAY: 500,              // 防抖延迟（毫秒）
        OBSERVER_THROTTLE: 1000,          // MutationObserver 节流时间（毫秒）
        API_TIMEOUT: 15000,               // 普通接口超时（毫秒）
        DETAIL_QUERY_TIMEOUT: 5000,       // 详情页前置查询超时，避免长期阻塞上报
        ENABLE_CONSOLE_LOG: true,
        CLICK_REFRESH_DELAY: 5000,
        CLICK_REFRESH_MAX_WAIT: 15000,    // 连续点击时的最长等待时间（毫秒）
        UNCONFIRMED_REFRESH_MAX_RETRIES: 3, // 点击后仍返回 viewed:false 时的额外重试上限
        LIST_QUERY_MAX_RETRIES: 3,        // 列表常规批量查询失败的最大重试次数
        RETRY_BASE_DELAY: 5000,
        RETRY_MAX_DELAY: 60000,
        PENDING_TRACK_PREFIX: 'jt_pending_track_',
        VIEWED_SYNC_KEY: 'jt_viewed_sync_event'
    };

    function normalizeCode(code) {
        if (typeof code !== 'string') return null;
        const normalized = code.trim().toUpperCase();
        return /^[A-Z]+-\d+$/.test(normalized) ? normalized : null;
    }

    function retryDelay(attempts) {
        const exponent = Math.max(0, Number(attempts || 1) - 1);
        return Math.min(CONFIG.RETRY_BASE_DELAY * (2 ** exponent), CONFIG.RETRY_MAX_DELAY);
    }

    function pendingTrackKey(code) {
        const normalized = normalizeCode(code);
        return normalized ? `${CONFIG.PENDING_TRACK_PREFIX}${normalized}` : null;
    }

    function createStrategyLogger(enabled, target = console) {
        const write = (method, message, ...args) => {
            if (!enabled) return;
            const output = typeof target[method] === 'function' ? target[method] : target.log;
            if (typeof output === 'function') {
                output.call(target, `[JavBus Tracker] ${message}`, ...args);
            }
        };
        return {
            log: (message, ...args) => write('log', message, ...args),
            warn: (message, ...args) => write('warn', message, ...args),
            error: (message, ...args) => write('error', message, ...args)
        };
    }

    const strategyLog = createStrategyLogger(CONFIG.ENABLE_CONSOLE_LOG);

    function createGMStorage() {
        return {
            get: (key, fallback = null) => GM_getValue(key, fallback),
            set: (key, value) => GM_setValue(key, value),
            remove: (key) => GM_deleteValue(key),
            list: () => GM_listValues()
        };
    }

    function errorMessage(error) {
        const message = error && typeof error.message === 'string'
            ? error.message
            : String(error || 'unknown error');
        return message.slice(0, 200);
    }

    function batchItems(result) {
        return result && Array.isArray(result.items) ? result.items : [];
    }

    function buildViewedStatus(code, existing = null, nowMs = Date.now()) {
        const normalized = normalizeCode(code);
        if (!normalized) return null;
        const viewTime = Math.floor(nowMs / 1000);
        const base = existing && typeof existing === 'object' ? existing : {};
        return {
            ...base,
            code: normalized,
            viewed: true,
            view_time: Number.isFinite(base.view_time)
                ? Math.max(base.view_time, viewTime)
                : viewTime
        };
    }

    function mergeStatusWithLocalViewed(item, localViewedTimeSec) {
        if (!item || typeof item !== 'object') return item;
        if (!Number.isFinite(localViewedTimeSec) || item.viewed) return item;
        return {
            ...item,
            viewed: true,
            view_time: Number.isFinite(item.view_time)
                ? Math.max(item.view_time, localViewedTimeSec)
                : localViewedTimeSec
        };
    }

    function createViewedSyncChannel({
        storage,
        addValueChangeListener = typeof GM_addValueChangeListener === 'function'
            ? GM_addValueChangeListener
            : null,
        key = CONFIG.VIEWED_SYNC_KEY,
        now = Date.now
    }) {
        let sequence = 0;
        let lastPublishedNonce = null;

        const publish = (code, viewTimeSec) => {
            const normalized = normalizeCode(code);
            if (!normalized) return null;
            const ts = now();
            const viewTime = Number.isFinite(viewTimeSec) ? viewTimeSec : Math.floor(ts / 1000);
            sequence += 1;
            const nonce = `${ts}-${sequence}-${Math.random().toString(36).slice(2, 8)}`;
            const payload = {
                code: normalized,
                view_time: viewTime,
                ts,
                nonce
            };
            lastPublishedNonce = nonce;
            storage.set(key, payload);
            return payload;
        };

        const subscribe = (handler) => {
            if (typeof addValueChangeListener !== 'function' || typeof handler !== 'function') {
                return null;
            }
            return addValueChangeListener(key, (_name, _oldValue, newValue, remote) => {
                if (!newValue || typeof newValue !== 'object') return;
                if (newValue.nonce && newValue.nonce === lastPublishedNonce) return;
                const code = normalizeCode(newValue.code);
                if (!code) return;
                const ts = Number.isFinite(newValue.ts) ? newValue.ts : now();
                const viewTime = Number.isFinite(newValue.view_time)
                    ? newValue.view_time
                    : Math.floor(ts / 1000);
                handler({
                    code,
                    view_time: viewTime,
                    ts,
                    remote: Boolean(remote)
                });
            });
        };

        return { publish, subscribe };
    }

    function getLargePreviewImageUrl(url) {
        if (typeof url !== 'string' || url.length === 0) return url;

        return url
            .replace(/\/ps\.jpg(?=([?#].*)?$)/i, '/pl.jpg')
            .replace(/\/([^/?#]+)-(\d+)\.jpg(?=([?#].*)?$)/i, (match, prefix, index) => {
                return prefix.toLowerCase().endsWith('jp') ? match : `/${prefix}jp-${index}.jpg`;
            });
    }

    function isPreviewImageUrl(url) {
        return typeof url === 'string' && /\.(jpe?g|png|webp|avif|gif)(?=([?#].*)?$)/i.test(url);
    }

    function resolveLargePreviewImageUrl(imageUrl, linkUrl) {
        if (isPreviewImageUrl(linkUrl)) {
            return /\/pics\.dmm\.co\.jp\//i.test(linkUrl) ? getLargePreviewImageUrl(linkUrl) : linkUrl;
        }

        const largeLinkUrl = getLargePreviewImageUrl(linkUrl);
        if (largeLinkUrl && largeLinkUrl !== linkUrl && isPreviewImageUrl(largeLinkUrl)) return largeLinkUrl;
        return getLargePreviewImageUrl(imageUrl);
    }

    function planPreviewRows(sizes, width, gap = 8) {
        if (!Number.isFinite(width) || width <= 0 || !sizes.length) return [];

        const imageWidths = sizes.map(({ width: imageWidth }) =>
            Number.isFinite(imageWidth) && imageWidth > 0 ? imageWidth : 800
        );
        const rowCounts = [];
        const minimumScale = 0.55;
        const minimumWidth = Math.min(220, width);

        for (let start = 0; start < imageWidths.length;) {
            const fiveNaturalWidth = imageWidths.slice(start, start + 5)
                .reduce((sum, imageWidth) => sum + imageWidth, 0);
            if (start + 5 <= imageWidths.length && fiveNaturalWidth + gap * 4 <= width) {
                rowCounts.push(5);
                start += 5;
                continue;
            }

            let count = 1;
            let naturalWidth = imageWidths[start];
            while (count < 5 && start + count < imageWidths.length) {
                const nextWidth = naturalWidth + imageWidths[start + count];
                const available = width - gap * count;
                const scale = available / nextWidth;
                if (available <= 0 || scale < minimumScale
                    || imageWidths.slice(start, start + count + 1)
                        .some((imageWidth) => imageWidth * scale < minimumWidth)) break;
                naturalWidth = nextWidth;
                count++;
            }
            rowCounts.push(count);
            start += count;
        }

        // 避免末尾单张被放得过大，同时保持每行最多五张。
        if (rowCounts.length > 1 && rowCounts[rowCounts.length - 1] === 1
            && rowCounts[rowCounts.length - 2] >= 3) {
            rowCounts[rowCounts.length - 2]--;
            rowCounts[rowCounts.length - 1]++;
        }

        const rows = [];
        let start = 0;
        for (const count of rowCounts) {
            const available = width - gap * (count - 1);
            const rowWidths = imageWidths.slice(start, start + count);
            const scale = available / rowWidths.reduce((sum, imageWidth) => sum + imageWidth, 0);
            const exactWidths = rowWidths.map((imageWidth) => imageWidth * scale);
            const widths = exactWidths.map(Math.floor);
            const remainder = Math.round(available - widths.reduce((sum, itemWidth) => sum + itemWidth, 0));
            const roundingOrder = exactWidths.map((exactWidth, index) => ({
                index,
                fraction: exactWidth - widths[index]
            })).sort((left, right) => right.fraction - left.fraction);
            for (let i = 0; i < remainder; i++) widths[roundingOrder[i].index]++;
            rows.push({ start, widths, scale });
            start += count;
        }
        return rows;
    }

    function getSamplePreviewLoadingAttributes(index, highPriorityCount = 5) {
        const position = Number.isFinite(index) && index >= 0 ? index : 0;
        const limit = Number.isFinite(highPriorityCount) && highPriorityCount >= 0 ? highPriorityCount : 5;
        return {
            loading: 'eager',
            decoding: 'async',
            fetchPriority: position < limit ? 'high' : 'low'
        };
    }

    function extractPreviewOrigin(url, baseUrl = 'https://www.javbus.com/') {
        if (typeof url !== 'string' || !url.trim()) return '';
        try {
            const parsed = new URL(url, baseUrl);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
            return parsed.origin;
        } catch (error) {
            return '';
        }
    }

    function isJavBusAdImageUrl(url) {
        if (typeof url !== 'string' || !url) return false;
        return /\/forum\/data\/attachment\/forum\/ads\/|\/ads\/[^/?#]+\.(?:jpe?g|png|gif|webp)(?:[?#]|$)/i.test(url);
    }

    function createPreviewLoadQueue(maxConcurrent = 5) {
        const limit = Math.max(1, Number.isFinite(maxConcurrent) ? Math.floor(maxConcurrent) : 5);
        const queued = [];
        const trackedKeys = new Set();
        let activeCount = 0;

        const pump = () => {
            while (activeCount < limit && queued.length > 0) {
                const entry = queued.shift();
                activeCount++;
                let settled = false;
                const finish = () => {
                    if (settled) return;
                    settled = true;
                    activeCount--;
                    pump();
                };
                try {
                    const result = entry.task(finish);
                    if (result && typeof result.then === 'function') {
                        result.then(finish, finish);
                    }
                } catch (error) {
                    finish();
                }
            }
        };

        return {
            enqueue(key, task) {
                if (typeof task !== 'function') return false;
                if (key !== undefined && key !== null) {
                    if (trackedKeys.has(key)) return false;
                    trackedKeys.add(key);
                }
                queued.push({ key, task });
                pump();
                return true;
            },
            has(key) {
                return trackedKeys.has(key);
            },
            stats() {
                return { active: activeCount, pending: queued.length, tracked: trackedKeys.size };
            }
        };
    }

    globalThis.__JAVBUS_TRACKER_GET_LARGE_PREVIEW_IMAGE_URL__ = getLargePreviewImageUrl;
    globalThis.__JAVBUS_TRACKER_IS_PREVIEW_IMAGE_URL__ = isPreviewImageUrl;
    globalThis.__JAVBUS_TRACKER_RESOLVE_LARGE_PREVIEW_IMAGE_URL__ = resolveLargePreviewImageUrl;
    globalThis.__JAVBUS_TRACKER_PLAN_PREVIEW_ROWS__ = planPreviewRows;
    globalThis.__JAVBUS_TRACKER_GET_SAMPLE_PREVIEW_LOADING_ATTRIBUTES__ = getSamplePreviewLoadingAttributes;
    globalThis.__JAVBUS_TRACKER_EXTRACT_PREVIEW_ORIGIN__ = extractPreviewOrigin;
    globalThis.__JAVBUS_TRACKER_IS_JAVBUS_AD_IMAGE_URL__ = isJavBusAdImageUrl;
    globalThis.__JAVBUS_TRACKER_CREATE_PREVIEW_LOAD_QUEUE__ = createPreviewLoadQueue;

    function createTrackOutbox({
        storage,
        request,
        onSuccess = null,
        now = Date.now,
        schedule = setTimeout,
        cancel = clearTimeout,
        logger
    }) {
        let retryTimer = null;
        const inFlight = new Set();

        const listRecords = () => storage.list()
            .filter((key) => key.startsWith(CONFIG.PENDING_TRACK_PREFIX))
            .map((key) => ({ key, value: storage.get(key, null) }));

        const isValid = ({ key, value }) => value &&
            pendingTrackKey(value.code) === key &&
            Number.isFinite(value.createdAt) &&
            Number.isFinite(value.attempts) &&
            Number.isFinite(value.nextRetryAt);

        const armNextRetry = () => {
            if (retryTimer) cancel(retryTimer);
            const next = listRecords()
                .filter(isValid)
                .reduce((minimum, item) => Math.min(minimum, item.value.nextRetryAt), Infinity);
            retryTimer = Number.isFinite(next)
                ? schedule(() => retryDue(), Math.max(0, next - now()))
                : null;
        };

        const sendRecord = async (record, historical) => {
            if (inFlight.has(record.code)) return false;
            inFlight.add(record.code);
            try {
                await request(record.code);
                storage.remove(pendingTrackKey(record.code));
                logger.log(historical
                    ? `检测到上一次有上传失败数据，已成功重试: ${record.code}`
                    : `已上报查看: ${record.code}`);
                if (typeof onSuccess === 'function') {
                    try {
                        onSuccess(record.code, { historical });
                    } catch (callbackError) {
                        logger.warn(`上报后状态同步回调异常: ${errorMessage(callbackError)}`);
                    }
                }
                return true;
            } catch (error) {
                const attempts = Number(record.attempts || 0) + 1;
                const delay = retryDelay(attempts);
                storage.set(pendingTrackKey(record.code), {
                    ...record,
                    updatedAt: now(),
                    attempts,
                    nextRetryAt: now() + delay,
                    lastError: errorMessage(error)
                });
                logger.warn(`网络异常，已保存待补报记录，将在 ${delay / 1000} 秒后重试: ${record.code}`);
                return false;
            } finally {
                inFlight.delete(record.code);
            }
        };

        const retryDue = async () => {
            const records = listRecords();
            const due = [];

            for (const item of records) {
                if (!isValid(item)) {
                    storage.remove(item.key);
                    logger.warn(`已清理损坏的待补报记录: ${item.key}`);
                } else if (item.value.nextRetryAt <= now() && !inFlight.has(item.value.code)) {
                    due.push(item.value);
                }
            }

            if (due.length > 0) {
                logger.log(`检测到 ${due.length} 条历史上传失败记录，开始重试`);
            }
            await Promise.all(due.map((record) => sendRecord(record, true)));
            armNextRetry();
        };

        const enqueueAndSend = async (code) => {
            const normalized = normalizeCode(code);
            if (!normalized) return false;

            const key = pendingTrackKey(normalized);
            const existing = storage.get(key, null);
            const record = existing && pendingTrackKey(existing.code) === key ? existing : {
                code: normalized,
                createdAt: now(),
                updatedAt: now(),
                attempts: 0,
                nextRetryAt: now() + CONFIG.RETRY_BASE_DELAY,
                lastError: ''
            };

            storage.set(key, record);
            const success = await sendRecord(record, false);
            armNextRetry();
            return success;
        };

        return { enqueueAndSend, retryDue };
    }

    function createReadRefreshCoordinator({
        query,
        apply,
        now = Date.now,
        schedule = setTimeout,
        cancel = clearTimeout,
        maxWait = CONFIG.CLICK_REFRESH_MAX_WAIT,
        maxUnconfirmedRetries = CONFIG.UNCONFIRMED_REFRESH_MAX_RETRIES,
        logger
    }) {
        const queued = new Set();
        const unconfirmedAttempts = new Map();
        const unconfirmedMeta = new Map();
        const visibleRetryWindowMs = 5 * 60 * 1000;
        let timer = null;
        let refreshing = false;
        let failures = 0;
        let firstQueuedAt = null;

        const cancelTimer = () => {
            if (timer) {
                cancel(timer);
                timer = null;
            }
        };

        const arm = (delay = CONFIG.CLICK_REFRESH_DELAY) => {
            cancelTimer();
            timer = schedule(flush, Math.max(0, delay));
        };

        const armForCollect = () => {
            const currentTime = now();
            if (firstQueuedAt === null) {
                firstQueuedAt = currentTime;
            }
            const remainingMaxWait = Number.isFinite(maxWait) && maxWait > 0
                ? Math.max(0, maxWait - (currentTime - firstQueuedAt))
                : CONFIG.CLICK_REFRESH_DELAY;
            arm(Math.min(CONFIG.CLICK_REFRESH_DELAY, remainingMaxWait));
        };

        const flush = async () => {
            timer = null;
            if (refreshing || queued.size === 0) return;

            refreshing = true;
            firstQueuedAt = null;
            const batch = [...queued];
            batch.forEach((code) => queued.delete(code));
            logger.log(`批量刷新 ${batch.length} 条已读状态`);

            let hadFailure = false;
            let hadUnconfirmed = false;

            try {
                const results = await query(batch);
                const requested = new Set(batch);
                const returned = new Set();

                for (const item of Array.isArray(results) ? results : []) {
                    const code = normalizeCode(item && item.code);
                    if (!code || !requested.has(code)) continue;
                    returned.add(code);

                    if (item.viewed) {
                        unconfirmedAttempts.delete(code);
                        unconfirmedMeta.delete(code);
                        apply({ ...item, code });
                    } else {
                        const existingMeta = unconfirmedMeta.get(code) || {
                            firstSeenAt: now(),
                            visibleChecks: 0
                        };
                        unconfirmedMeta.set(code, existingMeta);
                        const attempts = (unconfirmedAttempts.get(code) || 0) + 1;
                        unconfirmedAttempts.set(code, attempts);
                        if (attempts <= maxUnconfirmedRetries) {
                            queued.add(code);
                            hadUnconfirmed = true;
                        }
                    }
                }

                for (const code of batch) {
                    if (!returned.has(code)) {
                        queued.add(code);
                        hadFailure = true;
                    }
                }
                failures = hadFailure ? failures + 1 : 0;
            } catch (error) {
                batch.forEach((code) => queued.add(code));
                failures += 1;
                hadFailure = true;
            } finally {
                refreshing = false;
                if (queued.size > 0) {
                    if (hadFailure || hadUnconfirmed) {
                        const retryAttempt = hadFailure
                            ? failures
                            : Math.max(1, ...[...queued].map((code) => unconfirmedAttempts.get(code) || 1));
                        const hasFreshClicks = [...queued].some((code) => !unconfirmedAttempts.has(code));
                        const backoffDelay = retryDelay(retryAttempt);
                        const delay = hasFreshClicks
                            ? Math.min(backoffDelay, CONFIG.CLICK_REFRESH_DELAY)
                            : backoffDelay;
                        logger.warn(
                            hadFailure
                                ? `列表状态刷新失败，将在 ${delay / 1000} 秒后重试 ${queued.size} 条记录`
                                : `部分点击记录尚未确认已读，将在 ${delay / 1000} 秒后复核 ${queued.size} 条记录`
                        );
                        arm(delay);
                    } else {
                        armForCollect();
                    }
                }
            }
        };

        const collect = (code) => {
            const normalized = normalizeCode(code);
            if (!normalized) return;
            unconfirmedAttempts.delete(normalized);
            unconfirmedMeta.delete(normalized);
            queued.add(normalized);
            if (!refreshing) {
                armForCollect();
            }
        };

        const markConfirmed = (code) => {
            const normalized = normalizeCode(code);
            if (!normalized) return;
            queued.delete(normalized);
            unconfirmedAttempts.delete(normalized);
            unconfirmedMeta.delete(normalized);
            if (queued.size === 0) {
                firstQueuedAt = null;
                cancelTimer();
            }
        };

        const refreshOnVisible = () => {
            const currentTime = now();
            for (const [code, meta] of [...unconfirmedMeta.entries()]) {
                if (currentTime - meta.firstSeenAt > visibleRetryWindowMs || meta.visibleChecks >= 2) {
                    unconfirmedMeta.delete(code);
                    continue;
                }
                meta.visibleChecks += 1;
                unconfirmedAttempts.delete(code);
                queued.add(code);
            }
            if (queued.size > 0 && !refreshing) {
                cancelTimer();
                return flush();
            }
            return Promise.resolve();
        };

        return {
            collect,
            flush,
            markConfirmed,
            refreshOnVisible,
            pending: () => [...queued],
            unconfirmed: () => [...unconfirmedMeta.keys()]
        };
    }

    // ==================== 样式定义 ====================
    const STYLES = `
        .jt-badge-container {
            position: absolute;
            top: 5px;
            left: 5px;
            display: flex;
            flex-direction: column;
            gap: 3px;
            z-index: 100;
            pointer-events: none;
        }

        .jt-badge {
            padding: 2px 6px;
            border-radius: 3px;
            font-size: 11px;
            font-weight: bold;
            color: #fff;
            text-shadow: 0 1px 2px rgba(0,0,0,0.3);
            box-shadow: 0 1px 3px rgba(0,0,0,0.2);
            white-space: nowrap;
        }

        .jt-badge-viewed {
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
        }

        .jt-badge-exists {
            background: linear-gradient(135deg, #11998e 0%, #38ef7d 100%);
        }

        .jt-badge-score {
            background: linear-gradient(135deg, #f093fb 0%, #f5576c 100%);
        }

        .jt-badge-score.high {
            background: linear-gradient(135deg, #fa709a 0%, #fee140 100%);
        }

        .jt-item-viewed {
            position: relative;
        }

        .jt-item-viewed::after {
            content: '';
            position: absolute;
            top: 0;
            left: 0;
            right: 0;
            bottom: 0;
            background: rgba(102, 126, 234, 0.15);
            pointer-events: none;
            border-radius: 4px;
        }

        .jt-item-exists::after {
            background: rgba(17, 153, 142, 0.15) !important;
        }

        .jt-item-vr {
            filter: grayscale(1);
            opacity: 0.55;
            transition: opacity .18s ease;
        }

        .jt-item-vr:hover,
        .jt-item-vr:focus-within {
            opacity: 0.85;
        }

        /* 详情页样式 */
        .jt-detail-info {
            margin: 10px 0;
            padding: 10px 15px;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            border-radius: 8px;
            color: #fff;
            font-size: 14px;
            box-shadow: 0 2px 10px rgba(102, 126, 234, 0.3);
        }

        .jt-detail-info.exists {
            background: linear-gradient(135deg, #11998e 0%, #38ef7d 100%);
        }

        .jt-detail-info .jt-info-row {
            display: flex;
            align-items: center;
            gap: 15px;
            flex-wrap: wrap;
        }

        .jt-detail-info .jt-info-item {
            display: flex;
            align-items: center;
            gap: 5px;
        }

        .jt-detail-info .jt-label {
            opacity: 0.8;
        }

        .jt-detail-info .jt-value {
            font-weight: bold;
        }

        .jt-loading {
            opacity: 0.5;
        }
    `;

    // ==================== 工具函数 ====================

    /**
     * 注入样式到页面
     */
    function injectStyles() {
        const style = document.createElement('style');
        style.textContent = STYLES;
        document.head.appendChild(style);
    }

    /**
     * 生成缓存键
     */
    function getCacheKey(code) {
        return `jt_cache_${code.toUpperCase()}`;
    }

    /**
     * 获取缓存数据
     */
    function getCache(code) {
        const key = getCacheKey(code);
        const cached = GM_getValue(key, null);

        if (!cached) return null;

        // 检查是否过期
        const expiry = CONFIG.CACHE_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
        if (Date.now() - cached.timestamp > expiry) {
            return null;
        }

        return cached.data;
    }

    /**
     * 设置缓存数据
     */
    function setCache(code, data) {
        const key = getCacheKey(code);
        GM_setValue(key, {
            timestamp: Date.now(),
            data: data
        });
    }

    /**
     * 清除指定番号的缓存（用于更新后刷新）
     */
    function clearCache(code) {
        const key = getCacheKey(code);
        GM_setValue(key, null);
    }

    /**
     * 发起API请求
     */
    function apiRequest(path, data, options = {}) {
        const url = `${CONFIG.API_BASE}${path}`;
        const timeout = Number.isFinite(options.timeout) && options.timeout > 0
            ? options.timeout
            : CONFIG.API_TIMEOUT;
        strategyLog.log(`请求: ${url}`, data);

        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'POST',
                url: url,
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json'
                },
                data: JSON.stringify(data),
                timeout,
                onload: (response) => {
                    strategyLog.log(`响应状态: ${response.status}`, response);

                    // 检查HTTP状态码
                    if (response.status < 200 || response.status >= 300) {
                        strategyLog.error(`HTTP错误: ${response.status}`, response.responseText?.substring(0, 500));
                        reject(new Error(`HTTP Error: ${response.status}`));
                        return;
                    }

                    try {
                        const result = JSON.parse(response.responseText);
                        if (result.code === 0) {
                            resolve(result.data);
                        } else {
                            reject(new Error(`API Error: ${result.code}`));
                        }
                    } catch (e) {
                        strategyLog.error('JSON解析失败:', response.responseText?.substring(0, 500));
                        reject(new Error(`JSON Parse Error: ${e.message}`));
                    }
                },
                onerror: (error) => {
                    strategyLog.error('请求失败:', error);
                    reject(error);
                },
                ontimeout: () => {
                    strategyLog.error('请求超时');
                    reject(new Error('Request timeout'));
                }
            });
        });
    }

    const gmStorage = createGMStorage();

    const viewedSyncChannel = createViewedSyncChannel({
        storage: gmStorage
    });

    const trackOutbox = createTrackOutbox({
        storage: gmStorage,
        request: (code) => apiRequest('/api/film/track', { code }),
        onSuccess: (code) => notifyCodeViewed(code),
        logger: strategyLog
    });

    /**
     * 批量查询番号状态
     */
    async function batchQueryStatus(codes, options = {}) {
        if (codes.length === 0) return [];

        try {
            const result = await apiRequest('/api/film/batch-status', { codes }, options);
            return batchItems(result);
        } catch (e) {
            strategyLog.error('批量查询失败:', e);
            if (options.throwOnError) throw e;
            return [];
        }
    }

    /**
     * 上报查看记录
     */
    async function trackView(code) {
        return trackOutbox.enqueueAndSend(code);
    }

    /**
     * 防抖函数
     */
    function debounce(func, wait) {
        let timeout;
        return function (...args) {
            clearTimeout(timeout);
            timeout = setTimeout(() => func.apply(this, args), wait);
        };
    }

    /**
     * 节流函数（支持冷却期结束后的尾调用，避免吞掉最后一次 DOM 变更）
     */
    function throttle(func, limit, schedule = setTimeout) {
        let inThrottle = false;
        let pendingArgs = null;
        let pendingThis = null;

        const invoke = (context, args) => {
            func.apply(context, args);
            inThrottle = true;
            schedule(() => {
                inThrottle = false;
                if (pendingArgs !== null) {
                    const nextArgs = pendingArgs;
                    const nextThis = pendingThis;
                    pendingArgs = null;
                    pendingThis = null;
                    invoke(nextThis, nextArgs);
                }
            }, limit);
        };

        return function (...args) {
            if (!inThrottle) {
                invoke(this, args);
            } else {
                pendingThis = this;
                pendingArgs = args;
            }
        };
    }

    // ==================== 页面解析 ====================

    /**
     * 从URL或元素中提取番号
     */
    function extractCode(element) {
        // 尝试从链接中提取
        const link = element.querySelector('a[href]') || element.closest('a[href]');
        if (link) {
            const match = link.href.match(/\/([A-Za-z]+-\d+)/);
            if (match) return match[1].toUpperCase();
        }

        // 尝试从图片alt属性提取
        const img = element.querySelector('img[title]');
        if (img) {
            const code = img.title.split(' ')[0];
            if (/^[A-Za-z]+-\d+$/.test(code)) return code.toUpperCase();
        }

        // 尝试从文本中提取
        const text = element.textContent;
        const textMatch = text.match(/([A-Za-z]+-\d+)/);
        if (textMatch) return textMatch[1].toUpperCase();

        return null;
    }

    function addMovieItem(items, code, element) {
        const normalized = normalizeCode(code);
        if (!normalized || !element) return;

        let elements = items.get(normalized);
        if (!elements) {
            elements = new Set();
            items.set(normalized, elements);
        }

        // 同一张卡片会同时命中 .item、.movie-box 和 .photo-frame。
        // 保留最外层的卡片节点，避免一个卡片重复渲染多个徽章。
        for (const existing of elements) {
            if (existing === element || existing.contains?.(element)) return;
        }

        for (const existing of [...elements]) {
            if (element.contains?.(existing)) elements.delete(existing);
        }

        elements.add(element);
    }

    function forEachMovieItem(movieItems, code, callback) {
        const normalized = normalizeCode(code);
        const elements = normalized ? movieItems.get(normalized) : null;
        if (!elements || elements.size === 0) return false;

        let rendered = false;
        for (const element of elements) {
            if (element.isConnected === false) continue;
            callback(element);
            rendered = true;
        }
        return rendered;
    }

    function isMovieItemRendered(element) {
        if (!element) return false;
        return element.dataset?.jtRendered === '1' || Boolean(element.querySelector?.('.jt-badge-container'));
    }

    function collectPendingMovieCodes(movieItems, processed, pending, inFlight = null) {
        for (const [code, elements] of movieItems) {
            // 动态分页或瀑布流首屏替换可能生成尚未渲染的新卡片。
            // 任一当前卡片缺少渲染标记时，都让该番号重新进入处理队列。
            const hasUnrenderedItem = [...elements].some(
                (element) => !isMovieItemRendered(element)
            );
            if (processed.has(code) && hasUnrenderedItem) {
                processed.delete(code);
            }
            if (!processed.has(code) && !pending.includes(code) && !inFlight?.has(code)) {
                pending.push(code);
            }
        }
    }

    function mutationsContainMovieItems(mutations) {
        for (const mutation of mutations) {
            for (const node of mutation.addedNodes || []) {
                if (node.nodeType !== 1) continue;
                if (node.matches?.('.item, .movie-box, .photo-frame') ||
                    node.querySelector?.('.item, .movie-box, .photo-frame')) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * 获取页面上所有影视项
     */
    function getMovieItems() {
        // JavBus 列表页的电影项选择器
        const selectors = [
            '#waterfall .item',           // 主列表
            '.movie-box',                  // 某些页面的格式
            '#waterfall > div.item',      // 瀑布流项
            '.photo-frame'                 // 图片框架
        ];

        const items = new Map(); // 番号 -> 同一番号对应的所有卡片节点

        for (const selector of selectors) {
            document.querySelectorAll(selector).forEach(el => {
                const code = extractCode(el);
                if (code) addMovieItem(items, code, el);
            });
        }

        return items;
    }

    function markVrMovieItems() {
        const cards = new Set();
        document.querySelectorAll('#waterfall .item, .movie-box').forEach((element) => {
            cards.add(element.closest('.item') || element);
        });

        for (const card of cards) {
            const titles = [
                card.querySelector('.photo-info > span')?.textContent,
                card.querySelector('.video-title')?.textContent,
                card.querySelector('a.movie-box img[title]')?.title
            ];
            card.classList.toggle('jt-item-vr', titles.some((text) => /【\s*VR\s*】/i.test(text || '')));
        }
    }

    /**
     * 获取当前详情页的番号
     */
    function getDetailPageCode() {
        // 从URL提取
        const urlMatch = window.location.pathname.match(/\/([A-Za-z]+-\d+)/);
        if (urlMatch) return urlMatch[1].toUpperCase();

        // 从页面标题提取
        const titleEl = document.querySelector('.container h3');
        if (titleEl) {
            const match = titleEl.textContent.match(/([A-Za-z]+-\d+)/);
            if (match) return match[1].toUpperCase();
        }

        return null;
    }

    /**
     * 判断是否为详情页
     */
    function isDetailPage() {
        return window.location.pathname.match(/^\/[A-Za-z]+-\d+/);
    }

    // ==================== UI渲染 ====================

    /**
     * 为单个影视项添加状态徽章
     */
    function renderItemBadges(element, status) {
        // 移除旧的徽章
        const oldBadges = element.querySelector('.jt-badge-container');
        if (oldBadges) oldBadges.remove();

        // 移除旧的样式类
        element.classList.remove('jt-item-viewed', 'jt-item-exists');

        // 标记当前 DOM 卡片已完成一次渲染，避免无徽章卡片每次滚动重复重扫
        if (element.dataset) {
            element.dataset.jtRendered = '1';
        }

        // 创建徽章容器
        const container = document.createElement('div');
        container.className = 'jt-badge-container';

        // 已浏览徽章
        if (status.viewed) {
            const badge = document.createElement('span');
            badge.className = 'jt-badge jt-badge-viewed';
            badge.textContent = '👁 已看';
            container.appendChild(badge);
            element.classList.add('jt-item-viewed');
        }

        // 已入库徽章
        if (status.exists) {
            const badge = document.createElement('span');
            badge.className = 'jt-badge jt-badge-exists';
            badge.textContent = '📁 已收藏';
            container.appendChild(badge);
            element.classList.add('jt-item-exists');
        }

        // 评分徽章
        if (status.score !== undefined && status.score > 0) {
            const badge = document.createElement('span');
            badge.className = 'jt-badge jt-badge-score' + (status.score >= 80 ? ' high' : '');
            badge.textContent = `⭐ ${status.score.toFixed(1)}`;
            container.appendChild(badge);
        }

        if (container.children.length > 0) {
            // 仅在需要挂载徽章时确保定位，避免对无徽章卡片强制触发回流
            const computedStyle = window.getComputedStyle(element);
            if (computedStyle.position === 'static') {
                element.style.position = 'relative';
            }
            element.appendChild(container);
        }
    }

    /**
     * 渲染详情页信息
     */
    function renderDetailInfo(status) {
        // 移除旧的信息
        const oldInfo = document.querySelector('.jt-detail-info');
        if (oldInfo) oldInfo.remove();

        const container = document.createElement('div');
        container.className = 'jt-detail-info' + (status.exists ? ' exists' : '');

        const row = document.createElement('div');
        row.className = 'jt-info-row';

        // 收藏状态
        const existsItem = document.createElement('span');
        existsItem.className = 'jt-info-item';
        existsItem.innerHTML = `
            <span class="jt-label">收藏状态:</span>
            <span class="jt-value">${status.exists ? '✅ 已收藏' : '❌ 未收藏'}</span>
        `;
        row.appendChild(existsItem);

        // 浏览状态
        const viewedItem = document.createElement('span');
        viewedItem.className = 'jt-info-item';
        viewedItem.innerHTML = `
            <span class="jt-label">浏览状态:</span>
            <span class="jt-value">${status.viewed ? '👁 已浏览' : '🆕 首次访问'}</span>
        `;
        row.appendChild(viewedItem);

        // 查看时间
        if (status.view_time) {
            const timeItem = document.createElement('span');
            timeItem.className = 'jt-info-item';
            const date = new Date(status.view_time * 1000);
            timeItem.innerHTML = `
                <span class="jt-label">上次查看:</span>
                <span class="jt-value">${date.toLocaleString('zh-CN')}</span>
            `;
            row.appendChild(timeItem);
        }

        // 评分
        if (status.score !== undefined && status.score > 0) {
            const scoreItem = document.createElement('span');
            scoreItem.className = 'jt-info-item';
            scoreItem.innerHTML = `
                <span class="jt-label">评分:</span>
                <span class="jt-value">⭐ ${status.score.toFixed(1)}</span>
            `;
            row.appendChild(scoreItem);
        }

        container.appendChild(row);

        // 插入到页面
        const target = document.querySelector('.container .row.movie') ||
            document.querySelector('.container h3') ||
            document.querySelector('.container');

        if (target) {
            target.parentNode.insertBefore(container, target.nextSibling);
        }
    }

    // ==================== 核心逻辑 ====================

    function createListStatusProcessor({
        getMovieItems: fetchMovieItems,
        getCache: readCache,
        setCache: writeCache,
        query,
        render,
        getLocalViewedTime = () => undefined,
        batchSize = CONFIG.BATCH_SIZE,
        debounceDelay = CONFIG.DEBOUNCE_DELAY,
        maxRetries = CONFIG.LIST_QUERY_MAX_RETRIES,
        schedule = setTimeout,
        cancel = clearTimeout,
        logger
    }) {
        const processedCodes = new Set();
        const pendingCodes = [];
        const inFlightCodes = new Set();
        const retryCounts = new Map();
        const retryQueued = new Set();
        let debounceTimer = null;
        let retryTimer = null;

        const renderStatus = (movieItems, code, rawStatus, { persistCache = false } = {}) => {
            const merged = mergeStatusWithLocalViewed(rawStatus, getLocalViewedTime(code));
            if (persistCache) {
                writeCache(code, merged);
            }
            if (forEachMovieItem(movieItems, code, (element) => render(element, merged))) {
                processedCodes.add(code);
                return true;
            }
            return false;
        };

        const scheduleRetryFlush = (delay) => {
            if (retryTimer) cancel(retryTimer);
            retryTimer = schedule(() => {
                retryTimer = null;
                const codes = [...retryQueued];
                retryQueued.clear();
                const currentItems = fetchMovieItems();
                for (const code of codes) {
                    if (currentItems.has(code) && !inFlightCodes.has(code) && !pendingCodes.includes(code)) {
                        pendingCodes.push(code);
                    }
                }
                if (pendingCodes.length > 0) {
                    return flush();
                }
            }, delay);
        };

        const queueFailedBatch = (codes) => {
            let maxAttempt = 0;
            for (const code of codes) {
                const attempts = (retryCounts.get(code) || 0) + 1;
                if (attempts <= maxRetries) {
                    retryCounts.set(code, attempts);
                    retryQueued.add(code);
                    maxAttempt = Math.max(maxAttempt, attempts);
                }
            }
            if (retryQueued.size > 0 && maxAttempt > 0) {
                const delay = retryDelay(maxAttempt);
                logger?.warn(`列表状态查询失败，将在 ${delay / 1000} 秒后重试 ${retryQueued.size} 条记录`);
                scheduleRetryFlush(delay);
            }
        };

        const scheduleFlush = () => {
            if (debounceTimer) cancel(debounceTimer);
            debounceTimer = schedule(flush, debounceDelay);
        };

        const flush = async () => {
            if (debounceTimer) {
                cancel(debounceTimer);
                debounceTimer = null;
            }
            if (pendingCodes.length === 0) return;

            const currentBatch = pendingCodes.splice(0, pendingCodes.length)
                .filter((code) => !inFlightCodes.has(code));
            if (currentBatch.length === 0) return;

            const codesToQuery = [];
            const cachedResults = new Map();

            for (const code of currentBatch) {
                const cached = readCache(code);
                if (cached) {
                    cachedResults.set(code, cached);
                } else {
                    codesToQuery.push(code);
                }
            }

            if (cachedResults.size > 0) {
                const movieItems = fetchMovieItems();
                for (const [code, status] of cachedResults) {
                    renderStatus(movieItems, code, status, { persistCache: false });
                    retryCounts.delete(code);
                    retryQueued.delete(code);
                }
            }

            if (codesToQuery.length === 0) return;

            codesToQuery.forEach((code) => inFlightCodes.add(code));
            try {
                for (let i = 0; i < codesToQuery.length; i += batchSize) {
                    const batch = codesToQuery.slice(i, i + batchSize);
                    try {
                        const results = await query(batch);
                        // 每次异步查询返回后重新获取当前文档中的活节点，避免渲染到被瀑布流替换的旧 DOM
                        const latestMovieItems = fetchMovieItems();
                        const returned = new Set();

                        for (const item of Array.isArray(results) ? results : []) {
                            const code = normalizeCode(item && item.code);
                            if (!code) continue;
                            returned.add(code);
                            renderStatus(latestMovieItems, code, { ...item, code }, { persistCache: true });
                            retryCounts.delete(code);
                            retryQueued.delete(code);
                        }

                        const missing = batch.filter((code) => !returned.has(code));
                        if (missing.length > 0) {
                            queueFailedBatch(missing);
                        }
                    } catch (error) {
                        queueFailedBatch(batch);
                    } finally {
                        batch.forEach((code) => inFlightCodes.delete(code));
                    }
                }
            } finally {
                codesToQuery.forEach((code) => inFlightCodes.delete(code));
            }

            if (pendingCodes.length > 0) {
                scheduleFlush();
            }
        };

        const scan = () => {
            const movieItems = fetchMovieItems();
            collectPendingMovieCodes(movieItems, processedCodes, pendingCodes, inFlightCodes);
            if (pendingCodes.length > 0) {
                scheduleFlush();
            }
        };

        const markProcessed = (code) => {
            const normalized = normalizeCode(code);
            if (!normalized) return;
            processedCodes.add(normalized);
            retryCounts.delete(normalized);
            retryQueued.delete(normalized);
        };

        return {
            scan,
            flush,
            markProcessed,
            processedCodes,
            pendingCodes
        };
    }

    // 当前页已确认的已看时间戳（秒），防止在途的旧 batch-status 响应把刚标记的已看覆写回未看
    const locallyViewedTimes = new Map();
    // 记录本页已渲染的卡片状态，供跨标签仅同步 viewed 时保留 exists / score 字段
    const renderedStatuses = new Map();
    let listReadRefresh = null;

    function renderTrackedMovieItem(element, status) {
        if (status && status.code) {
            renderedStatuses.set(status.code, status);
        }
        renderItemBadges(element, status);
    }

    const listStatusProcessor = createListStatusProcessor({
        getMovieItems,
        getCache,
        setCache,
        query: (codes) => batchQueryStatus(codes, { throwOnError: true }),
        render: renderTrackedMovieItem,
        getLocalViewedTime: (code) => locallyViewedTimes.get(code),
        logger: strategyLog
    });

    /**
     * 扫描页面并处理新项目
     */
    function scanAndProcess() {
        markVrMovieItems();
        listStatusProcessor.scan();
    }

    function applyFreshListStatus(item) {
        const merged = mergeStatusWithLocalViewed(item, locallyViewedTimes.get(item.code));
        if (merged.viewed) {
            const viewTime = Number.isFinite(merged.view_time)
                ? merged.view_time
                : Math.floor(Date.now() / 1000);
            locallyViewedTimes.set(merged.code, viewTime);
        }
        setCache(merged.code, merged);
        if (forEachMovieItem(getMovieItems(), merged.code, (element) => renderTrackedMovieItem(element, merged))) {
            listStatusProcessor.markProcessed(merged.code);
        }
    }

    function applyLocalViewed(code, viewTimeSec) {
        const normalized = normalizeCode(code);
        if (!normalized) return;

        const nowMs = Number.isFinite(viewTimeSec) ? viewTimeSec * 1000 : Date.now();
        const effectiveViewTime = Math.floor(nowMs / 1000);
        const existingLocal = locallyViewedTimes.get(normalized);
        locallyViewedTimes.set(
            normalized,
            Number.isFinite(existingLocal) ? Math.max(existingLocal, effectiveViewTime) : effectiveViewTime
        );

        const cached = getCache(normalized);
        const base = cached || renderedStatuses.get(normalized) || null;
        const merged = buildViewedStatus(normalized, base, nowMs);

        if (base) {
            setCache(normalized, merged);
        } else {
            clearCache(normalized);
        }

        listReadRefresh?.markConfirmed(normalized);

        if (!isDetailPage()) {
            if (forEachMovieItem(getMovieItems(), normalized, (element) => renderTrackedMovieItem(element, merged))) {
                listStatusProcessor.markProcessed(normalized);
            }
        }
    }

    function notifyCodeViewed(code) {
        const normalized = normalizeCode(code);
        if (!normalized) return;

        const viewTimeSec = Math.floor(Date.now() / 1000);
        applyLocalViewed(normalized, viewTimeSec);
        viewedSyncChannel.publish(normalized, viewTimeSec);
    }

    function setupListReadRefresh() {
        const coordinator = createReadRefreshCoordinator({
            query: (codes) => batchQueryStatus(codes, { throwOnError: true }),
            apply: applyFreshListStatus,
            logger: strategyLog
        });

        const collectFromEvent = (event) => {
            const link = event.target?.closest?.('a[href]');
            const item = link?.closest?.('.item, .movie-box, .photo-frame');
            if (item) coordinator.collect(extractCode(item));
        };

        document.addEventListener('click', (event) => {
            if (event.button !== undefined && event.button !== 0) return;
            collectFromEvent(event);
        }, true);

        document.addEventListener('auxclick', (event) => {
            if (event.button !== 1) return;
            collectFromEvent(event);
        }, true);

        return coordinator;
    }

    /**
     * 处理详情页
     */
    async function handleDetailPage() {
        const code = getDetailPageCode();
        if (!code) return;

        strategyLog.log(`详情页: ${code}`);

        // 先尝试显示缓存的状态
        const cached = getCache(code);
        if (cached) {
            renderDetailInfo(cached);
        }

        // 先查询之前的状态（使用短超时，避免弱网查询长期阻塞本次上报）
        const results = await batchQueryStatus([code], { timeout: CONFIG.DETAIL_QUERY_TIMEOUT });
        if (results.length > 0) {
            setCache(code, results[0]);
            renderDetailInfo(results[0]);
        }

        // 上报本次查看记录（成功后通过 trackOutbox.onSuccess 同步缓存并广播给所有列表页）
        trackView(code);
    }

    /**
     * 设置 MutationObserver 监听动态内容
     */
    function setupObserver() {
        const throttledScan = throttle(scanAndProcess, CONFIG.OBSERVER_THROTTLE);

        const observer = new MutationObserver((mutations) => {
            if (mutationsContainMovieItems(mutations)) {
                throttledScan();
            }
        });

        // 观察整个文档
        observer.observe(document.body, {
            childList: true,
            subtree: true
        });

        return observer;
    }

    /**
     * 设置滚动监听（备用方案）
     */
    function setupScrollListener() {
        const throttledScan = throttle(scanAndProcess, CONFIG.OBSERVER_THROTTLE);

        window.addEventListener('scroll', () => {
            // 检查是否接近底部
            const scrollTop = window.scrollY;
            const windowHeight = window.innerHeight;
            const docHeight = document.documentElement.scrollHeight;

            if (scrollTop + windowHeight >= docHeight - 500) {
                throttledScan();
            }
        }, { passive: true });
    }

    // ==================== 初始化 ====================

    function init() {
        strategyLog.log('初始化中...');

        // 跨标签页监听已看同步事件：任一详情页或补报箱上报成功后，列表页零延迟标记
        viewedSyncChannel.subscribe((event) => {
            strategyLog.log(`收到跨标签页已看同步: ${event.code}`);
            applyLocalViewed(event.code, event.view_time);
        });

        // 不阻塞页面初始化，后台恢复历史失败记录。
        trackOutbox.retryDue();

        // 注入样式
        injectStyles();

        if (isDetailPage()) {
            // 详情页处理
            handleDetailPage();
        } else {
            // 列表页处理
            globalThis.__JAVBUS_TRACKER_RESCAN__ = () => scanAndProcess();
            scanAndProcess();
            setupObserver();
            setupScrollListener();
            listReadRefresh = setupListReadRefresh();

            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState !== 'visible') return;
                trackOutbox.retryDue();
                listReadRefresh?.refreshOnVisible();
            });
        }

        strategyLog.log('初始化完成');
    }

    if (globalThis.__JAVBUS_TRACKER_TEST_MODE__) {
        globalThis.__JAVBUS_TRACKER_TEST_EXPORTS__ = {
            normalizeCode,
            retryDelay,
            pendingTrackKey,
            createStrategyLogger,
            createTrackOutbox,
            createReadRefreshCoordinator,
            createViewedSyncChannel,
            createListStatusProcessor,
            buildViewedStatus,
            mergeStatusWithLocalViewed,
            errorMessage,
            batchItems,
            throttle,
            extractCode,
            addMovieItem,
            forEachMovieItem,
            isMovieItemRendered,
            collectPendingMovieCodes,
            mutationsContainMovieItems,
            getMovieItems,
            getLargePreviewImageUrl,
            isPreviewImageUrl,
            resolveLargePreviewImageUrl,
            planPreviewRows,
            getSamplePreviewLoadingAttributes,
            extractPreviewOrigin,
            isJavBusAdImageUrl,
            createPreviewLoadQueue
        };
        return;
    }

    // 等待DOM完全加载
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

})();

// ==================== JAV老司机 (排版增强/瀑布流) ====================
/* jshint -W097 */
(function () {
    'use strict';
    const JAVDB_ITEM_SELECTOR = '.movie-list.v.cols-4.vcols-8 .item, .movie-list.v.cols-4.vcols-5 .item, .movie-list.h.cols-4.vcols-8 .item, .movie-list.h.cols-4.vcols-5 .item';
    const JAVDB_DOMAIN = 'javdb.com';
    const MMTV_DOMAIN = '7mmtv.sx';
    const NAS_QBITTORRENT_URL_KEY = 'nas_qbittorrent_url';
    const NAS_TORRENT_FILTER_TAG = 'filter-small';
    const NAS_AI_SUBTITLE_TAG = 'ai-sub';
    const PREVIEW_SOURCE_KEY = 'preview_image_source';
    const JAVINFO_API_KEY_KEY = 'javinfo_api_key';
    const JAVINFO_PREVIEW_CACHE_PREFIX = 'javinfo_preview_cache_';
    const JAVINFO_PREVIEW_CACHE_TTL = 30 * 24 * 60 * 60 * 1000;
    const PREVIEW_SOURCES = Object.freeze({
        javdb: { label: 'JavDB', description: '免费，无需 API Key' },
        javinfo: { label: 'javinfo API', description: '新账号 50 次免费，之后按次计费' }
    });
    const getLargePreviewImageUrl = globalThis.__JAVBUS_TRACKER_GET_LARGE_PREVIEW_IMAGE_URL__ || ((url) => url);
    const isPreviewImageUrl = globalThis.__JAVBUS_TRACKER_IS_PREVIEW_IMAGE_URL__ || ((url) => /\.(jpe?g|png|webp|avif|gif)(?=([?#].*)?$)/i.test(url));
    const resolveLargePreviewImageUrl = globalThis.__JAVBUS_TRACKER_RESOLVE_LARGE_PREVIEW_IMAGE_URL__ || ((imageUrl) => imageUrl);
    const planPreviewRows = globalThis.__JAVBUS_TRACKER_PLAN_PREVIEW_ROWS__;
    const getSamplePreviewLoadingAttributes = globalThis.__JAVBUS_TRACKER_GET_SAMPLE_PREVIEW_LOADING_ATTRIBUTES__ || ((index) => ({
        loading: 'eager',
        decoding: 'async',
        fetchPriority: index < 5 ? 'high' : 'low'
    }));
    const extractPreviewOrigin = globalThis.__JAVBUS_TRACKER_EXTRACT_PREVIEW_ORIGIN__ || (() => '');
    const isJavBusAdImageUrl = globalThis.__JAVBUS_TRACKER_IS_JAVBUS_AD_IMAGE_URL__ || (() => false);
    const createPreviewLoadQueue = globalThis.__JAVBUS_TRACKER_CREATE_PREVIEW_LOAD_QUEUE__;
    const SAMPLE_PREVIEW_MAX_CONCURRENT = 5;
    const SAMPLE_PREVIEW_LOAD_TIMEOUT_MS = 20000;
    const preconnectedOrigins = new Set();
    let samplePreviewStylesInjected = false;
    let samplePreviewLoadQueue = null;

    function getSamplePreviewLoadQueue() {
        if (!samplePreviewLoadQueue && typeof createPreviewLoadQueue === 'function') {
            samplePreviewLoadQueue = createPreviewLoadQueue(SAMPLE_PREVIEW_MAX_CONCURRENT);
        }
        return samplePreviewLoadQueue;
    }

    function ensurePreviewPreconnect(url) {
        if (typeof document === 'undefined') return;
        const origin = extractPreviewOrigin(url, location.href);
        if (!origin || origin === location.origin || preconnectedOrigins.has(origin)) return;
        const host = document.head || document.documentElement;
        if (!host) return;
        preconnectedOrigins.add(origin);

        const dnsPrefetch = document.createElement('link');
        dnsPrefetch.rel = 'dns-prefetch';
        dnsPrefetch.href = origin;
        host.appendChild(dnsPrefetch);

        const preconnect = document.createElement('link');
        preconnect.rel = 'preconnect';
        preconnect.href = origin;
        preconnect.crossOrigin = 'anonymous';
        host.appendChild(preconnect);
    }

    function ensureSamplePreviewStyles() {
        if (samplePreviewStylesInjected || typeof GM_addStyle !== 'function') return;
        samplePreviewStylesInjected = true;
        GM_addStyle(`
            @keyframes jt-preview-shimmer {
                0% { background-position: 200% 0; }
                100% { background-position: -200% 0; }
            }
            #sample-waterfall {
                display: flex !important;
                flex-wrap: wrap;
                align-items: flex-start;
                gap: 8px;
                width: 100%;
                /* 卡片最小宽度按五列计算，宽图和竖图仍可采用不同宽度 */
                max-width: 1832px;
                margin: 0 0 12px;
            }
            #sample-waterfall .sample-box.jt-large-preview {
                display: block !important;
                box-sizing: border-box;
                flex: 1 1 max(280px, calc((100% - 32px) / 5));
                min-width: 0;
                max-width: 100%;
                width: auto !important;
                height: auto !important;
                margin: 0 !important;
                float: none !important;
                overflow: hidden;
                border-radius: 4px;
            }
            #sample-waterfall.jt-preview-measured .sample-box.jt-large-preview {
                flex: 0 0 var(--jt-preview-width);
                width: var(--jt-preview-width) !important;
            }
            #sample-waterfall .sample-box.jt-large-preview .photo-frame {
                display: flex;
                justify-content: center;
                width: 100% !important;
                height: auto !important;
                margin: 0 !important;
                line-height: 0;
            }
            #sample-waterfall .sample-box.jt-large-preview.jt-preview-loading .photo-frame {
                min-height: 160px;
                background: linear-gradient(90deg, #f2f2f2 25%, #e6e6e6 50%, #f2f2f2 75%);
                background-size: 200% 100%;
                animation: jt-preview-shimmer 1.2s ease-in-out infinite;
            }
            #sample-waterfall .sample-box.jt-large-preview img {
                width: 100% !important;
                max-width: 100% !important;
                height: auto !important;
                display: block;
                opacity: 1;
                transition: opacity .18s ease, transform .18s ease;
            }
            #sample-waterfall .sample-box.jt-large-preview.jt-preview-loading img {
                opacity: 0;
            }
            #sample-waterfall .sample-box.jt-large-preview.jt-preview-loading.jt-preview-has-thumb img {
                opacity: 0.6;
                filter: blur(2px);
            }
            #sample-waterfall .sample-box.jt-large-preview:hover img {
                transform: scale(1.025);
            }
            #jt-preview-status {
                margin: -2px 0 8px;
                color: #777;
                font-size: 12px;
            }
            #jt-preview-status.jt-preview-status-success {color: #3c763d;}
            #jt-preview-status.jt-preview-status-error {color: #a94442;}
        `);
    }

    function cancelImageLoad(img) {
        if (!img || img.nodeType !== 1) return;
        try {
            img.removeAttribute('srcset');
            img.removeAttribute('data-src');
            img.removeAttribute('src');
        } catch (error) { }
    }

    function stripJavBusAdNode(root) {
        if (!root || root.nodeType !== 1) return;
        if (root.matches && root.matches('.ad-box')) {
            root.querySelectorAll('img').forEach(cancelImageLoad);
            root.remove();
            return;
        }
        if (root.tagName === 'IMG') {
            const rawSrc = root.getAttribute('src') || root.currentSrc || '';
            if (isJavBusAdImageUrl(rawSrc)) {
                cancelImageLoad(root);
                const adBox = root.closest && root.closest('.ad-box');
                if (adBox) adBox.remove();
            }
            return;
        }
        if (typeof root.querySelectorAll === 'function') {
            root.querySelectorAll('.ad-box').forEach((adBox) => {
                adBox.querySelectorAll('img').forEach(cancelImageLoad);
                adBox.remove();
            });
            root.querySelectorAll('img').forEach((img) => {
                const rawSrc = img.getAttribute('src') || img.currentSrc || '';
                if (isJavBusAdImageUrl(rawSrc)) {
                    cancelImageLoad(img);
                }
            });
        }
    }

    function isJavBusFamilyHost() {
        const host = String(location.hostname || '').toLowerCase();
        if (!host || /javdb/i.test(host)) return false;
        return /(?:javbus|bus|javsee|seejav|avmoo|avsox)/i.test(host);
    }

    function getPreviewSource() {
        const configured = String(GM_getValue(PREVIEW_SOURCE_KEY, 'javdb') || '').toLowerCase();
        return Object.prototype.hasOwnProperty.call(PREVIEW_SOURCES, configured) ? configured : 'javdb';
    }

    function getJavInfoApiKey() {
        return String(GM_getValue(JAVINFO_API_KEY_KEY, '') || '').trim();
    }

    function configureJavInfoApiKey({ required = false } = {}) {
        const current = getJavInfoApiKey();
        const value = window.prompt(
            '设置 javinfo API Key\n\n' +
            `当前状态：${current ? '已配置' : '未配置'}\n` +
            'Key 只会保存在当前浏览器的油猴脚本存储中，不会写入脚本代码。\n' +
            '请输入新的 jvi_ Key；输入 CLEAR 可清除；取消或留空保持不变。',
            ''
        );
        if (value === null || !value.trim()) {
            if (required && !current) window.alert('切换到 javinfo 前需要先配置 API Key');
            return current || null;
        }

        const normalized = value.trim();
        if (normalized.toUpperCase() === 'CLEAR') {
            GM_deleteValue(JAVINFO_API_KEY_KEY);
            window.alert('已清除 javinfo API Key');
            return '';
        }
        if (!/^jvi_\S+$/i.test(normalized)) {
            window.alert('javinfo API Key 应以 jvi_ 开头，且不能包含空格');
            return null;
        }

        GM_setValue(JAVINFO_API_KEY_KEY, normalized);
        window.alert('javinfo API Key 已保存到当前浏览器');
        return normalized;
    }

    function configurePreviewSource() {
        const current = getPreviewSource();
        const next = current === 'javdb' ? 'javinfo' : 'javdb';
        const currentInfo = PREVIEW_SOURCES[current];
        const nextInfo = PREVIEW_SOURCES[next];
        const shouldSwitch = window.confirm(
            `当前预览图来源：${currentInfo.label}（${currentInfo.description}）\n\n` +
            `是否切换为：${nextInfo.label}（${nextInfo.description}）？`
        );
        if (!shouldSwitch) return;

        if (next === 'javinfo' && !getJavInfoApiKey() && !configureJavInfoApiKey({ required: true })) {
            return;
        }

        GM_setValue(PREVIEW_SOURCE_KEY, next);
        window.alert(`预览图来源已切换为 ${nextInfo.label}`);
        window.location.reload();
    }

    function normalizeNasQbittorrentUrl(value) {
        let address = String(value || '').trim();
        if (!address) return { url: '', error: '请输入 qBittorrent WebUI 地址' };
        if (!/^[a-z][a-z\d+.-]*:\/\//i.test(address)) address = `http://${address}`;

        try {
            const parsed = new URL(address);
            if (!['http:', 'https:'].includes(parsed.protocol)) {
                return { url: '', error: 'qBittorrent 地址仅支持 http:// 或 https://' };
            }
            if (parsed.username || parsed.password) {
                return { url: '', error: '请勿在 qBittorrent 地址中填写用户名或密码' };
            }
            if (parsed.search || parsed.hash) {
                return { url: '', error: 'qBittorrent 地址不能包含查询参数或锚点' };
            }

            const path = parsed.pathname
                .replace(/\/api\/v2\/torrents\/add\/?$/i, '')
                .replace(/\/api\/v2\/?$/i, '')
                .replace(/\/+$/, '');
            return { url: `${parsed.origin}${path}`, error: '' };
        } catch (error) {
            return { url: '', error: 'qBittorrent WebUI 地址格式无效' };
        }
    }

    function getNasQbittorrentUrl() {
        return String(GM_getValue(NAS_QBITTORRENT_URL_KEY, '') || '').trim();
    }

    function configureNasQbittorrentUrl() {
        const current = getNasQbittorrentUrl();
        const value = window.prompt(
            '设置 NAS qBittorrent WebUI 地址\n\n' +
            '一键 NAS 会直接调用 qBittorrent Web API 添加磁力链接。\n' +
            '添加后由 NAS 后台按配置大小过滤，浏览器无需等待元数据。\n' +
            '地址只保存在当前浏览器的油猴脚本存储中。\n\n' +
            '示例：http://nas.example:8080',
            current
        );
        if (value === null) return null;

        if (!value.trim()) {
            GM_deleteValue(NAS_QBITTORRENT_URL_KEY);
            GM_deleteValue('nas_url_template');
            window.alert('已清除 NAS qBittorrent 地址');
            return null;
        }

        const normalized = normalizeNasQbittorrentUrl(value);
        if (normalized.error) {
            window.alert(normalized.error);
            return null;
        }

        GM_setValue(NAS_QBITTORRENT_URL_KEY, normalized.url);
        GM_deleteValue('nas_url_template');
        window.alert(`NAS qBittorrent 地址已保存：\n${normalized.url}`);
        return normalized.url;
    }

    function requestQbittorrent(baseUrl, apiPath, data = null) {
        const requestOrigin = new URL(baseUrl).origin;
        const headers = { Origin: requestOrigin, Referer: `${baseUrl}/` };
        if (data !== null) {
            headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
        }
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: data === null ? 'GET' : 'POST',
                url: `${baseUrl}/api/v2/${apiPath}`,
                headers,
                data: data === null ? undefined : new URLSearchParams(data).toString(),
                timeout: 15000,
                onload: response => {
                    if ([401, 403].includes(response.status)) {
                        reject(new Error('qBittorrent 拒绝访问，请先打开 WebUI 登录，或检查该地址的访问控制'));
                        return;
                    }
                    if (response.status === 404) {
                        reject(new Error('未找到 qBittorrent Web API，请检查 WebUI 地址或反向代理路径'));
                        return;
                    }
                    if (response.status < 200 || response.status >= 300) {
                        reject(new Error(`qBittorrent 返回 HTTP ${response.status || '未知状态'}`));
                        return;
                    }

                    resolve(String(response.responseText || '').trim());
                },
                onerror: () => reject(new Error('无法连接 NAS qBittorrent，请检查地址和网络')),
                ontimeout: () => reject(new Error('连接 NAS qBittorrent 超时'))
            });
        });
    }

    function extractMagnetBtihHex(magnet) {
        if (typeof magnet !== 'string') return '';
        const match = /xt=urn:btih:([0-9a-fA-F]{40})(?:[&#]|$)/i.exec(magnet);
        return match ? match[1].toLowerCase() : '';
    }

    async function requestQbittorrentAdd(baseUrl, magnet, { aiSubtitle = false } = {}) {
        const useAiSubtitle = aiSubtitle === true;
        const version = await requestQbittorrent(baseUrl, 'app/version');
        const match = /^v?(\d+)\.(\d+)(?:\.\d+)*(?:[a-z][\w.-]*)?$/i.exec(version);
        if (!match) {
            throw new Error('qBittorrent 返回了无效版本号，请检查 WebUI 登录状态和地址');
        }
        const major = Number(match[1]);
        const minor = Number(match[2]);
        if ((major !== 4 && major !== 5) || (major === 4 && minor < 5)) {
            throw new Error('NAS 后台过滤需要 qBittorrent 4.5+ 或 5.x');
        }

        // 标签必须与 qbit-upload 的 torrent_filter.tag 配置一致。
        const tags = useAiSubtitle
            ? `${NAS_TORRENT_FILTER_TAG},${NAS_AI_SUBTITLE_TAG}`
            : NAS_TORRENT_FILTER_TAG;
        const data = {
            urls: magnet,
            tags,
            stopCondition: 'MetadataReceived',
            [major === 4 ? 'paused' : 'stopped']: 'false'
        };
        const body = await requestQbittorrent(baseUrl, 'torrents/add', data);
        if (/^Ok\.?$/i.test(body)) return;

        // 同一磁力已存在于 qBittorrent 时，仅在生字幕模式下原地补打 ai-sub 标签。
        if (useAiSubtitle && /^Fails\.?$/i.test(body)) {
            const hash = extractMagnetBtihHex(magnet);
            if (hash) {
                const infoBody = await requestQbittorrent(baseUrl, `torrents/info?hashes=${hash}`);
                let infoList = null;
                try {
                    infoList = JSON.parse(infoBody);
                } catch (error) {
                    infoList = null;
                }
                if (
                    Array.isArray(infoList) &&
                    infoList.some((item) => item && typeof item.hash === 'string' && item.hash.toLowerCase() === hash)
                ) {
                    await requestQbittorrent(baseUrl, 'torrents/addTags', {
                        hashes: hash,
                        tags: NAS_AI_SUBTITLE_TAG
                    });
                    return;
                }
            }
        }

        const detail = body.replace(/\s+/g, ' ').slice(0, 120);
        throw new Error(detail ? `qBittorrent 添加失败：${detail}` : 'qBittorrent 未确认添加成功');
    }

    async function addMagnetToNas(magnet, { aiSubtitle = false } = {}) {
        let configured = getNasQbittorrentUrl();
        let normalized = normalizeNasQbittorrentUrl(configured);
        if (!configured || normalized.error) {
            if (configured && normalized.error) window.alert(`${normalized.error}，请重新设置`);
            configured = configureNasQbittorrentUrl();
            if (!configured) return false;
            normalized = normalizeNasQbittorrentUrl(configured);
        }

        await requestQbittorrentAdd(normalized.url, magnet, { aiSubtitle });
        return true;
    }

    if (globalThis.__JAVBUS_TRACKER_TEST_MODE__) {
        globalThis.__JAVBUS_TRACKER_NAS_TEST_EXPORTS__ = {
            normalizeNasQbittorrentUrl,
            extractMagnetBtihHex,
            requestQbittorrentAdd,
            addMagnetToNas
        };
        return;
    }

    // 瀑布流状态：1：开启、0：关闭
    let waterfallScrollStatus = GM_getValue('scroll_status', 1);

    /**
     * 多线程异步队列 依赖 jQuery 1.8+
     */
    function Queue(n) {
        n = parseInt(n, 10);
        return new Queue.prototype.init((n && n > 0) ? n : 1)
    }

    Queue.prototype = {
        init: function (n) {
            this.threads = [];
            this.taskList = [];
            while (n--) {
                this.threads.push(new this.Thread)
            }
        },
        push: function (callback) {
            if (typeof callback !== 'function') return;
            var index = this.indexOfIdle();
            if (index != -1) {
                this.threads[index].idle(callback);
            } else {
                this.taskList.push(callback);
                for (var i = 0, l = this.threads.length; i < l; i++) {
                    ((thread, self, id) => {
                        thread.idle(() => {
                            if (self.taskList.length > 0) {
                                let promise = self.taskList.shift()();
                                return promise.promise ? promise : $.Deferred().resolve().promise();
                            } else {
                                return $.Deferred().resolve().promise();
                            }
                        })
                    })(this.threads[i], this, i);

                }
            }
        },
        indexOfIdle: function () {
            var threads = this.threads,
                thread = null,
                index = -1;
            for (var i = 0, l = threads.length; i < l; i++) {
                thread = threads[i];
                if (thread.promise.state() === 'resolved') {
                    index = i;
                    break;
                }
            }
            return index;
        },
        Thread: function () {
            this.promise = $.Deferred().resolve().promise();
            this.idle = (callback) => {
                this.promise = this.promise.then(callback)
            }
        }
    };
    Queue.prototype.init.prototype = Queue.prototype;

    class Common {
        static init() {
            const currentJavDbUrl = GM_getValue('javdb_url', undefined);
            if (currentJavDbUrl === undefined || /^(www\.)?javdb368\.com$/i.test(currentJavDbUrl)) {
                GM_setValue('javdb_url', JAVDB_DOMAIN);
            }
            if (GM_getValue('javlib_url', undefined) === undefined) {
                GM_setValue('javlib_url', 'www.javlibrary.com');
            }
            if (GM_getValue('javbus_url', undefined) === undefined) {
                GM_setValue('javbus_url', 'www.javbus.com');
            }

            GM_registerMenuCommand('设置瀑布流状态', () => {
                let current = GM_getValue('scroll_status', 1);
                let next = current === 1 ? 0 : 1;
                if (confirm("当前瀑布流状态：" + (current === 1 ? "开启" : "关闭") + "\n是否切换为：" + (next === 1 ? "开启" : "关闭") + " ?")) {
                    GM_setValue('scroll_status', next);
                    location.reload();
                }
            });

            GM_registerMenuCommand('设置 NAS qBittorrent 地址', configureNasQbittorrentUrl);
            const previewSource = getPreviewSource();
            GM_registerMenuCommand(
                `切换预览图来源（当前：${PREVIEW_SOURCES[previewSource].label}）`,
                configurePreviewSource
            );
            GM_registerMenuCommand(
                `设置 javinfo API Key（${getJavInfoApiKey() ? '已配置' : '未配置'}）`,
                () => configureJavInfoApiKey()
            );
        }

        static parsetext(text) {
            try {
                let doc = document.implementation.createHTMLDocument('');
                doc.documentElement.innerHTML = text;
                return doc;
            } catch (e) {
                console.log('parse error');
            }
        }

        static requestGM_XHR(details) {
            return new Promise((resolve, reject) => {
                GM_xmlhttpRequest({
                    method: details.method ? details.method : "GET",
                    url: details.url,
                    headers: details.headers,
                    timeout: details.timeout > 0 ? details.timeout : 20000,
                    onload: rsp => resolve(rsp),
                    onerror: rsp => {
                        reject(`error`);
                    },
                    ontimeout: rsp => {
                        reject(`timeout`);
                    }
                });
            });
        }

        static getJavDbOrigin() {
            const configured = String(GM_getValue('javdb_url', JAVDB_DOMAIN) || JAVDB_DOMAIN)
                .trim()
                .replace(/^https?:\/\//i, '')
                .replace(/\/.*$/, '');
            return `https://${configured || JAVDB_DOMAIN}`;
        }

        static absoluteUrl(value, baseUrl) {
            try {
                return new URL(value, baseUrl).href;
            } catch (error) {
                return '';
            }
        }

        static normalizeJavDbCode(value) {
            return String(value || '').toUpperCase().replace(/[\s_-]+/g, '');
        }

        static getAvCode(avid) {
            if (avid.match(/-[^0]/g)) return avid;
            if (avid.match(/^[0-9-_]+$/g)) return avid;
            if (avid.match(/^(crazyasia|sm|video_|BrazzersExxtra)+/gi)) return avid;
            avid = avid.replace(/\b(FC2+)/gi, "");
            let letter = avid.match(/[a-z|A-Z]+/gi);
            let num = avid.match(/\d+$/gi)[0];
            if (num.length > 3) {
                num = num.replace(/\b(0+)/gi, "");
                if (num.length < 3) {
                    num = (Array(3).join(0) + num).slice(-3);
                }
            }
            return letter.toString().replace(/,/g, "-") + "-" + num;
        }

        static getDmmId(url) {
            let array = url.split("/");
            let dmmId = array[array.length - 2];
            let num = dmmId.match(/\d+$/gi);
            let prefix = dmmId.replace(num, "");

            if (num) {
                if (!num[0].match(/^00/) && num[0].length < 5) {
                    num = '00' + num;
                }
                return prefix + num;
            } else {
                return null;
            }
        }

        static getOneJavSearchUrl(avid) {
            avid = avid.replace(/-|FC2|PPV/g, "");
            return "https://onejav.com/search/" + avid;
        }

        static getDmmData(dmmIdUrl) {
            if (!dmmIdUrl) return Promise.resolve(null);
            return Common.requestGM_XHR({
                url: dmmIdUrl,
                timeout: 15000,
                headers: {
                    "Accept-Language": "ja-JP",
                    "cookie": "age_check_done=1;"
                },
            }).then((result) => {
                var doc = Common.parsetext(result.responseText);
                let dmmData = {};
                dmmData.collect_num = $(doc).find(".tx-count span").text();
                dmmData.score = $(doc).find(".d-review__average strong").text();
                dmmData.user_num = $(doc).find(".d-review__evaluates strong").text();
                dmmData.url = dmmIdUrl;
                return dmmData;
            }).catch(msg => {
                return {};
            });
        }

        static getJavDbData(avid) {
            const origin = Common.getJavDbOrigin();
            const searchUrl = new URL('/search', origin);
            searchUrl.searchParams.set('f', 'all');
            searchUrl.searchParams.set('q', avid);
            const expectedCode = Common.normalizeJavDbCode(avid);

            return Common.requestGM_XHR({ url: searchUrl.href }).then((result) => {
                const doc = Common.parsetext(result.responseText);
                const item = $(doc).find('.movie-list .item').toArray().find((element) => {
                    const code = $(element).find('.video-title strong').first().text();
                    return Common.normalizeJavDbCode(code) === expectedCode;
                });
                if (!item) throw new Error('JavDB 没查找到此番号');

                const anchor = $(item).find('a.box')[0];
                const href = anchor && anchor.getAttribute('href');
                const url = Common.absoluteUrl(href, origin);
                if (!url) throw new Error('JavDB 详情地址无效');

                return {
                    score: $(item).find('.score>span').text(),
                    url
                };
            });
        }

        static getJavDbPreviewImages(javdbData) {
            if (!javdbData || !javdbData.url) return Promise.resolve([]);

            return Common.requestGM_XHR({ url: javdbData.url, timeout: 15000 }).then((result) => {
                const doc = Common.parsetext(result.responseText);
                const images = [];
                const seen = new Set();

                $(doc).find('.preview-images a.tile-item[href]').each((index, element) => {
                    const large = Common.absoluteUrl(element.getAttribute('href'), javdbData.url);
                    const image = element.querySelector('img');
                    const thumbnail = Common.absoluteUrl(
                        image && (image.getAttribute('src') || image.getAttribute('data-src')),
                        javdbData.url
                    );
                    if (!isPreviewImageUrl(large) || seen.has(large)) return;
                    seen.add(large);
                    images.push({ large, thumbnail: isPreviewImageUrl(thumbnail) ? thumbnail : large });
                });
                return images;
            });
        }

        static getJavInfoPreviewCacheKey(avid) {
            return `${JAVINFO_PREVIEW_CACHE_PREFIX}${Common.normalizeJavDbCode(avid)}`;
        }

        static getJavInfoPreviewCache(avid) {
            const key = Common.getJavInfoPreviewCacheKey(avid);
            const cached = GM_getValue(key, null);
            if (!cached || typeof cached !== 'object' || !Number.isFinite(cached.savedAt)) return null;
            if (Date.now() - cached.savedAt > JAVINFO_PREVIEW_CACHE_TTL) {
                GM_deleteValue(key);
                return null;
            }

            return {
                images: Common.normalizePreviewImages(cached.images),
                provider: String(cached.provider || ''),
                cached: true
            };
        }

        static getPreviewImageValue(value, fields = []) {
            if (typeof value === 'string') return value;
            if (!value || typeof value !== 'object') return '';
            for (const field of fields) {
                if (typeof value[field] === 'string' && value[field]) return value[field];
            }
            return '';
        }

        static normalizePreviewImages(values, thumbnails = [], baseUrl = 'https://api.javinfo.dev/') {
            const imageValues = Array.isArray(values) ? values : [];
            const thumbnailValues = Array.isArray(thumbnails) ? thumbnails : [];
            const images = [];
            const seen = new Set();

            imageValues.forEach((value, index) => {
                const largeValue = Common.getPreviewImageValue(
                    value,
                    ['large', 'full', 'url', 'src', 'image']
                );
                const thumbnailValue = (typeof value === 'object' && Common.getPreviewImageValue(
                    value,
                    ['thumbnail', 'thumb', 'small', 'preview']
                )) || Common.getPreviewImageValue(
                    thumbnailValues[index],
                    ['thumbnail', 'thumb', 'small', 'preview', 'url', 'src', 'image']
                );
                const large = Common.absoluteUrl(largeValue, baseUrl);
                const thumbnail = Common.absoluteUrl(thumbnailValue, baseUrl);
                if (!isPreviewImageUrl(large) || seen.has(large)) return;
                seen.add(large);
                images.push({
                    large,
                    thumbnail: isPreviewImageUrl(thumbnail) ? thumbnail : large
                });
            });
            return images;
        }

        static getJavInfoImagesFromPayload(payload) {
            const record = payload && payload.result;
            if (!record || typeof record !== 'object') {
                throw new Error('javinfo 返回了无效数据');
            }
            const extra = record.extra && typeof record.extra === 'object' ? record.extra : {};
            const baseUrl = extra.pageUrl || extra.url || 'https://api.javinfo.dev/';
            const groups = [
                [record.galleryFull, record.galleryThumb],
                [extra.galleryFull, extra.galleryThumb],
                [record.sampleImages, record.sampleThumbs],
                [extra.sampleImages, extra.sampleThumbs],
                [record.gallery, record.thumbnails],
                [extra.gallery, extra.thumbnails]
            ];
            const images = [];
            const seen = new Set();

            groups.forEach(([largeValues, thumbnailValues]) => {
                Common.normalizePreviewImages(largeValues, thumbnailValues, baseUrl).forEach((image) => {
                    if (seen.has(image.large)) return;
                    seen.add(image.large);
                    images.push(image);
                });
            });
            return images;
        }

        static getJavInfoPreviewImages(avid) {
            const cached = Common.getJavInfoPreviewCache(avid);
            if (cached) return Promise.resolve(cached);

            const apiKey = getJavInfoApiKey();
            if (!apiKey) {
                const error = new Error('尚未配置 javinfo API Key');
                error.code = 'MISSING_API_KEY';
                return Promise.reject(error);
            }

            const url = new URL('/movie', 'https://api.javinfo.dev');
            url.searchParams.set('q', avid);
            url.searchParams.set('providers', 'fanza,dmm,javdatabase,javlibrary');

            return Common.requestGM_XHR({
                url: url.href,
                timeout: 20000,
                headers: {
                    Accept: 'application/json',
                    'x-javinfo-key': apiKey
                }
            }).then((response) => {
                let payload = null;
                try {
                    payload = JSON.parse(response.responseText || response.response || '');
                } catch (error) {
                    if (Number(response.status) === 200) throw new Error('javinfo 返回了无效 JSON');
                }

                const status = Number(response.status || 0);
                if (status !== 200) {
                    const error = new Error(payload && payload.message ? payload.message : `javinfo HTTP ${status || 'error'}`);
                    error.status = status;
                    throw error;
                }

                const returnedCode = payload && payload.result && payload.result.dvdId;
                if (returnedCode && Common.normalizeJavDbCode(returnedCode) !== Common.normalizeJavDbCode(avid)) {
                    throw new Error('javinfo 返回的番号与当前页面不一致');
                }

                const images = Common.getJavInfoImagesFromPayload(payload);
                const result = {
                    images,
                    provider: String(payload.source || ''),
                    cached: false
                };
                GM_setValue(Common.getJavInfoPreviewCacheKey(avid), {
                    savedAt: Date.now(),
                    provider: result.provider,
                    images
                });
                return result;
            });
        }
    };

    class Jav {
        static getAvidAndChgPage() {
            let AVID = $('.header')[0].nextElementSibling.textContent;
            $('.header')[0].nextElementSibling.id = "avid";
            $('#avid').empty().attr("title", "点击复制番号").attr("avid", AVID);
            let a_avid = document.createElement('a');
            $(a_avid).attr("href", "#").append(AVID);
            $(a_avid).click((e) => {
                e.preventDefault();
                GM_setClipboard($('#avid').attr("avid"));
                $(a_avid).text("已复制 ✓");
                setTimeout(() => $(a_avid).text(AVID), 1000);
            });
            $('#avid').append(a_avid);
            $('#avid').after("<span style='color:red;'>(←点击复制)</span>");
            $($('.header')[0]).attr("class", "header_hobby");
            return AVID;
        }

        static waterfallButton() {
            let a3 = document.createElement('a');
            (waterfallScrollStatus > 0) ? $(a3).append('关闭瀑布流&nbsp;&nbsp;') : $(a3).append('开启瀑布流&nbsp;&nbsp;');
            $(a3).css({
                "color": "blue",
                "font": "bold 12px monospace"
            });
            $(a3).attr("href", "#");
            $(a3).click(function (e) {
                e.preventDefault();
                if ((/关闭/g).test($(this).html())) {
                    GM_setValue('scroll_status', 0);
                } else {
                    GM_setValue('scroll_status', 1);
                }
                window.location.reload();
            });
            return a3;
        }

        static enhanceSamplePreviewImages() {
            const container = document.getElementById('sample-waterfall');
            if (!container) return;

            ensureSamplePreviewStyles();
            const links = Array.from(container.querySelectorAll(':scope > a'));
            if (!links.length) return;

            const queue = getSamplePreviewLoadQueue();
            links.forEach((element, index) => {
                const image = element.querySelector('img');
                if (!image) return;

                const rawAttrSrc = image.getAttribute('src') || '';
                const sourceUrl = element.dataset.thumbnail || rawAttrSrc || image.currentSrc || image.getAttribute('data-src') || '';
                const largeSrc = resolveLargePreviewImageUrl(sourceUrl, element.href);
                if (!largeSrc) return;

                ensurePreviewPreconnect(largeSrc);

                element.href = largeSrc;
                element.classList.add('jt-large-preview');

                const loadAttrs = getSamplePreviewLoadingAttributes(index, SAMPLE_PREVIEW_MAX_CONCURRENT);
                image.loading = loadAttrs.loading;
                image.decoding = loadAttrs.decoding;
                if ('fetchPriority' in image) {
                    image.fetchPriority = loadAttrs.fetchPriority;
                } else {
                    image.setAttribute('fetchpriority', loadAttrs.fetchPriority);
                }

                if (!image._jtPreviewLayoutObserved) {
                    image.addEventListener('load', () => this.scheduleSamplePreviewLayout());
                    image._jtPreviewLayoutObserved = true;
                }

                const thumbnailSrc = element.dataset.thumbnail || sourceUrl;
                if (isPreviewImageUrl(thumbnailSrc) && thumbnailSrc !== largeSrc) {
                    element.dataset.thumbnail = thumbnailSrc;
                }

                if (image.dataset.largePreviewFailed === largeSrc) {
                    element.classList.remove('jt-preview-loading', 'jt-preview-has-thumb');
                    delete image.dataset.jtLargePending;
                    return;
                }

                if (image.dataset.jtLargeTarget === largeSrc) return;

                const alreadyLoadedLarge = image.currentSrc === largeSrc && image.complete && image.naturalWidth > 0;
                if (alreadyLoadedLarge) {
                    image.dataset.jtLargeTarget = largeSrc;
                    delete image.dataset.jtLargePending;
                    element.classList.remove('jt-preview-loading', 'jt-preview-has-thumb');
                    return;
                }

                image.dataset.jtLargeTarget = largeSrc;
                image.dataset.jtLargePending = '1';
                element.classList.add('jt-preview-loading');

                const hasLoadedThumbnail = image.complete && image.naturalWidth > 0 && rawAttrSrc && rawAttrSrc !== largeSrc;
                if (hasLoadedThumbnail) {
                    element.classList.add('jt-preview-has-thumb');
                } else if (rawAttrSrc && rawAttrSrc !== largeSrc) {
                    // 趁早取消尚未下完的低清缩略图请求，避免继续占用主站 HTTP/2 流。
                    cancelImageLoad(image);
                } else {
                    image.removeAttribute('srcset');
                    image.removeAttribute('data-src');
                }

                const startLargeLoad = (done) => {
                    let settled = false;
                    let timeoutId = null;
                    const finalize = () => {
                        if (settled) return;
                        settled = true;
                        if (timeoutId) {
                            clearTimeout(timeoutId);
                            timeoutId = null;
                        }
                        image.removeEventListener('load', onLoad);
                        image.removeEventListener('error', onError);
                        if (typeof done === 'function') done();
                    };

                    const onLoad = () => {
                        delete image.dataset.jtLargePending;
                        element.classList.remove('jt-preview-loading', 'jt-preview-has-thumb');
                        this.scheduleSamplePreviewLayout();
                        finalize();
                    };

                    const onError = () => {
                        delete image.dataset.jtLargePending;
                        element.classList.remove('jt-preview-loading', 'jt-preview-has-thumb');
                        image.dataset.largePreviewFailed = largeSrc;
                        if (isPreviewImageUrl(thumbnailSrc) && thumbnailSrc !== largeSrc) {
                            image.src = thumbnailSrc;
                        }
                        this.scheduleSamplePreviewLayout();
                        finalize();
                    };

                    image.addEventListener('load', onLoad);
                    image.addEventListener('error', onError);
                    timeoutId = setTimeout(finalize, SAMPLE_PREVIEW_LOAD_TIMEOUT_MS);

                    image.removeAttribute('srcset');
                    image.removeAttribute('data-src');
                    image.src = largeSrc;

                    if (image.complete && image.naturalWidth > 0 && (image.currentSrc === largeSrc || image.src === largeSrc)) {
                        onLoad();
                    }
                };

                if (queue) {
                    queue.enqueue(`${index}:${largeSrc}`, startLargeLoad);
                } else {
                    startLargeLoad();
                }
            });
            this.observeSamplePreviewLayout();
        }

        static scheduleSamplePreviewLayout() {
            const container = document.getElementById('sample-waterfall');
            if (!container || container._jtPreviewLayoutFrame) return;
            container._jtPreviewLayoutFrame = requestAnimationFrame(() => {
                container._jtPreviewLayoutFrame = null;
                const items = Array.from(container.querySelectorAll(':scope > a.jt-large-preview'));
                if (!items.length || !container.clientWidth) return;

                const sizes = items.map((item) => {
                    const image = item.querySelector('img');
                    return image && image.dataset.jtLargePending !== '1' && image.complete && image.naturalWidth
                        ? { width: image.naturalWidth, height: image.naturalHeight }
                        : { width: 800, height: 450 };
                });
                planPreviewRows(sizes, container.clientWidth).forEach(({ start, widths }) => {
                    widths.forEach((width, index) => {
                        items[start + index].style.setProperty('--jt-preview-width', `${width}px`);
                    });
                });
                container.classList.add('jt-preview-measured');
            });
        }

        static observeSamplePreviewLayout() {
            const container = document.getElementById('sample-waterfall');
            if (!container) return;
            if (!container._jtPreviewResizeObserver && typeof ResizeObserver !== 'undefined') {
                let previousWidth = container.clientWidth;
                container._jtPreviewResizeObserver = new ResizeObserver(() => {
                    const width = container.clientWidth;
                    if (width !== previousWidth) {
                        previousWidth = width;
                        this.scheduleSamplePreviewLayout();
                    }
                });
                container._jtPreviewResizeObserver.observe(container);
            }
            this.scheduleSamplePreviewLayout();
        }

        static ensureSamplePreviewContainer() {
            const existing = document.getElementById('sample-waterfall');
            if (existing) return existing;

            const movieRow = document.querySelector('.container .row.movie');
            const host = movieRow && movieRow.closest('.container');
            if (!host) return null;

            const heading = document.createElement('h4');
            heading.className = 'jt-external-preview-heading';
            heading.textContent = '样品图像';

            const container = document.createElement('div');
            container.id = 'sample-waterfall';

            const magnetHeading = Array.from(host.children).find((element) =>
                element.tagName === 'H4' && /磁力|magnet/i.test(element.textContent || '')
            );
            host.insertBefore(heading, magnetHeading || null);
            host.insertBefore(container, magnetHeading || null);
            return container;
        }

        static setPreviewStatus(message, state = '') {
            let status = document.getElementById('jt-preview-status');
            if (!message) {
                if (status) status.remove();
                return;
            }

            const container = this.ensureSamplePreviewContainer();
            if (!container) return;
            if (!status) {
                status = document.createElement('p');
                status.id = 'jt-preview-status';
                container.parentNode.insertBefore(status, container);
            }
            status.className = state ? `jt-preview-status-${state}` : '';
            status.textContent = message;
        }

        static getJavInfoPreviewError(error) {
            if (error && error.code === 'MISSING_API_KEY') {
                return ['尚未配置 javinfo API Key，请在油猴菜单中设置', 'error'];
            }
            const status = Number(error && error.status);
            if (status === 401) return ['javinfo API Key 无效，请在油猴菜单中重新设置', 'error'];
            if (status === 402) return ['javinfo 免费额度或账户余额已用完', 'error'];
            if (status === 404) return ['javinfo 暂无可用预览图', 'empty'];
            if (status === 429) return ['javinfo 请求过快，请稍后重试', 'error'];
            return ['javinfo 预览图加载失败', 'error'];
        }

        static autoLoadPreviewImages(avid, javdbDataPromise) {
            (async () => {
                if (document.querySelectorAll('#sample-waterfall > a').length > 0) {
                    this.enhanceSamplePreviewImages();
                    return;
                }

                const previewSource = getPreviewSource();
                const sourceInfo = PREVIEW_SOURCES[previewSource];
                this.setPreviewStatus(`正在从 ${sourceInfo.label} 查找预览图…`, 'loading');
                try {
                    let previewResult;
                    if (previewSource === 'javinfo') {
                        previewResult = await Common.getJavInfoPreviewImages(avid);
                    } else {
                        const javdbData = await javdbDataPromise;
                        previewResult = {
                            images: await Common.getJavDbPreviewImages(javdbData),
                            provider: 'javdb',
                            cached: false
                        };
                    }
                    const previewImages = previewResult.images;

                    if (document.querySelectorAll('#sample-waterfall > a').length > 0) {
                        this.enhanceSamplePreviewImages();
                        this.setPreviewStatus('');
                        return;
                    }
                    if (previewImages.length === 0) {
                        this.setPreviewStatus(`${sourceInfo.label} 暂无可用预览图`, 'empty');
                        return;
                    }

                    const container = this.ensureSamplePreviewContainer();
                    if (!container) return;
                    previewImages.forEach(({ large, thumbnail }, index) => {
                        ensurePreviewPreconnect(large);
                        const link = document.createElement('a');
                        link.className = 'sample-box jt-external-preview';
                        link.href = large;
                        link.dataset.source = previewSource;
                        link.dataset.thumbnail = thumbnail;

                        const frame = document.createElement('div');
                        frame.className = 'photo-frame';
                        const image = document.createElement('img');
                        image.alt = `${avid} ${sourceInfo.label} 预览图 ${index + 1}`;
                        image.title = image.alt;
                        const loadAttrs = getSamplePreviewLoadingAttributes(index, SAMPLE_PREVIEW_MAX_CONCURRENT);
                        image.loading = loadAttrs.loading;
                        image.decoding = loadAttrs.decoding;
                        frame.appendChild(image);
                        link.appendChild(frame);
                        container.appendChild(link);
                    });

                    this.enhanceSamplePreviewImages();
                    const provider = previewSource === 'javinfo' && previewResult.provider
                        ? ` / ${previewResult.provider}`
                        : '';
                    const cached = previewResult.cached ? '（本地缓存）' : '';
                    this.setPreviewStatus(
                        `已从 ${sourceInfo.label}${provider} 自动补充 ${previewImages.length} 张预览图${cached}`,
                        'success'
                    );
                } catch (error) {
                    if (previewSource === 'javinfo') {
                        const [message, state] = this.getJavInfoPreviewError(error);
                        this.setPreviewStatus(message, state);
                    } else {
                        this.setPreviewStatus('JavDB 预览图加载失败', 'error');
                    }
                }
            })();
        }

        static collapseMagnetTable() {
            const table = document.getElementById('magnet-table');
            if (!table || document.getElementById('jt-magnet-toggle')) return;

            const button = document.createElement('button');
            button.id = 'jt-magnet-toggle';
            button.type = 'button';
            button.className = 'btn btn-default btn-sm';
            button.textContent = '展开磁力链接';
            button.style.margin = '0 0 10px 0';

            table.style.display = 'none';
            table.parentNode.insertBefore(button, table);

            button.addEventListener('click', () => {
                const hidden = table.style.display === 'none';
                table.style.display = hidden ? '' : 'none';
                button.textContent = hidden ? '隐藏磁力链接' : '展开磁力链接';
            });
        }

        static javBusScript() {
            let a3 = this.waterfallButton();
            if ((/(JavBus|AVMOO|AVSOX)/g).test(document.title) || $("footer:contains('JavBus')").length) {
                ensureSamplePreviewStyles();
                GM_addStyle(`
                    .info p {line-height: 18px!important;}
                    .screencap img{	width:100%;	max-width: 1000px;}
                    .jt-magnet-actions {
                        display: inline-flex;
                        align-items: center;
                        justify-content: center;
                        gap: 8px;
                        white-space: nowrap;
                    }
                    .jt-magnet-actions .nong-nas {font-weight: 600;}
                    .jt-magnet-actions .nong-nas-sub {
                        color: #764ba2;
                        font-weight: 600;
                    }
                `);

                $('#navbar ul.nav.navbar-nav li:eq(0)').after(`<li><a href="https://onejav.com/popular/?amateur=1" target="_blank" style="color: red;">FC2</a></li>`);
                $('#navbar ul.nav.navbar-nav li:eq(0)').after('<li><a href="/search/VR&type=1" style="color: red;">VR</a></li>');

                let li_elem = document.createElement('li');
                $(li_elem).append($(a3));
                $(".visible-md-block").closest(".dropdown").after($(li_elem));
                $(".active").closest(".navbar-nav").append($(li_elem));
                $(".ad-box").remove();

                thirdparty.waterfallScrollInit();

                if ($('.header').length && $('meta[name="keywords"]').length) {
                    let AVID = this.getAvidAndChgPage();

                    $('p.header').before('<p id="zuobiao"></p>');
                    let $p_zuobiao = $('#zuobiao');

                    this.enhanceSamplePreviewImages();

                    let a_imgs = $('#sample-waterfall>a');
                    if (a_imgs.length && !$('a.avatar-box[href*="uncensored"]').length && !location.hostname.includes('javbus.org')
                        && $('#sample-waterfall>a[href*="pics.dmm"]').length) {
                        Common.getDmmData(`https://www.dmm.co.jp/digital/videoa/-/detail/=/cid=${Common.getDmmId(a_imgs[0].href)}/`).then((dmmData) => {
                            if (dmmData.score) {
                                $p_zuobiao.before(`
                                    <p>
                                        <span class="header">
                                            <a target="_blank" href="${dmmData.url}" style="color: blue;">DMM&nbsp;评:</a>
                                        </span>
                                        ${dmmData.score.replace("点", "分")}, ${dmmData.user_num}人评, ${dmmData.collect_num}收藏
                                    </p>
                                `);
                            }
                        });
                    }

                    const javdbDataPromise = Common.getJavDbData(AVID);
                    javdbDataPromise.then((javdbData) => {
                        let score = javdbData.score.trim().replace("由", "").replace("人評價", "人评");
                        $p_zuobiao.after(`
                            <p>
                                <span class="header"><a target="_blank" href="${javdbData.url}" style="color: blue;">javdb评:</a></span>
                                ${score}
                            </p>
                        `);
                    }).catch(() => { });
                    this.autoLoadPreviewImages(AVID, javdbDataPromise);

                    $('.col-md-3.info').append(`
                        <p>
                            <span class="header">在线预览:</span>
                            <a href="https://missav.com/cn/${AVID}" target="_blank" style="color: rgb(204, 0, 0);" title="需解封印">missav&nbsp;</a>
                            <a href="https://${MMTV_DOMAIN}/zh/censored_search/all/${AVID}/1.html" target="_blank" style="color: rgb(204, 0, 0);" title="需解封印">7mmtv&nbsp;</a>
                            <a href="https://supjav.com/zh/?s=${AVID}" target="_blank" style="color: rgb(204, 0, 0);" title="需解封印">supjav&nbsp;</a>
                        </p>
                    `);
                    $('.col-md-3.info').append(`
                        <p id="linkJump">
                            <span class="header">JAV跳转:</span>
                            <a href="https://${GM_getValue('javlib_url')}/cn/vl_searchbyid.php?keyword=${AVID}" target="_blank" style="color: rgb(204, 0, 0);">JavLib&nbsp;</a>
                        </p>
                    `);

                    // 增强磁力表格操作功能
                    const $magnetHeader = $('#magnet-table tbody tr').first();
                    if ($magnetHeader.length && !$magnetHeader.find('.jt-magnet-actions-heading').length) {
                        $magnetHeader.append('<td class="jt-magnet-actions-heading" style="text-align:center;white-space:nowrap">操作</td>');
                    }
                    this.collapseMagnetTable();

                    const enhanceMagnetTable = () => {
                        let tr_array = $('#magnet-table tr[height="35px"]');
                        for (var i = 0; i < tr_array.length; i++) {
                            let trEle = tr_array[i];
                            if ($(trEle).find('.jt-magnet-actions-cell').length > 0) continue;

                            const magnetLink = $(trEle).find('a[href^="magnet:"]')[0];
                            if (!magnetLink) continue;
                            const magnetUrl = magnetLink.href;
                            const cell = document.createElement('td');
                            cell.className = 'jt-magnet-actions-cell';
                            cell.style.textAlign = 'center';

                            const actions = document.createElement('div');
                            actions.className = 'jt-magnet-actions';
                            const copyLink = document.createElement('a');
                            copyLink.className = 'nong-copy';
                            copyLink.href = magnetUrl;
                            copyLink.textContent = '复制';
                            copyLink.addEventListener('click', function (e) {
                                e.preventDefault();
                                GM_setClipboard(magnetUrl);
                                $(this).text("成功");
                                setTimeout(() => $(this).text("复制"), 1000);
                            });

                            const nasButtons = [];
                            const createNasActionLink = ({ className, label, title, aiSubtitle }) => {
                                const link = document.createElement('a');
                                link.className = className;
                                link.href = '#';
                                link.textContent = label;
                                link.title = title;
                                let resetTimer = null;
                                link.addEventListener('click', async function (e) {
                                    e.preventDefault();
                                    if (actions.dataset.nasPending === '1') return;

                                    if (resetTimer) {
                                        clearTimeout(resetTimer);
                                        resetTimer = null;
                                    }
                                    actions.dataset.nasPending = '1';
                                    nasButtons.forEach((btn) => {
                                        btn.setAttribute('aria-disabled', 'true');
                                        btn.style.pointerEvents = 'none';
                                    });
                                    $(this).text('添加中…');
                                    try {
                                        const added = await addMagnetToNas(magnetUrl, { aiSubtitle });
                                        if (!added) {
                                            $(this).text(label);
                                            return;
                                        }
                                        $(this).text('已提交');
                                    } catch (error) {
                                        console.error('[JAV老司机] 一键 NAS 添加失败:', error);
                                        $(this).text('添加失败');
                                        window.alert(`添加到 NAS 失败：${error.message || error}`);
                                    } finally {
                                        delete actions.dataset.nasPending;
                                        nasButtons.forEach((btn) => {
                                            btn.removeAttribute('aria-disabled');
                                            btn.style.pointerEvents = '';
                                        });
                                        resetTimer = setTimeout(() => {
                                            resetTimer = null;
                                            if (actions.dataset.nasPending !== '1') $(this).text(label);
                                        }, 1500);
                                    }
                                });
                                nasButtons.push(link);
                                return link;
                            };

                            const nasLink = createNasActionLink({
                                className: 'nong-nas',
                                label: '一键NAS',
                                title: '提交到 NAS，获取元数据后由后台按配置大小过滤',
                                aiSubtitle: false
                            });
                            const nasSubLink = createNasActionLink({
                                className: 'nong-nas nong-nas-sub',
                                label: '一键NAS（生字幕）',
                                title: '提交到 NAS，下载完成后自动提取音频并加入 AI 字幕队列',
                                aiSubtitle: true
                            });

                            actions.appendChild(copyLink);
                            actions.appendChild(nasLink);
                            actions.appendChild(nasSubLink);
                            cell.appendChild(actions);
                            trEle.appendChild(cell);
                        }
                    };

                    enhanceMagnetTable();
                    const observer = new MutationObserver(() => {
                        enhanceMagnetTable();
                    });
                    const targetNode = document.getElementById('magnet-table');
                    if (targetNode) observer.observe(targetNode, { childList: true });
                }
            }
        }

        static javDBScript() {
            if ((/(JavDB)/g).test(document.title)) {
                if ($('.app-desktop-banner').length) $('.app-desktop-banner').remove();
                if ($('.modal.is-active.over18-modal').length) $('.modal.is-active.over18-modal').remove();

                $('.navbar-dropdown.is-boxed .navbar-item:contains("FC2")')
                    .attr("href", "/advanced_search?type=3&score_min=4.2&score_max=&released_start=&released_end=&actors%5B%5D=&tags%5B%5D=&p=0&d=0&d=1&c=0&s=0&i=0&v=0&commit=檢索&lm=h").attr("style", "color: red;");
                $('.navbar-dropdown.is-boxed .navbar-item:eq(0)')
                    .after('<a class="navbar-item" href="/advanced_search?type=0&score_min=4.2&score_max=&released_start=&released_end=&actors%5B%5D=&tags%5B%5D=&tags%5B%5D=212%7CVR&p=0&d=0&d=1&c=0&s=0&i=0&v=0&commit=檢索&lm=h" style="color: red;">VR</a>');

                thirdparty.waterfallScrollInit();

                if (!$("#waterfall").hasClass("v cols-4 vcols-8")) {
                    if (!$(".tabs.is-boxed").length) {
                        $("#waterfall").before(`<div class="tabs is-boxed" style="justify-content: flex-end;"></div>`);
                    }
                    $(".tabs.is-boxed").before(`<a name="maodian" style="position: relative;top: -60px;"></a>`);
                    $('.tabs.is-boxed').append(`
                        <div style="display: flex;">
                            <div class="is-active" style="border: 1px solid #3273dc;">
                                <a id="javtopusernum" href="#maodian" style="background-color: white;color: #3273dc;font-weight: bold;">
                                    <span>评分人数排序</span>
                                </a>
                            </div>
                            <div class="is-active" style="border: 1px solid #3273dc;">
                                <a id="javtopscore" href="#maodian" style="background-color: white;color: #3273dc;font-weight: bold;">
                                    <span>JAV评分排序</span>
                                </a>
                            </div>
                            <div style="border: 1px solid #3273dc;background-color: #f5f5f5;height: 2.8em;display: flex;">
                                <a href="#maodian" style="color: #3273dc; font-weight: bold;">
                                    <span>屏蔽评分人数&nbsp&lt;&nbsp</span>
                                </a>
                                <input id="offusernum" name="offusernum" class="input" placeholder="0&nbsp人数" min="0" max="9999" type="number"
                                        style="height: 1.5em;width: 5.5em;padding: 2px;margin: 0.6em 1em 0 0;">
                            </div>
                        </div>
                    `);

                    $('#javtopscore').click((e) => {
                        e.preventDefault();
                        let div_array = $(JAVDB_ITEM_SELECTOR);
                        div_array.sort((a, b) => {
                            let a_score = parseFloat($(a).attr("score")) || 0;
                            let b_score = parseFloat($(b).attr("score")) || 0;
                            return b_score - a_score;
                        });
                        div_array.detach().appendTo("#waterfall");
                        $('#javtopscore').css("background-color", "#3273dc").css("color", "white");
                        $('#javtopusernum').css("background-color", "white").css("color", "#3273dc");
                    });

                    $('#javtopusernum').click((e) => {
                        e.preventDefault();
                        let div_array = $(JAVDB_ITEM_SELECTOR);
                        div_array.sort((a, b) => {
                            let a_score = parseFloat($(a).attr("usernum")) || 0;
                            let b_score = parseFloat($(b).attr("usernum")) || 0;
                            return b_score - a_score;
                        });
                        div_array.detach().appendTo("#waterfall");
                        $('#javtopusernum').css("background-color", "#3273dc").css("color", "white");
                        $('#javtopscore').css("background-color", "white").css("color", "#3273dc");
                    });

                    $('#offusernum').change(() => {
                        let offusernum = $('#offusernum').val();
                        if (offusernum) {
                            $(JAVDB_ITEM_SELECTOR).toArray().forEach(e => {
                                parseInt($(e).attr("usernum") || 0) < parseInt(offusernum) ? $(e).hide() : $(e).show();
                            });
                        }
                    });

                    if ($("div.video-detail").length > 0) {
                        $("div.top-meta").remove();
                    }
                }
            }
        }
    }

    var thirdparty = {
        waterfallScrollInit: () => {
            var w = new thirdparty.waterfall({});
            var $pages = $('div#waterfall div.item');
            if ($pages.length) {
                $pages[0].parentElement.parentElement.id = "waterfall_h";
                if ((/(JavBus|AVMOO|AVSOX)/g).test(document.title) || $("footer:contains('JavBus')").length) {
                    w = new thirdparty.waterfall({
                        next: 'a#next',
                        item: 'div#waterfall div.item',
                        cont: $('.masonry').length ? '.masonry' : '#waterfall',
                        pagi: '.pagination-lg',
                    });
                }
                if ((/(AVMOO|AVSOX)/g).test(document.title)) {
                    w = new thirdparty.waterfall({
                        next: 'a[name="nextpage"]',
                        item: 'div#waterfall div.item',
                        cont: '#waterfall',
                        pagi: '.pagination',
                    });
                }
            }

            var $pages4 = $(JAVDB_ITEM_SELECTOR);
            if ($pages4.length) {
                GM_addStyle(`
                            .container {max-width: inherit !important;}
                            .tags{display: block !important;}
                            .tag.hobby{display: block;float: right;color: #fff;line-height: 2em;}
                        `);
                $pages4[0].parentElement.id = "waterfall";
                w = new thirdparty.waterfall({
                    next: '.pagination .pagination-next',
                    item: JAVDB_ITEM_SELECTOR,
                    cont: '#waterfall',
                    pagi: '.pagination',
                });
            }

            w.setSecondCallback((cont, elems) => {
                if (location.pathname.includes('/star/') && elems) {
                    cont.append(elems.slice(1));
                } else {
                    cont.append(elems);
                }
            });

            w.setFourthCallback((elems) => {
                if (((/(JavBus|AVMOO|AVSOX)/g).test(document.title) || $("footer:contains('JavBus')").length) && elems) {
                    if (location.pathname.search('/searchstar|/actresses|/&mdl=favor&sort=4') < 0) {
                        for (let i = 0; i < elems.length; i++) {
                            if ($(elems[i]).find("div.avatar-box").length > 0) continue;
                            let spanEle = $(elems[i]).find("div.photo-info span")[0];
                            if (spanEle && $(spanEle).html().indexOf("<br>") > -1) {
                                let t1 = $(spanEle).html().substr($(spanEle).html().indexOf("<br>") + 4);
                                let t2 = $(spanEle).html().substr(0, $(spanEle).html().indexOf("<br>"));
                                $(spanEle).html(t1 + "<br>" + t2);
                            }
                        }
                    }
                }

                if ((/(JavDB)/g).test(document.title) && elems) {
                    elems.toArray().forEach(e => {
                        $(e).find(".tags.has-addons span:not(.tag.is-success,.tag.is-warning)").remove();
                        if ($(e).find(".tag.is-warning").length) {
                            $(e).find(".tag.is-warning").text("含中字");
                        }
                        let $div = $(e).find(".tags.has-addons").eq(0);
                        let avid = $(e).find(".video-title strong").text();

                        if (!$div.children().length) {
                            $div.append(`<span class="tag is-success" style="background-color:#fff;">.</span>`);
                        }
                        if (!$("#waterfall").hasClass("v cols-4 vcols-8")) {
                            $div.append(`
                                        <a title="无码 JAV资源站" href="https://${GM_getValue('javbus_url')}/${avid}" target="_blank">
                                            <span class="tag hobby" style="margin-right: 5px;background-color:#febe00;">JavBus</span>
                                        </a>
                                        <a title="有码 JAV资源站" href="https://${GM_getValue('javlib_url')}/cn/vl_searchbyid.php?keyword=${avid}" target="_blank">
                                            <span class="tag hobby" style="margin-right: 0px;background-color:#f908bb;">JavLib</span>
                                        </a>
                                        <a title="FC2 JAV资源站" href="${Common.getOneJavSearchUrl(avid)}" target="_blank">
                                            <span class="tag hobby" style="margin-right: 3px;background-color:#00d1b2;">OneJav</span>
                                        </a>
                                    `);

                            let scoresText = $(e).find('.score>span').text();
                            let scoreMatches = scoresText.match(/-?(?:\d+(?:\.\d*)?|\.\d+)/g);
                            if (scoreMatches && scoreMatches.length >= 2) {
                                $(e).attr("score", scoreMatches[0]);
                                $(e).attr("usernum", scoreMatches[1]);
                            }
                        }
                    });
                }
            });

            if ((/(JavBus|AVMOO|AVSOX)/g).test(document.title) || $("footer:contains('JavBus')").length) {
                GM_addStyle(`
                    #waterfall_h {height: initial !important;width: initial !important;flex-direction: row;flex-wrap: wrap;margin: 5px 15px !important;}
                    #waterfall_h .item {position: relative !important;top: initial !important;left: initial !important;float: left;}
                    #waterfall_h .movie-box img {position: absolute; top: -200px; bottom: -200px; left: -200px; right: -200px; margin: auto;}
                    #waterfall_h .movie-box .photo-frame {position: relative;} #waterfall_h .avatar-box .photo-info p {margin: 0 0 2px;}
                    #waterfall_h .avatar-box .photo-info {line-height: 15px; padding: 6px;height: 220px;}
                    #waterfall_h .avatar-box .photo-frame {margin: 10px;text-align: center;}
                    #waterfall_h .avatar-box.text-center {height: 195px;}
                `);

                if (location.pathname.includes('/uncensored') || location.hostname.includes('javbus.org') || (/(AVSOX)/g).test(document.title)) {
                    GM_addStyle(`#waterfall_h .movie-box {width: 354px;} #waterfall_h .movie-box .photo-info {height: 105px;}`);
                } else {
                    GM_addStyle(`#waterfall_h .movie-box {width: 167px;} #waterfall_h .movie-box .photo-info {height: 145px;}`);
                }
            }
        },
        waterfall: (() => {
            function waterfall(selectorcfg = {}) {
                class Lock {
                    constructor(d = false) {
                        this.locked = d;
                    }
                    lock() {
                        this.locked = true;
                    }
                    unlock() {
                        this.locked = false;
                    }
                }
                this.page_queue = new Queue(1);
                this.lock = new Lock();
                this.baseURI = this.getBaseURI();
                this.selector = {
                    next: 'a.next',
                    item: '',
                    cont: '#waterfall',
                    pagi: '.pagination',
                };
                Object.assign(this.selector, selectorcfg);
                this.pagegen = this.fetchSync(location.href);
                this.anchor = $(this.selector.pagi)[0];
                this._count = 0;
                this._1func = (cont, elems) => {
                    cont.empty().append(elems);
                };
                this._2func = (cont, elems) => {
                    cont.append(elems);
                };
                this._4func = (elems) => { };
                if ($(this.selector.item).length) {
                    if (waterfallScrollStatus > 0) {
                        document.addEventListener('scroll', this.scroll.bind(this));
                        document.addEventListener('wheel', this.wheel.bind(this));
                    }
                    this.appendElems(this._1func);
                }
            }

            waterfall.prototype.getBaseURI = () => {
                let _ = location;
                return `${_.protocol}//${_.hostname}${(_.port && `:${_.port}`)}`;
            };
            waterfall.prototype.getNextURL = function (href) {
                let a = document.createElement('a');
                a.href = href;
                return `${this.baseURI}${a.pathname}${a.search}`;
            };
            waterfall.prototype.fetchURL = function (url) {
                let status = 404;
                const fetchwithcookie = fetch(url, { credentials: 'same-origin' });
                return fetchwithcookie.then(response => {
                    status = response.status;
                    return response.text();
                }).then(html => new DOMParser().parseFromString(html, 'text/html'))
                    .then(doc => {
                        let $doc = $(doc);
                        let elems = [];
                        let nextURL;
                        if (status < 300) {
                            let href = $doc.find(this.selector.next).attr('href');
                            nextURL = href ? this.getNextURL(href) : undefined;
                            elems = $doc.find(this.selector.item);
                            for (const elem of elems) {
                                const links = elem.getElementsByTagName('a');
                                for (const link of links) {
                                    link.target = "_blank";
                                }
                            }
                            if ($(JAVDB_ITEM_SELECTOR).length && (this._count !== 0) && url === nextURL) {
                                if ($(`#waterfall>div>a[href="${$(elems[0]).find('a.box')[0].attr('href')}"]`).length > 0) {
                                    nextURL = undefined;
                                    elems = [];
                                }
                            }
                        } else {
                            nextURL = undefined;
                        }
                        return {
                            nextURL,
                            elems
                        };
                    });
            };
            waterfall.prototype.fetchSync = function* (urli) {
                let url = urli;
                do {
                    yield new Promise((resolve, reject) => {
                        if (this.lock.locked) {
                            reject();
                        }
                        else {
                            this.lock.lock();
                            resolve();
                        }
                    }).then(() => {
                        return this.fetchURL(url).then(info => {
                            url = info.nextURL;
                            return info.elems;
                        });
                    }).then(elems => {
                        this.lock.unlock();
                        return elems;
                    }).catch((err) => {
                    });
                } while (url);
            };
            waterfall.prototype.appendElems = function () {
                let nextpage = this.pagegen.next();
                if (!nextpage.done) {
                    nextpage.value.then(elems => {
                        const cb = (this._count === 0) ? this._1func : this._2func;
                        cb($(this.selector.cont), elems);
                        this._count += 1;
                        this._4func(elems);
                        globalThis.__JAVBUS_TRACKER_RESCAN__?.();
                    });
                }
                return nextpage.done;
            };
            waterfall.prototype.end = function () {
                document.removeEventListener('scroll', this.scroll.bind(this));
                document.removeEventListener('wheel', this.wheel.bind(this));
                let $end = $(`<h1>The End</h1>`);
                $(this.anchor).replaceWith($end);
            };
            waterfall.prototype.reachBottom = function (elem, limit) {
                if (!elem) return false;
                return (elem.getBoundingClientRect().top - $(window).height()) < limit;
            };
            waterfall.prototype.scroll = function () {
                this.pageQueuePush();
            };
            waterfall.prototype.wheel = function () {
                this.pageQueuePush();
            };
            waterfall.prototype.pageQueuePush = function () {
                this.page_queue.push(() => {
                    let defer = $.Deferred();
                    new Promise(resolve => {
                        if (this.reachBottom(this.anchor, 1200) && this.appendElems(this._2func)) {
                            this.end();
                        }
                        resolve();
                    }).then(() => {
                        setTimeout(() => {
                            defer.resolve();
                        }, 500);
                    });
                    return defer.promise();
                });
            };
            waterfall.prototype.setFirstCallback = function (f) {
                this._1func = f;
            };
            waterfall.prototype.setSecondCallback = function (f) {
                this._2func = f;
            };
            waterfall.prototype.setFourthCallback = function (f) {
                this._4func = f;
            };
            return waterfall;
        })()
    };

    function bootstrapEarlyDetailOptimizations() {
        if (!isJavBusFamilyHost() || typeof document === 'undefined') return null;

        const isLikelyDetailPath = /^\/[A-Za-z0-9]+-[A-Za-z0-9_-]+$/.test(location.pathname || '');
        if (isLikelyDetailPath) {
            ensurePreviewPreconnect('https://awsimgsrc.dmm.co.jp/');
            ensureSamplePreviewStyles();
        }

        let earlyObserver = null;
        let sampleCheckScheduled = false;
        const scheduleSampleEnhance = () => {
            if (sampleCheckScheduled) return;
            sampleCheckScheduled = true;
            Promise.resolve().then(() => {
                sampleCheckScheduled = false;
                if (document.querySelector('#sample-waterfall > a')) {
                    Jav.enhanceSamplePreviewImages();
                }
            });
        };

        const processAddedNode = (node) => {
            if (!node || node.nodeType !== 1) return;
            stripJavBusAdNode(node);
            if (
                node.id === 'sample-waterfall' ||
                (node.matches && node.matches('#sample-waterfall > a, a.sample-box')) ||
                (typeof node.querySelector === 'function' && node.querySelector('#sample-waterfall > a'))
            ) {
                scheduleSampleEnhance();
            }
        };

        if (document.body) {
            stripJavBusAdNode(document.body);
            if (document.querySelector('#sample-waterfall > a')) {
                Jav.enhanceSamplePreviewImages();
            }
        }

        const observeRoot = document.body || document.documentElement;
        if (document.readyState === 'loading' && typeof MutationObserver !== 'undefined' && observeRoot) {
            earlyObserver = new MutationObserver((mutations) => {
                for (const mutation of mutations) {
                    for (const node of mutation.addedNodes) {
                        processAddedNode(node);
                    }
                }
            });
            earlyObserver.observe(observeRoot, { childList: true, subtree: true });
        }

        return () => {
            if (earlyObserver) {
                earlyObserver.disconnect();
                earlyObserver = null;
            }
        };
    }

    let mainRunExecuted = false;
    function mainRun() {
        if (mainRunExecuted) return;
        mainRunExecuted = true;
        if (typeof stopEarlyObserver === 'function') {
            stopEarlyObserver();
        }
        Common.init();

        if ((/(JavBus|AVMOO|AVSOX)/g).test(document.title) || $("footer:contains('JavBus')").length) {
            GM_addStyle(`
                .container {width: 100%;float: left;}
                .col-md-3 {float: left;max-width: 260px;}
                .col-md-9 {width: inherit;}
                .footer {padding: 20px 0;background: #1d1a18;float: left;}
                .header_hobby {font-weight: bold;text-align: right;width: 75px;}
            `);
            Jav.javBusScript();
        }

        Jav.javDBScript();
    }

    const stopEarlyObserver = bootstrapEarlyDetailOptimizations();
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', mainRun, { once: true });
    } else {
        mainRun();
    }
})();
