'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTracker } = require('./load-tracker');

function createStorage(initial = {}) {
    const values = new Map(Object.entries(initial));
    return {
        get: (key, fallback = null) => values.has(key) ? values.get(key) : fallback,
        set: (key, value) => values.set(key, value),
        remove: (key) => values.delete(key),
        list: () => [...values.keys()],
        values
    };
}

function createScheduler() {
    const jobs = [];
    return {
        schedule(fn, delay) {
            const job = { fn, delay, cancelled: false };
            jobs.push(job);
            return job;
        },
        cancel(job) {
            if (job) job.cancelled = true;
        },
        async runLatest() {
            const job = [...jobs].reverse().find((candidate) => !candidate.cancelled);
            assert.ok(job, 'expected a scheduled job');
            job.cancelled = true;
            await job.fn();
        },
        active: () => jobs.filter((job) => !job.cancelled)
    };
}

test('retry delay grows exponentially and is capped at 60 seconds', () => {
    const { retryDelay } = loadTracker();
    assert.deepEqual(
        Array.from([1, 2, 3, 4, 5, 6].map(retryDelay)),
        [5000, 10000, 20000, 40000, 60000, 60000]
    );
});

test('pending key normalizes a code and rejects an invalid code', () => {
    const { pendingTrackKey } = loadTracker();
    assert.equal(pendingTrackKey('abc-123'), 'jt_pending_track_ABC-123');
    assert.equal(pendingTrackKey(''), null);
    assert.equal(pendingTrackKey(null), null);
});

test('strategy logger is enabled by default and can be disabled', () => {
    const calls = [];
    const { createStrategyLogger } = loadTracker();
    createStrategyLogger(true, { log: (...args) => calls.push(args) }).log('message');
    createStrategyLogger(false, { log: (...args) => calls.push(args) }).log('hidden');
    assert.equal(calls.length, 1);
    assert.match(calls[0][0], /\[JavBus Tracker\]/);
});

test('outbox persists before sending and removes only after success', async () => {
    const { createTrackOutbox } = loadTracker();
    const storage = createStorage();
    let existedDuringRequest = false;
    const outbox = createTrackOutbox({
        storage,
        now: () => 1000,
        request: async (code) => {
            existedDuringRequest = storage.values.has('jt_pending_track_ABC-123');
            assert.equal(code, 'ABC-123');
        },
        schedule: () => {},
        cancel: () => {},
        logger: { log() {}, warn() {}, error() {} }
    });

    await outbox.enqueueAndSend('abc-123');
    assert.equal(existedDuringRequest, true);
    assert.equal(storage.values.has('jt_pending_track_ABC-123'), false);
});

test('outbox retains failures with retry metadata and deduplicates by code', async () => {
    const { createTrackOutbox } = loadTracker();
    const storage = createStorage();
    const outbox = createTrackOutbox({
        storage,
        now: () => 2000,
        request: async () => { throw new Error('offline'); },
        schedule: () => {},
        cancel: () => {},
        logger: { log() {}, warn() {}, error() {} }
    });

    await outbox.enqueueAndSend('abc-123');
    await outbox.enqueueAndSend('ABC-123');
    const saved = storage.values.get('jt_pending_track_ABC-123');
    assert.equal(storage.list().length, 1);
    assert.equal(saved.code, 'ABC-123');
    assert.equal(saved.attempts, 2);
    assert.equal(saved.nextRetryAt, 12000);
    assert.match(saved.lastError, /offline/);
});

test('startup retries valid due records, removes corrupt records, and logs historical success', async () => {
    const { createTrackOutbox } = loadTracker();
    const storage = createStorage({
        'jt_pending_track_ABC-123': {
            code: 'ABC-123',
            createdAt: 1,
            updatedAt: 1,
            attempts: 1,
            nextRetryAt: 0,
            lastError: 'offline'
        },
        'jt_pending_track_broken': { nope: true }
    });
    const logs = [];
    const warnings = [];
    const outbox = createTrackOutbox({
        storage,
        now: () => 3000,
        request: async () => {},
        schedule: () => {},
        cancel: () => {},
        logger: {
            log: (message) => logs.push(message),
            warn: (message) => warnings.push(message),
            error() {}
        }
    });

    await outbox.retryDue();
    assert.equal(storage.list().length, 0);
    assert.ok(logs.some((line) => line.includes('检测到上一次有上传失败数据，已成功重试: ABC-123')));
    assert.equal(warnings.length, 1);
});

