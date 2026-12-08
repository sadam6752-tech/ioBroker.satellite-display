'use strict';

// The screen commands of the shared catalog (screen.getScreens, screen.show, screen.hide, screen.ask), with a fake
// adapter and fake displays: what they answer, what goes to the displays, and that every path answers.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
    ScreenCommands,
    SCREEN_COMMANDS,
    SCREEN_COMMAND_LIST,
    specOf,
    pictureOf,
    pickScreens,
    presetOf,
} = require('../../lib/screens');
const { TabletLink, parseOverlayEvent, FEATURE_ACTIONS } = require('../../lib/tablet');

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

/** A display link as SatelliteLink and TabletLink look to the screen commands */
class FakeLink extends EventEmitter {
    /**
     * @param {object} opts - Options
     * @param {boolean} [opts.ready] - Connected
     * @param {string[]} [opts.actions] - The actions it has
     * @param {(name: string, data: any, link: FakeLink) => void} [opts.onCall] - What the display does
     */
    constructor({ ready = true, actions = [], onCall } = {}) {
        super();
        this.ready = ready;
        this.actions = actions;
        /** @type {{name: string, data: any}[]} */
        this.calls = [];
        this.onCall = onCall;
    }

    /** @param {string} name - Action */
    has(name) {
        return this.actions.includes(name);
    }

    /**
     * @param {string} name - Action
     * @param {any} data - Data
     */
    call(name, data) {
        this.calls.push({ name, data });
        this.onCall?.(name, data, this);
        return this.ready;
    }
}

/**
 * A fake adapter with timers that run at once on demand.
 *
 * @param {object} [opts] - Options
 * @param {any[]} [opts.displays] - Displays
 * @param {Record<string, FakeLink>} [opts.links] - Links by display id
 * @param {Map<string, {id: string, name: string}>} [opts.rooms] - Rooms by display id
 * @param {any} [opts.history] - Answer of host.history
 * @param {any[]} [opts.cameraTiles] - Camera tiles
 * @param {Record<string, any>} [opts.files] - Files by meta/path
 * @returns {any} The host, with screens: the ScreenCommands
 */
function setup(opts = {}) {
    const timers = new Map();
    let next = 1;
    const served = [];
    const host = {
        displays: () => opts.displays ?? [],
        linkOf: id => opts.links?.[id],
        roomsOf: async () => opts.rooms ?? new Map(),
        cameraTiles: () => opts.cameraTiles ?? [],
        askAdapter: async () => ({ error: 'none' }),
        instancesWith: async () => [],
        commandOf: async () => null,
        readFile: async (meta, file) => {
            const found = opts.files?.[`${meta}/${file}`];
            if (!found) {
                throw new Error('Not exists');
            }
            return found;
        },
        history: async () => (opts.history === undefined ? null : opts.history),
        servePicture: async (ref, displayId, req, res) => {
            served.push({ ref, displayId });
            res.writeHead(200, {});
            res.end('picture');
        },
        timers: {
            setTimeout: (fn, ms) => {
                const id = next++;
                timers.set(id, { fn, ms });
                return id;
            },
            clearTimeout: id => timers.delete(id),
        },
        log: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
        now: () => NOW,
    };
    const screens = new ScreenCommands(/** @type {any} */ (host));
    return {
        host,
        screens,
        served,
        timers,
        /** @param {number} ms - Runs the timers of this length */
        fire: ms => {
            for (const [id, t] of [...timers]) {
                if (t.ms === ms) {
                    timers.delete(id);
                    t.fn();
                }
            }
        },
    };
}

/**
 * A tablet link that shows (or fails) what it gets, as the web app does.
 *
 * @param {(id: string) => void} reply - Called with the overlay id after overlay_show
 * @returns {FakeLink} The link
 */
const tablet = reply =>
    new FakeLink({
        actions: ['overlay_show', 'overlay_hide'],
        onCall: (name, data) => {
            if (name === 'overlay_show') {
                setImmediate(() => reply(data.id));
            }
        },
    });

/** A response that remembers what was written */
function response() {
    return {
        status: 0,
        headers: {},
        body: undefined,
        headersSent: false,
        writeHead(status, headers) {
            this.status = status;
            this.headers = headers;
            this.headersSent = true;
        },
        end(body) {
            this.body = body;
        },
    };
}