test('list refresh waits five seconds after the latest click and batches unique codes', async () => {
    const { createReadRefreshCoordinator } = loadTracker();
    const scheduler = createScheduler();
    const batches = [];
    const coordinator = createReadRefreshCoordinator({
        query: async (codes) => {
            batches.push(Array.from(codes));
            return codes.map((code) => ({ code, viewed: true }));
        },
        apply: () => {},
        schedule: scheduler.schedule,
        cancel: scheduler.cancel,
        logger: { log() {}, warn() {} }
    });

    coordinator.collect('abc-123');
    coordinator.collect('def-456');
    coordinator.collect('ABC-123');
    assert.equal(scheduler.active().length, 1);
    assert.equal(scheduler.active()[0].delay, 5000);
    await scheduler.runLatest();
    assert.deepEqual(batches, [['ABC-123', 'DEF-456']]);
});

test('partial responses remain queued while successful items are applied', async () => {
    const { createReadRefreshCoordinator } = loadTracker();
    const scheduler = createScheduler();
    const applied = [];
    let calls = 0;
    const coordinator = createReadRefreshCoordinator({
        query: async () => ++calls === 1
            ? [{ code: 'ABC-123', viewed: true }]
            : [{ code: 'DEF-456', viewed: true }],
        apply: (item) => applied.push(item.code),
        schedule: scheduler.schedule,
        cancel: scheduler.cancel,
        logger: { log() {}, warn() {} }
    });

    coordinator.collect('ABC-123');
    coordinator.collect('DEF-456');
    await scheduler.runLatest();
    assert.deepEqual(applied, ['ABC-123']);
    assert.deepEqual(Array.from(coordinator.pending()), ['DEF-456']);
    assert.equal(scheduler.active().at(-1).delay, 5000);
});

test('clicks collected during an in-flight refresh are kept for the next batch', async () => {
    const { createReadRefreshCoordinator } = loadTracker();
    const scheduler = createScheduler();
    let resolveQuery;
    const coordinator = createReadRefreshCoordinator({
        query: () => new Promise((resolve) => { resolveQuery = resolve; }),
        apply: () => {},
        schedule: scheduler.schedule,
        cancel: scheduler.cancel,
        logger: { log() {}, warn() {} }
    });

    coordinator.collect('ABC-123');
    const running = scheduler.runLatest();
    coordinator.collect('DEF-456');
    resolveQuery([{ code: 'ABC-123', viewed: true }]);
    await running;
    assert.deepEqual(Array.from(coordinator.pending()), ['DEF-456']);
});

test('error text is bounded and non-error values are supported', () => {
    const { errorMessage } = loadTracker();
    assert.equal(errorMessage('offline'), 'offline');
    assert.equal(errorMessage(new Error('x'.repeat(300))).length, 200);
});

test('batch status treats a malformed payload as an empty result', () => {
    const { batchItems } = loadTracker();
    assert.deepEqual(Array.from(batchItems(null)), []);
    assert.deepEqual(Array.from(batchItems({})), []);
    assert.deepEqual(Array.from(batchItems({ items: 'bad' })), []);
    assert.deepEqual(
        Array.from(batchItems({ items: [{ code: 'ABC-123' }] }), (item) => ({ ...item })),
        [{ code: 'ABC-123' }]
    );
});

function createMovieElement(name, { badge = false, children = [] } = {}) {
    return {
        name,
        badge,
        children,
        contains(element) {
            return this.children.includes(element);
        },
        querySelector(selector) {
            return selector === '.jt-badge-container' && this.badge ? {} : null;
        }
    };
}

test('duplicate codes keep every distinct card but ignore overlapping selectors', () => {
    const { addMovieItem, forEachMovieItem } = loadTracker();
    const firstPhoto = createMovieElement('first photo');
    const firstCard = createMovieElement('first card', { children: [firstPhoto] });
    const secondCard = createMovieElement('second card');
    const movieItems = new Map();

    addMovieItem(movieItems, 'tldc-056', firstCard);
    addMovieItem(movieItems, 'TLDC-056', secondCard);
    addMovieItem(movieItems, 'TLDC-056', firstPhoto);
    addMovieItem(movieItems, 'TLDC-056', firstCard);

    const rendered = [];
    assert.equal(forEachMovieItem(movieItems, 'TLDC-056', (element) => rendered.push(element.name)), true);
    assert.deepEqual(rendered, ['first card', 'second card']);
});

test('dynamic pagination requeues a processed code when a new duplicate card appears', () => {
    const {
        addMovieItem,
        collectPendingMovieCodes,
        forEachMovieItem,
        mutationsContainMovieItems
    } = loadTracker();
    const firstCard = createMovieElement('initial card', { badge: true });
    const movieItems = new Map();
    const processed = new Set(['TLDC-056']);
    const pending = [];

    addMovieItem(movieItems, 'TLDC-056', firstCard);
    collectPendingMovieCodes(movieItems, processed, pending);
    assert.deepEqual(pending, []);

    const appendedCard = createMovieElement('dynamically appended card');
    addMovieItem(movieItems, 'TLDC-056', appendedCard);
    assert.equal(mutationsContainMovieItems([{
        addedNodes: [{
            nodeType: 1,
            matches: () => true,
            querySelector: () => null
        }]
    }]), true);

    collectPendingMovieCodes(movieItems, processed, pending);
    assert.deepEqual(pending, ['TLDC-056']);
    assert.equal(processed.has('TLDC-056'), false);

    const rerendered = [];
    forEachMovieItem(movieItems, 'TLDC-056', (element) => {
        element.badge = true;
        rerendered.push(element.name);
    });
    assert.deepEqual(rerendered, ['initial card', 'dynamically appended card']);
});

test('preview image URLs are upgraded from DMM thumbnails to large images', () => {
    const { getLargePreviewImageUrl, resolveLargePreviewImageUrl } = loadTracker();

    assert.equal(
        getLargePreviewImageUrl('https://pics.dmm.co.jp/digital/video/ssis00123/ssis00123-1.jpg'),
        'https://pics.dmm.co.jp/digital/video/ssis00123/ssis00123jp-1.jpg'
    );
    assert.equal(
        getLargePreviewImageUrl('https://pics.dmm.co.jp/digital/video/ssis00123/ssis00123-1.jpg?foo=1'),
        'https://pics.dmm.co.jp/digital/video/ssis00123/ssis00123jp-1.jpg?foo=1'
    );
    assert.equal(
        getLargePreviewImageUrl('https://pics.dmm.co.jp/digital/video/ssis00123/ssis00123jp-1.jpg'),
        'https://pics.dmm.co.jp/digital/video/ssis00123/ssis00123jp-1.jpg'
    );
    assert.equal(
        getLargePreviewImageUrl('https://pics.dmm.co.jp/digital/video/ssis00123/ps.jpg'),
        'https://pics.dmm.co.jp/digital/video/ssis00123/pl.jpg'
    );
    assert.equal(
        getLargePreviewImageUrl('https://example.com/page.html'),
        'https://example.com/page.html'
    );
    assert.equal(
        resolveLargePreviewImageUrl(
            'https://www.javbus.com/pics/sample/83ie_1.jpg',
            'https://pics.dmm.co.jp/digital/video/ssis00001/ssis00001jp-1.jpg'
        ),
        'https://pics.dmm.co.jp/digital/video/ssis00001/ssis00001jp-1.jpg'
    );
    assert.equal(
        resolveLargePreviewImageUrl(
            'https://www.javbus.com/pics/sample/cd8j_1.jpg',
            'https://image.mgstage.com/images/jackson/390jac/235/cap_e_0_390jac-235.jpg'
        ),
        'https://image.mgstage.com/images/jackson/390jac/235/cap_e_0_390jac-235.jpg'
    );
    assert.equal(
        resolveLargePreviewImageUrl(
            'https://www.javbus.com/pics/sample/unknown_1.jpg',
            'https://cdn.example.test/gallery/vendor-235.webp?token=abc'
        ),
        'https://cdn.example.test/gallery/vendor-235.webp?token=abc'
    );
    assert.equal(
        resolveLargePreviewImageUrl(
            'https://www.javbus.com/pics/sample/unknown_2.jpg',
            'https://cdn.example.test/gallery/vendor-235.avif'
        ),
        'https://cdn.example.test/gallery/vendor-235.avif'
    );
});