describe('screen commands of the shared catalog', () => {
    it('mark each command with its standard', () => {
        assert.deepEqual(SCREEN_COMMANDS, ['screen.getScreens', 'screen.show', 'screen.hide', 'screen.ask']);
        for (const c of SCREEN_COMMAND_LIST) {
            assert.equal(c.standard, c.command);
        }
        assert.equal(SCREEN_COMMAND_LIST.find(c => c.command === 'screen.show')?.write, true);
        assert.equal(SCREEN_COMMAND_LIST.find(c => c.command === 'screen.getScreens')?.write, false);
    });

    describe('specOf', () => {
        it('needs a kind it knows, and says which ones it has', () => {
            assert.equal(specOf({}, NOW).error?.reason, 'BAD_REQUEST');
            assert.equal(specOf({ kind: 'qr', text: 'x' }, NOW).error?.reason, 'NOT_SUPPORTED');
            assert.equal(specOf({ kind: 'url', url: 'http://x' }, NOW).error?.reason, 'NOT_SUPPORTED');
            assert.equal(specOf({ kind: 'nonsense' }, NOW).error?.reason, 'NOT_SUPPORTED');
        });

        it('checks text, severity and seconds', () => {
            assert.equal(specOf({ kind: 'text' }, NOW).error?.reason, 'BAD_REQUEST');
            assert.equal(specOf({ kind: 'text', text: 'x', severity: 'loud' }, NOW).error?.reason, 'BAD_REQUEST');
            assert.equal(specOf({ kind: 'text', text: 'x', seconds: -1 }, NOW).error?.reason, 'BAD_REQUEST');
            const { spec } = specOf({ kind: 'text', text: 'Post ist da', title: 'Briefkasten' }, NOW);
            assert.equal(spec?.seconds, 30);
            assert.equal(spec?.severity, 'info');
            assert.equal(specOf({ kind: 'text', text: 'x', seconds: 0 }, NOW).spec?.seconds, 0);
        });

        it('builds the period of a chart from hours, a preset or start and end', () => {
            assert.equal(specOf({ kind: 'chart' }, NOW).error?.reason, 'BAD_REQUEST');
            const hours = specOf({ kind: 'chart', ids: ['a.0.x'], hours: 6 }, NOW).spec;
            assert.equal(hours?.end, NOW);
            assert.equal(hours?.start, NOW - 6 * 3600_000);
            const day = specOf({ kind: 'chart', ids: 'a.0.x', preset: 'day' }, NOW).spec;
            assert.equal(day?.start, NOW - 24 * 3600_000);
            assert.deepEqual(presetOf('yesterday', NOW) && presetOf('yesterday', NOW).end > 0, true);
            assert.equal(specOf({ kind: 'chart', ids: ['a'], preset: 'decade' }, NOW).error?.reason, 'BAD_REQUEST');
            const iso = specOf(
                { kind: 'chart', ids: ['a'], start: '2026-12-08T10:00:00Z', end: '2026-12-08T11:00:00Z' },
                NOW,
            ).spec;
            assert.equal(iso?.end - iso?.start, 3600_000);
            assert.equal(
                specOf({ kind: 'chart', ids: ['a'], start: NOW, end: NOW - 1 }, NOW).error?.reason,
                'BAD_REQUEST',
            );
        });

        it('needs a camera by name or an address', () => {
            assert.equal(specOf({ kind: 'camera' }, NOW).error?.reason, 'BAD_REQUEST');
            assert.equal(specOf({ kind: 'camera', url: 'ftp://x' }, NOW).error?.reason, 'BAD_REQUEST');
            assert.equal(specOf({ kind: 'camera', camera: 'Haustür' }, NOW).spec?.camera, 'Haustür');
        });

        it('takes 1 to 4 answers for a question, timeoutSec for its time', () => {
            assert.equal(specOf({ kind: 'ask', text: 'Tür öffnen?', answers: [] }, NOW).error?.reason, 'BAD_REQUEST');
            const { spec } = specOf({ kind: 'ask', text: 'Tür öffnen?', answers: ['Ja', 'Nein'], timeoutSec: 20 }, NOW);
            assert.deepEqual(spec?.answers, ['Ja', 'Nein']);
            assert.equal(spec?.seconds, 20);
        });
    });

    describe('pictureOf', () => {
        const b64 = PNG.toString('base64');
        it('reads a data URL, base64 with its type and {data, contentType}', () => {
            for (const image of [
                `data:image/png;base64,${b64}`,
                { data: b64, contentType: 'image/png' },
                { data: `data:image/png;base64,${b64}` },
            ]) {
                const { picture } = pictureOf(image, undefined);
                assert.ok(picture && 'data' in picture, JSON.stringify(image));
                assert.deepEqual(picture.data, PNG);
                assert.equal(picture.contentType, 'image/png');
            }
            const { picture } = pictureOf(b64, 'image/png');
            assert.ok(picture && 'data' in picture);
        });

        it('reads iobfile:// as adapter and path, an http(s) address as it is', () => {
            assert.deepEqual(pictureOf('iobfile://vis.0/main/door.png', undefined).picture, {
                file: { meta: 'vis.0', path: 'main/door.png' },
            });
            assert.equal(pictureOf('iobfile://vis.0/../x.png', undefined).error?.reason, 'BAD_REQUEST');
            assert.deepEqual(pictureOf('https://cam.local/snap.jpg', undefined).picture, {
                url: 'https://cam.local/snap.jpg',
            });
        });

        it('refuses what is no picture', () => {
            assert.equal(pictureOf('', undefined).error?.reason, 'BAD_REQUEST');
            assert.equal(pictureOf(b64, undefined).error?.reason, 'BAD_REQUEST');
            assert.equal(pictureOf('data:text/plain;base64,aGFsbG8=', undefined).error?.reason, 'BAD_REQUEST');
        });
    });

    describe('pickScreens', () => {
        const all = [
            { id: 'flur', name: 'Flur', room: 'Flur', roomId: 'enum.rooms.hall' },
            { id: 'kueche', name: 'Küche', room: 'Küche', roomId: 'enum.rooms.kitchen' },
            { id: 'kueche2', name: 'Küche Tür', room: 'Küche', roomId: 'enum.rooms.kitchen' },
        ];
        it('finds one by name or id, an exact name before a part of one', () => {
            assert.deepEqual(
                pickScreens(/** @type {any} */ (all), { screen: 'küche' }).screens?.map(s => s.id),
                ['kueche'],
            );
            assert.deepEqual(
                pickScreens(/** @type {any} */ (all), { screen: 'flur' }).screens?.map(s => s.id),
                ['flur'],
            );
        });

        it('answers NOT_FOUND with candidates and AMBIGUOUS', () => {
            const none = pickScreens(/** @type {any} */ (all), { screen: 'Bad' }).error;
            assert.equal(none?.reason, 'NOT_FOUND');
            assert.deepEqual(none?.candidates, ['Flur', 'Küche', 'Küche Tür']);
            assert.equal(pickScreens(/** @type {any} */ (all), { screen: 'ü' }).error?.reason, 'AMBIGUOUS');
        });

        it('takes the screens of a room', () => {
            assert.deepEqual(
                pickScreens(/** @type {any} */ (all), { room: 'kitchen' }).screens?.map(s => s.id),
                ['kueche', 'kueche2'],
            );
            assert.equal(pickScreens(/** @type {any} */ (all), { room: 'Bad' }).error?.reason, 'NOT_FOUND');
        });
    });

    describe('ScreenCommands', () => {
        const displays = [
            { id: 'flur', name: 'Flur', kind: 'tablet' },
            { id: 'gast', name: 'Gast', kind: 'satellite' },
        ];

        it('lists the screens with what they can show (screen.getScreens)', async () => {
            const { screens } = setup({
                displays,
                links: { flur: tablet(() => {}), gast: new FakeLink() },
                rooms: new Map([['flur', { id: 'enum.rooms.hall', name: 'Flur' }]]),
            });
            const answer = await screens.run('screen.getScreens', {});
            assert.equal(answer.error, undefined);
            assert.deepEqual(answer.screens, [
                {
                    id: 'flur',
                    name: 'Flur',
                    room: 'Flur',
                    type: 'tablet',
                    connected: true,
                    kinds: ['image', 'camera', 'chart', 'text'],
                    ask: true,
                },
                { id: 'gast', name: 'Gast', type: 'satellite', connected: true, kinds: [], ask: false },
            ]);
        });

        it('lists text for a satellite whose firmware has overlay_text', async () => {
            const { screens } = setup({
                displays,
                links: { flur: tablet(() => {}), gast: new FakeLink({ actions: ['overlay_text', 'overlay_ask'] }) },
            });
            const answer = await screens.run('screen.getScreens', {});
            const gast = /** @type {any[]} */ (answer.screens).find(s => s.id === 'gast');
            assert.deepEqual(gast.kinds, ['text']);
            assert.equal(gast.ask, true);
        });

        it('shows a text on the only able screen and answers once it is shown', async () => {
            /** @type {any} */
            let ctx;
            const link = tablet(id => ctx.screens.onEvent('flur', { id, event: 'shown' }));
            ctx = setup({ displays, links: { flur: link, gast: new FakeLink() } });
            const answer = await ctx.screens.run('screen.show', { kind: 'text', text: 'Post ist da', seconds: 10 });
            assert.equal(answer.error, undefined);
            assert.equal(answer.ok, true);
            assert.deepEqual(answer.screens, ['Flur']);
            const sent = link.calls.find(c => c.name === 'overlay_show');
            assert.equal(sent?.data.id, answer.id);
            assert.equal(sent?.data.kind, 'text');
            assert.equal(sent?.data.text, 'Post ist da');
            assert.equal(sent?.data.seconds, 10);
            // its time is over: the tablet takes it away
            ctx.fire(10_000);
            assert.deepEqual(link.calls.at(-1), { name: 'overlay_hide', data: { id: answer.id } });
        });

        it('answers the failure of the tablet, and NOT_SUPPORTED for an old web app', async () => {
            /** @type {any} */
            let ctx;
            const link = tablet(id => ctx.screens.onEvent('flur', { id, event: 'failed', error: 'no picture in time' }));
            ctx = setup({ displays: [displays[0]], links: { flur: link } });
            const failed = await ctx.screens.run('screen.show', {
                kind: 'image',
                image: 'https://cam.local/snap.jpg',
            });
            assert.equal(failed.reason, 'NOT_CONNECTED');
            assert.match(String(failed.error), /no picture in time/);

            const old = setup({ displays: [displays[0]], links: { flur: new FakeLink() } });
            const answer = await old.screens.run('screen.show', { kind: 'text', text: 'x' });
            assert.equal(answer.reason, 'NOT_SUPPORTED');
            assert.match(String(answer.error), /reload/);
        });

        it('answers TIMEOUT when the tablet says nothing in time', async () => {
            const link = new FakeLink({ actions: ['overlay_show'] });
            const ctx = setup({ displays: [displays[0]], links: { flur: link } });
            const pending = ctx.screens.run('screen.show', { kind: 'text', text: 'x' });
            await new Promise(r => setImmediate(r));
            ctx.fire(20_000);
            const answer = await pending;
            assert.equal(answer.reason, 'TIMEOUT');
        });

        it('answers NOT_SUPPORTED for a satellite without overlay firmware, AMBIGUOUS for two able screens', async () => {
            const sat = setup({ displays, links: { flur: tablet(() => {}), gast: new FakeLink() } });
            const answer = await sat.screens.run('screen.show', { screen: 'Gast', kind: 'text', text: 'x' });
            assert.equal(answer.reason, 'NOT_SUPPORTED');
            assert.match(String(answer.error), /firmware/);
            assert.deepEqual(answer.candidates, ['Flur']);

            const two = setup({
                displays: [displays[0], { id: 'bad', name: 'Bad', kind: 'tablet' }],
                links: { flur: tablet(() => {}), bad: tablet(() => {}) },
            });
            const which = await two.screens.run('screen.show', { kind: 'text', text: 'x' });
            assert.equal(which.reason, 'AMBIGUOUS');
            assert.deepEqual(which.candidates, ['Flur', 'Bad']);
        });

        it('answers NOT_CONNECTED for a screen that is off, NOT_FOUND for an unknown one', async () => {
            const off = setup({ displays: [displays[0]], links: { flur: new FakeLink({ ready: false }) } });
            assert.equal((await off.screens.run('screen.show', { kind: 'text', text: 'x' })).reason, 'NOT_CONNECTED');
            const ctx = setup({ displays, links: {} });
            const answer = await ctx.screens.run('screen.show', { screen: 'Keller', kind: 'text', text: 'x' });
            assert.equal(answer.reason, 'NOT_FOUND');
            assert.deepEqual(answer.candidates, ['Flur', 'Gast']);
        });

        it('sends a text to a satellite with overlay_text and counts it as shown when sent', async () => {
            const gast = new FakeLink({ actions: ['overlay_text', 'overlay_hide'] });
            const ctx = setup({ displays: [displays[1]], links: { gast } });
            const answer = await ctx.screens.run('screen.show', {
                kind: 'text',
                title: 'Alarm',
                text: 'Wasser im Keller',
                severity: 'alert',
            });
            assert.equal(answer.ok, true);
            assert.deepEqual(gast.calls[0], {
                name: 'overlay_text',
                data: { id: answer.id, title: 'Alarm', text: 'Wasser im Keller', severity: 2, seconds: 30 },
            });
        });

        it('shows a chart from the history adapter, NOT_SUPPORTED without one', async () => {
            const none = setup({ displays: [displays[0]], links: { flur: tablet(() => {}) } });
            const answer = await none.screens.run('screen.show', { kind: 'chart', ids: ['a.0.t'] });
            assert.equal(answer.reason, 'NOT_SUPPORTED');

            /** @type {any} */
            let ctx;
            const link = tablet(id => ctx.screens.onEvent('flur', { id, event: 'shown' }));
            const series = [{ label: 'Außen', unit: '°C', points: [[NOW - 1000, 3.5]] }];
            ctx = setup({ displays: [displays[0]], links: { flur: link }, history: series });
            const shown = await ctx.screens.run('screen.show', { kind: 'chart', ids: ['a.0.t'], hours: 2 });
            assert.equal(shown.ok, true);
            const chart = link.calls.find(c => c.name === 'overlay_show')?.data.chart;
            assert.deepEqual(chart, { start: NOW - 2 * 3600_000, end: NOW, series });
        });

        it('serves the picture of an overlay only to the tablets that show it', async () => {
            /** @type {any} */
            let ctx;
            const link = tablet(id => ctx.screens.onEvent('flur', { id, event: 'shown' }));
            ctx = setup({
                displays: [displays[0]],
                links: { flur: link },
                files: { 'vis.0/door.png': { data: PNG } },
            });
            const answer = await ctx.screens.run('screen.show', { kind: 'image', image: 'iobfile://vis.0/door.png' });
            assert.equal(answer.ok, true);
            assert.equal(link.calls[0].data.src, `ov/${answer.id}`);

            const res = response();
            await ctx.screens.servePicture('flur', String(answer.id), /** @type {any} */ ({ method: 'GET' }), res, {});
            assert.equal(res.status, 200);
            assert.equal(res.headers['Content-Type'], 'image/png');
            assert.deepEqual(res.body, PNG);

            const other = response();
            await ctx.screens.servePicture('bad', String(answer.id), /** @type {any} */ ({ method: 'GET' }), other, {});
            assert.equal(other.status, 404);
        });

        it('answers NOT_FOUND for a file that is not there', async () => {
            const ctx = setup({ displays: [displays[0]], links: { flur: tablet(() => {}) } });
            const answer = await ctx.screens.run('screen.show', { kind: 'image', image: 'iobfile://vis.0/none.png' });
            assert.equal(answer.reason, 'NOT_FOUND');
        });

        it('shows a camera tile by its name and serves its picture through the tile', async () => {
            /** @type {any} */
            let ctx;
            const link = tablet(id => ctx.screens.onEvent('flur', { id, event: 'shown' }));
            const ref = { tile: { type: 'camera' } };
            ctx = setup({
                displays: [displays[0]],
                links: { flur: link },
                cameraTiles: [{ name: 'Haustür', ref, interval: 0 }],
            });
            const answer = await ctx.screens.run('screen.show', { kind: 'camera', camera: 'haustür' });
            assert.equal(answer.ok, true);
            assert.equal(link.calls[0].data.interval, 0);
            await ctx.screens.servePicture('flur', String(answer.id), /** @type {any} */ ({}), response(), {});
            assert.equal(ctx.served[0].ref, ref);
        });

        it('answers NOT_FOUND for a camera nobody knows', async () => {
            const ctx = setup({ displays: [displays[0]], links: { flur: tablet(() => {}) } });
            const answer = await ctx.screens.run('screen.show', { kind: 'camera', camera: 'Garten' });
            assert.equal(answer.reason, 'NOT_FOUND');
        });

        it('hides a show by its id, and answers NOT_FOUND for an id that ended', async () => {
            /** @type {any} */
            let ctx;
            const link = tablet(id => ctx.screens.onEvent('flur', { id, event: 'shown' }));
            ctx = setup({ displays: [displays[0]], links: { flur: link } });
            const shown = await ctx.screens.run('screen.show', { kind: 'text', text: 'x', seconds: 0 });
            const hidden = await ctx.screens.run('screen.hide', { id: shown.id });
            assert.deepEqual(hidden, { ok: true, hidden: 1 });
            assert.deepEqual(link.calls.at(-1), { name: 'overlay_hide', data: { id: shown.id } });
            const again = await ctx.screens.run('screen.hide', { id: shown.id });
            assert.equal(again.reason, 'NOT_FOUND');
            assert.deepEqual(await ctx.screens.run('screen.hide', {}), { ok: true, hidden: 0 });
        });

        it('asks a question and answers with the tapped answer', async () => {
            /** @type {any} */
            let ctx;
            const link = tablet(id => {
                ctx.screens.onEvent('flur', { id, event: 'shown' });
                setImmediate(() => ctx.screens.onEvent('flur', { id, event: 'answer', index: 1 }));
            });
            ctx = setup({ displays: [displays[0]], links: { flur: link } });
            const answer = await ctx.screens.run('screen.ask', { text: 'Tür öffnen?', answers: ['Ja', 'Nein'] });
            assert.deepEqual(answer, { answer: 'Nein', index: 1, screen: 'Flur' });
            assert.equal(link.calls[0].data.kind, 'ask');
            assert.deepEqual(link.calls[0].data.answers, ['Ja', 'Nein']);
        });

        it('answers {timeout: true} when nobody answers in time', async () => {
            /** @type {any} */
            let ctx;
            const link = tablet(id => ctx.screens.onEvent('flur', { id, event: 'shown' }));
            ctx = setup({ displays: [displays[0]], links: { flur: link } });
            const pending = ctx.screens.run('screen.ask', { text: 'Tür öffnen?', answers: ['Ja'], timeoutSec: 5 });
            await new Promise(r => setTimeout(r, 10));
            ctx.fire(5000);
            assert.deepEqual(await pending, { timeout: true });
        });

        it('ends waiting questions when the adapter stops', async () => {
            /** @type {any} */
            let ctx;
            const link = tablet(id => ctx.screens.onEvent('flur', { id, event: 'shown' }));
            ctx = setup({ displays: [displays[0]], links: { flur: link } });
            const pending = ctx.screens.run('screen.ask', { text: 'x', answers: ['Ja'] });
            await new Promise(r => setTimeout(r, 10));
            ctx.screens.stop();
            assert.equal((await pending).reason, 'NOT_CONNECTED');
        });

        it('shows an overlay again when its tablet comes back', async () => {
            /** @type {any} */
            let ctx;
            const link = tablet(id => ctx.screens.onEvent('flur', { id, event: 'shown' }));
            ctx = setup({ displays: [displays[0]], links: { flur: link } });
            const shown = await ctx.screens.run('screen.show', { kind: 'text', text: 'x', seconds: 0 });
            link.calls.length = 0;
            ctx.screens.onReady('flur');
            assert.equal(link.calls[0]?.name, 'overlay_show');
            assert.equal(link.calls[0]?.data.id, shown.id);
        });

        it('answers an unknown command', async () => {
            const ctx = setup();
            assert.equal((await ctx.screens.run('screen.dance', {})).reason, 'NOT_SUPPORTED');
        });
    });

    describe('the tablet side', () => {
        it('reads the overlay events of the web app', () => {
            assert.deepEqual(parseOverlayEvent({ id: 'ab12', event: 'shown' }), { id: 'ab12', event: 'shown' });
            assert.deepEqual(parseOverlayEvent({ id: 'ab12', event: 'answer', index: 2 }), {
                id: 'ab12',
                event: 'answer',
                index: 2,
            });
            assert.equal(parseOverlayEvent({ id: 'ab12', event: 'answer', index: 12 }), null);
            assert.equal(parseOverlayEvent({ id: '../x', event: 'shown' }), null);
            assert.equal(parseOverlayEvent({ id: 'ab12', event: 'exploded' }), null);
        });

        it('has the overlay actions only when the web app said it draws them', () => {
            assert.deepEqual(Object.keys(FEATURE_ACTIONS), ['overlay_show', 'overlay_hide']);
            const link = Object.create(TabletLink.prototype);
            link.features = [];
            assert.equal(link.has('overlay_show'), false);
            assert.equal(link.has('tile_set'), true);
            link.features = ['overlay'];
            assert.equal(link.has('overlay_show'), true);
        });
    });
});