test('REBD-1067 previews fill each row with readable 16:9 images', () => {
    const { planPreviewRows } = loadTracker();
    const rows = planPreviewRows(Array.from({ length: 20 }, () => ({ width: 800, height: 450 })), 1140);

    assert.equal(rows.length, 10);
    for (const row of rows) {
        assert.equal(row.widths.length, 2);
        assert.deepEqual(Array.from(row.widths), [566, 566]);
    }
});

test('five small originals enlarge proportionally to fill a row', () => {
    const { planPreviewRows } = loadTracker();
    const sizes = [120, 150, 180, 120, 150].map((width) => ({ width, height: 90 }));
    const rows = planPreviewRows(sizes, 1140);

    assert.equal(rows.length, 1);
    assert.equal(rows[0].widths.length, 5);
    assert.ok(rows[0].scale > 1);
    assert.equal(rows[0].widths.reduce((sum, width) => sum + width, 0) + 32, 1140);
    for (let i = 0; i < sizes.length; i++) {
        assert.ok(Math.abs(rows[0].widths[i] / sizes[i].width - rows[0].scale) < 0.01);
    }
});

test('preview rows preserve different original sizes without making images tiny', () => {
    const { planPreviewRows } = loadTracker();
    const sizes = [
        { width: 800, height: 450 },
        { width: 120, height: 90 },
        { width: 120, height: 90 },
        { width: 120, height: 90 },
        { width: 120, height: 90 }
    ];
    const rows = planPreviewRows(sizes, 1140);

    assert.equal(rows.reduce((count, row) => count + row.widths.length, 0), sizes.length);
    for (const row of rows) {
        assert.ok(row.widths.length <= 5);
        assert.ok(row.widths.every((width) => width > 0));
        assert.equal(row.widths.reduce((sum, width) => sum + width, 0) + 8 * (row.widths.length - 1), 1140);
        assert.ok(row.widths.every((width) => width >= 220));
    }
    assert.equal(planPreviewRows(sizes.slice(0, 2), 370).length, 2);
});

test('sample preview loading attributes prioritize leading row eagerly', () => {
    const { getSamplePreviewLoadingAttributes } = loadTracker();

    assert.deepEqual({ ...getSamplePreviewLoadingAttributes(0, 5) }, {
        loading: 'eager',
        decoding: 'async',
        fetchPriority: 'high'
    });
    assert.deepEqual({ ...getSamplePreviewLoadingAttributes(4, 5) }, {
        loading: 'eager',
        decoding: 'async',
        fetchPriority: 'high'
    });
    assert.deepEqual({ ...getSamplePreviewLoadingAttributes(5, 5) }, {
        loading: 'eager',
        decoding: 'async',
        fetchPriority: 'low'
    });
});

test('extractPreviewOrigin parses valid origins and rejects non-http URLs', () => {
    const { extractPreviewOrigin } = loadTracker();

    assert.equal(
        extractPreviewOrigin('https://awsimgsrc.dmm.co.jp/pics_dig/digital/video/idpc00019/idpc00019jp-1.jpg'),
        'https://awsimgsrc.dmm.co.jp'
    );
    assert.equal(
        extractPreviewOrigin('/pics/sample/cpai_1.jpg', 'https://www.javbus.com/IDPC-019'),
        'https://www.javbus.com'
    );
    assert.equal(extractPreviewOrigin('javascript:void(0)'), '');
    assert.equal(extractPreviewOrigin(''), '');
});

test('isJavBusAdImageUrl identifies banner ads without matching movie media', () => {
    const { isJavBusAdImageUrl } = loadTracker();

    assert.equal(isJavBusAdImageUrl('/forum/data/attachment/forum/ads/od_20261125_1.jpg'), true);
    assert.equal(isJavBusAdImageUrl('https://www.javbus.com/ads/lb_728x90_1.gif'), true);
    assert.equal(isJavBusAdImageUrl('/pics/sample/cpai_1.jpg'), false);
    assert.equal(isJavBusAdImageUrl('/pics/cover/cpai_b.jpg'), false);
    assert.equal(isJavBusAdImageUrl('https://awsimgsrc.dmm.co.jp/pics_dig/digital/video/idpc00019/idpc00019jp-1.jpg'), false);
});

test('preview load queue bounds concurrency, deduplicates keys, and advances as images settle', () => {
    const { createPreviewLoadQueue } = loadTracker();
    const queue = createPreviewLoadQueue(2);
    const started = [];
    const finishers = [];

    const makeTask = (id) => (done) => {
        started.push(id);
        finishers.push(done);
    };

    assert.equal(queue.enqueue('img-1', makeTask(1)), true);
    assert.equal(queue.enqueue('img-1', makeTask(99)), false);
    assert.equal(queue.enqueue('img-2', makeTask(2)), true);
    assert.equal(queue.enqueue('img-3', makeTask(3)), true);
    assert.equal(queue.enqueue('img-4', () => { throw new Error('boom'); }), true);
    assert.equal(queue.enqueue('img-5', makeTask(5)), true);

    assert.deepEqual(started, [1, 2]);
    assert.deepEqual({ ...queue.stats() }, { active: 2, pending: 3, tracked: 5 });

    finishers[0]();
    assert.deepEqual(started, [1, 2, 3]);

    finishers[1]();
    // img-4 throws synchronously and must release its slot immediately so img-5 starts.
    assert.deepEqual(started, [1, 2, 3, 5]);

    finishers[2]();
    finishers[3]();
    assert.deepEqual({ ...queue.stats() }, { active: 0, pending: 0, tracked: 5 });
});

test('outbox invokes onSuccess for both initial track and historical retry', async () => {
    const { createTrackOutbox } = loadTracker();
    const storage = createStorage({
        'jt_pending_track_OLD-001': {
            code: 'OLD-001',
            createdAt: 1,
            updatedAt: 1,
            attempts: 1,
            nextRetryAt: 0,
            lastError: 'offline'
        }
    });
    const succeeded = [];
    const outbox = createTrackOutbox({
        storage,
        now: () => 5000,
        request: async () => {},
        onSuccess: (code, meta) => succeeded.push({ code, historical: meta.historical }),
        schedule: () => {},
        cancel: () => {},
        logger: { log() {}, warn() {}, error() {} }
    });

    await outbox.retryDue();
    await outbox.enqueueAndSend('new-002');
    assert.deepEqual(succeeded, [
        { code: 'OLD-001', historical: true },
        { code: 'NEW-002', historical: false }
    ]);
});

test('viewed sync channel broadcasts cross-tab updates and ignores own echo', () => {
    const { createViewedSyncChannel } = loadTracker();
    const storage = createStorage();
    const listeners = new Map();
    const addValueChangeListener = (key, cb) => {
        if (!listeners.has(key)) listeners.set(key, []);
        listeners.get(key).push(cb);
    };
    const emitStorage = (key, value, remote = true) => {
        const prev = storage.get(key, null);
        storage.set(key, value);
        for (const cb of listeners.get(key) || []) {
            cb(key, prev, value, remote);
        }
    };
    const notifyingStorage = {
        ...storage,
        set: (key, value) => emitStorage(key, value, false)
    };

    const tabA = createViewedSyncChannel({
        storage: notifyingStorage,
        addValueChangeListener,
        now: () => 1700000000000
    });
    const tabB = createViewedSyncChannel({
        storage: notifyingStorage,
        addValueChangeListener,
        now: () => 1700000000000
    });

    const receivedA = [];
    const receivedB = [];
    tabA.subscribe((event) => receivedA.push(event.code));
    tabB.subscribe((event) => receivedB.push({ code: event.code, view_time: event.view_time }));

    tabA.publish('abc-123');
    assert.deepEqual(receivedA, []);
    assert.deepEqual(receivedB, [{ code: 'ABC-123', view_time: 1700000000 }]);
});

test('throttle preserves trailing invocation for DOM mutations within cooldown', () => {
    const { throttle } = loadTracker();
    const scheduler = createScheduler();
    const calls = [];
    const throttled = throttle((label) => calls.push(label), 1000, scheduler.schedule);

    throttled('first');
    throttled('dropped-middle');
    throttled('latest-trailing');
    assert.deepEqual(calls, ['first']);
    assert.equal(scheduler.active().length, 1);

    scheduler.active()[0].fn();
    assert.deepEqual(calls, ['first', 'latest-trailing']);
});

test('read refresh keeps unconfirmed viewed:false items for retry, supports markConfirmed and maxWait', async () => {
    const { createReadRefreshCoordinator } = loadTracker();
    const scheduler = createScheduler();
    let currentTime = 0;
    const applied = [];
    let attempt = 0;
    const coordinator = createReadRefreshCoordinator({
        query: async (codes) => {
            attempt += 1;
            return codes.map((code) => ({
                code,
                viewed: attempt >= 2
            }));
        },
        apply: (item) => applied.push(item.code),
        now: () => currentTime,
        schedule: scheduler.schedule,
        cancel: scheduler.cancel,
        maxWait: 12000,
        maxUnconfirmedRetries: 3,
        logger: { log() {}, warn() {} }
    });

    coordinator.collect('ABC-123');
    assert.equal(scheduler.active()[0].delay, 5000);

    // Continuous clicks hit maxWait cap instead of postponing forever
    currentTime = 4000;
    coordinator.collect('DEF-456');
    assert.equal(scheduler.active()[0].delay, 5000);
    currentTime = 10000;
    coordinator.collect('GHI-789');
    assert.equal(scheduler.active()[0].delay, 2000);

    // First flush returns viewed:false -> must not apply or drop codes
    await scheduler.runLatest();
    assert.deepEqual(applied, []);
    assert.deepEqual(Array.from(coordinator.pending()), ['ABC-123', 'DEF-456', 'GHI-789']);
    assert.equal(scheduler.active().length, 1);

    // Cross-tab sync confirms ABC-123 before retry
    coordinator.markConfirmed('abc-123');
    assert.deepEqual(Array.from(coordinator.pending()), ['DEF-456', 'GHI-789']);

    // Second flush confirms remaining codes
    await scheduler.runLatest();
    assert.deepEqual(applied, ['DEF-456', 'GHI-789']);
    assert.deepEqual(Array.from(coordinator.pending()), []);
});

test('read refresh re-checks unconfirmed items when page becomes visible again', async () => {
    const { createReadRefreshCoordinator } = loadTracker();
    const scheduler = createScheduler();
    let calls = 0;
    const applied = [];
    const coordinator = createReadRefreshCoordinator({
        query: async (codes) => {
            calls += 1;
            return codes.map((code) => ({ code, viewed: calls >= 2 }));
        },
        apply: (item) => applied.push(item.code),
        schedule: scheduler.schedule,
        cancel: scheduler.cancel,
        maxUnconfirmedRetries: 0,
        logger: { log() {}, warn() {} }
    });

    coordinator.collect('ABC-123');
    await scheduler.runLatest();
    assert.deepEqual(applied, []);
    assert.deepEqual(Array.from(coordinator.pending()), []);
    assert.deepEqual(Array.from(coordinator.unconfirmed()), ['ABC-123']);

    await coordinator.refreshOnVisible();
    assert.deepEqual(applied, ['ABC-123']);
    assert.deepEqual(Array.from(coordinator.unconfirmed()), []);
});

test('list status processor re-fetches live DOM after await, protects local viewed, and skips re-scanning rendered empty cards', async () => {
    const { createListStatusProcessor, addMovieItem } = loadTracker();
    const scheduler = createScheduler();
    const cache = new Map();
    const renderedEvents = [];
    const localViewed = new Map();

    const makeCard = (name, connected = true) => ({
        name,
        isConnected: connected,
        dataset: {},
        querySelector: () => null
    });

    let currentCard = makeCard('old-card-before-waterfall', true);
    let resolveQuery;
    const processor = createListStatusProcessor({
        getMovieItems: () => {
            const map = new Map();
            addMovieItem(map, 'ABC-123', currentCard);
            return map;
        },
        getCache: (code) => cache.get(code) || null,
        setCache: (code, data) => cache.set(code, data),
        query: () => new Promise((resolve) => { resolveQuery = resolve; }),
        render: (element, status) => {
            element.dataset.jtRendered = '1';
            renderedEvents.push({ name: element.name, viewed: Boolean(status.viewed), exists: Boolean(status.exists) });
        },
        getLocalViewedTime: (code) => localViewed.get(code),
        schedule: scheduler.schedule,
        cancel: scheduler.cancel,
        logger: { log() {}, warn() {} }
    });

    processor.scan();
    const running = scheduler.runLatest();

    // Simulate waterfall replacing the DOM while batch-status is in-flight,
    // AND a cross-tab viewed event arriving before stale response returns.
    currentCard.isConnected = false;
    currentCard = makeCard('new-card-after-waterfall', true);
    localViewed.set('ABC-123', 1700000123);

    resolveQuery([{ code: 'ABC-123', viewed: false, exists: true }]);
    await running;

    assert.deepEqual(renderedEvents, [
        { name: 'new-card-after-waterfall', viewed: true, exists: true }
    ]);
    assert.equal(cache.get('ABC-123').viewed, true);
    assert.equal(cache.get('ABC-123').exists, true);

    // Re-scanning rendered cards (even without .jt-badge-container) must not re-queue them
    processor.scan();
    assert.deepEqual(Array.from(processor.pendingCodes), []);
});

test('list status processor retries failed batch queries with backoff', async () => {
    const { createListStatusProcessor, addMovieItem } = loadTracker();
    const scheduler = createScheduler();
    const cache = new Map();
    const rendered = [];
    let attempts = 0;

    const card = { name: 'card-1', isConnected: true, dataset: {}, querySelector: () => null };
    const processor = createListStatusProcessor({
        getMovieItems: () => {
            const map = new Map();
            addMovieItem(map, 'XYZ-999', card);
            return map;
        },
        getCache: (code) => cache.get(code) || null,
        setCache: (code, data) => cache.set(code, data),
        query: async () => {
            attempts += 1;
            if (attempts === 1) throw new Error('Request timeout');
            return [{ code: 'XYZ-999', viewed: true }];
        },
        render: (element, status) => {
            element.dataset.jtRendered = '1';
            rendered.push({ name: element.name, viewed: status.viewed });
        },
        schedule: scheduler.schedule,
        cancel: scheduler.cancel,
        logger: { log() {}, warn() {} }
    });

    processor.scan();
    await scheduler.runLatest();
    assert.equal(attempts, 1);
    assert.deepEqual(rendered, []);
    assert.equal(scheduler.active().length, 1);
    assert.equal(scheduler.active()[0].delay, 5000);

    await scheduler.runLatest();
    assert.equal(attempts, 2);
    assert.deepEqual(rendered, [{ name: 'card-1', viewed: true }]);
});
