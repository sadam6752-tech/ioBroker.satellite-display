'use strict';

// The screen commands of the shared command catalog of ioBroker.assistant (HELP.md, family "screen"):
// screen.getScreens, screen.show, screen.hide and screen.ask. A show is an overlay for a while, over the tiles,
// without saving anything and without a restart of the instance (addTile is for a lasting tile).
//
// Tablets (the web app) draw every kind here. A satellite draws what its firmware offers as actions:
// overlay_text (kind text), overlay_ask (screen.ask) and overlay_hide; without them it shows nothing.
//
// To the web app: the action overlay_show {id, kind, title, seconds, text?, severity?, icon?, src?, interval?, chart?,
// answers?} and overlay_hide {id}. A picture comes from the adapter: GET /t/<key>/ov/<id> (lib/tablet-server.js).
// From the web app: {type: 'overlay', id, event: 'shown' | 'failed' | 'closed' | 'answer', index?, error?}.

const crypto = require('node:crypto');
const { idOf } = require('./layout');

/** The commands of this file, as they are named in the help answer */
const SCREEN_COMMANDS = ['screen.getScreens', 'screen.show', 'screen.hide', 'screen.ask'];

/** Their entries in the help answer, marked with the standard of the catalog */
const SCREEN_COMMAND_LIST = [
    { command: 'screen.getScreens', write: false, standard: 'screen.getScreens' },
    { command: 'screen.show', write: true, standard: 'screen.show' },
    { command: 'screen.hide', write: true, standard: 'screen.hide' },
    { command: 'screen.ask', write: true, standard: 'screen.ask' },
];

/** The kinds of screen.show a tablet draws */
const TABLET_KINDS = ['image', 'camera', 'chart', 'text'];
/** The kinds of the catalog this adapter knows by name; the others are answered with NOT_SUPPORTED */
const CATALOG_KINDS = ['image', 'url', 'camera', 'chart', 'text', 'view', 'place', 'qr'];
/** Severities of a text, in the order of the firmware argument (0, 1, 2) */
const SEVERITIES = ['info', 'warning', 'alert'];

/** How long a show stays when the message says nothing, and at most (0 = until screen.hide) */
const DEFAULT_SECONDS = 30;
const MAX_SECONDS = 24 * 3600;
/** How long a question waits for a tap when the message says nothing, and at most */
const DEFAULT_ASK_SECONDS = 60;
const MAX_ASK_SECONDS = 600;
/** A screen that has not said "shown" in this time counts as failed (a camera may take its time) */
const SHOWN_WAIT_MS = 20_000;
/** Limits of what goes to a screen */
const MAX_TITLE = 80;
const MAX_TEXT = 500;
const MAX_ANSWERS = 4;
const MAX_ANSWER = 40;
const MAX_SERIES = 4;
/** The largest picture taken as data (bytes) */
const MAX_PICTURE = 8 * 1024 * 1024;
/** A picture of a camera adapter is asked for this often at most, however many tablets show it (ms) */
const SNAPSHOT_REUSE_MS = 1000;
/** How long the adapter waits for another adapter (help, camera.snapshot, camera.getStreamUrl) */
const ASK_ADAPTER_MS = 10_000;

/** Periods of a chart by name */
const PRESETS = ['hour', 'day', 'today', 'yesterday', 'week', 'month'];

/**
 * @typedef {object} ScreenInfo - A display as screen.getScreens lists it
 * @property {string} id - Its id (from the name)
 * @property {string} name - Its name
 * @property {'tablet' | 'satellite'} type - What it is
 * @property {boolean} connected - Connected now
 * @property {string[]} kinds - The kinds of screen.show it draws
 * @property {boolean} ask - It can ask a question (screen.ask)
 * @property {string} [room] - Its room (enum.rooms), when it is in one
 * @property {string} [roomId] - Id of that room
 */

/**
 * @typedef {object} ShowSpec - What to show, checked
 * @property {string} kind - image, camera, chart, text or ask
 * @property {string} title - Title, may be empty
 * @property {number} seconds - How long; 0 = until screen.hide
 * @property {string} [text] - Text of a text or a question
 * @property {string} [severity] - info, warning, alert
 * @property {string} [icon] - Icon of a text
 * @property {Picture} [image] - The picture of kind image
 * @property {string} [camera] - Name or id of the camera
 * @property {string} [instance] - The adapter instance of the camera
 * @property {string} [url] - The address of the camera picture or stream
 * @property {number | null} [interval] - Seconds between two pictures, 0 = a live stream; null = the default
 * @property {string[]} [ids] - States of a chart
 * @property {number} [start] - Start of a chart (ms)
 * @property {number} [end] - End of a chart (ms)
 * @property {string[]} [answers] - The answers of a question
 */

/**
 * @typedef {{data: Buffer, contentType: string} | {url: string} | {file: {meta: string, path: string}}} Picture
 */

/**
 * @typedef {object} Source - Where the picture of a show comes from
 * @property {'bytes' | 'url' | 'tile' | 'snapshot'} type - Kind of source
 * @property {Buffer} [data] - The picture (bytes)
 * @property {string} [contentType] - Its type (bytes)
 * @property {string} [url] - Address of the picture or stream (url)
 * @property {object} [tile] - The bound camera tile (tile)
 * @property {string} [instance] - Camera adapter (snapshot)
 * @property {string} [command] - Its snapshot command (snapshot)
 * @property {string} [camera] - The camera (snapshot)
 * @property {number} interval - Seconds between two pictures on the screen, 0 = live or once
 * @property {{at: number, data: Buffer, contentType: string} | null} [last] - Last snapshot (snapshot)
 */

/**
 * @typedef {object} Overlay - A show (or a question) that is on screens now
 * @property {string} id - Its id
 * @property {ShowSpec} spec - What it shows
 * @property {Source | null} source - Its picture
 * @property {Record<string, unknown>} [chart] - The series of a chart
 * @property {Set<string>} screens - Ids of the screens that show it
 * @property {number} until - When it ends (ms), 0 = until screen.hide
 * @property {unknown} timer - Timer of its end
 * @property {(answer: Record<string, unknown>) => void} [onAnswer] - The question waits for this answer
 */

/**
 * @typedef {object} ScreenHost - What the commands need from the adapter (main.js); tests give their own
 * @property {() => import('./layout').SatelliteConfig[]} displays - The enabled displays
 * @property {(id: string) => ({ready: boolean, has: (name: string) => boolean, call: (name: string, data: Record<string, unknown>) => boolean} | undefined)} linkOf - Connection of a display
 * @property {() => Promise<Map<string, {id: string, name: string}>>} roomsOf - Display id → its room
 * @property {() => {name: string, ref: object, interval: number}[]} cameraTiles - The camera tiles of the tablets
 * @property {(instance: string, command: string, message: Record<string, unknown>, ms: number) => Promise<unknown>} askAdapter - sendTo with a limit
 * @property {(standard: string) => Promise<{instance: string, command: string}[]>} instancesWith - Instances whose help marks a standard, with its command
 * @property {(instance: string, standard: string) => Promise<string | null>} commandOf - The command of an instance for a standard
 * @property {(meta: string, path: string) => Promise<{data: Buffer, contentType?: string}>} readFile - A file of the file storage
 * @property {(ids: string[], start: number, end: number) => Promise<{label: string, unit: string, decimals?: number, points: number[][]}[] | null>} history - Series of a chart, null without a history instance
 * @property {(ref: object, displayId: string, req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, headers: Record<string, string>) => Promise<void>} servePicture - Passes a camera picture or stream through (lib/tablet-tiles.js serveCamera)
 * @property {{setTimeout: (fn: () => void, ms: number) => unknown, clearTimeout: (timer: unknown) => void}} timers - Timers of the adapter
 * @property {{debug: (m: string) => void, info: (m: string) => void, warn: (m: string) => void}} log - Log
 * @property {() => number} [now] - Clock (tests)
 */

/**
 * A failure in the shape of the catalog.
 *
 * @param {string} error - Text for a human
 * @param {string} reason - Code
 * @param {Record<string, unknown>} [extra] - More fields (candidates ...)
 * @returns {Record<string, unknown>} The answer
 */
function failure(error, reason, extra = {}) {
    return { error, reason, ...extra };
}

/**
 * @param {unknown} value - A text of the message
 * @param {number} max - Longest
 * @returns {string} Trimmed and cut
 */
function textOf(value, max) {
    return typeof value === 'string' || typeof value === 'number' ? String(value).trim().slice(0, max) : '';
}

/**
 * A time of the catalog: ms since 1970 or ISO 8601 text (without a zone: local time of the host).
 *
 * @param {unknown} value - The time
 * @returns {number | null} Ms, null when it is none
 */
function timeOf(value) {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }
    const text = String(value ?? '').trim();
    if (!text) {
        return null;
    }
    if (/^\d+$/.test(text)) {
        return Number(text);
    }
    // a date alone is read as UTC by Date.parse: the catalog wants the local day
    const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00` : text);
    return Number.isFinite(ms) ? ms : null;
}

/**
 * The period of a chart preset, local time.
 *
 * @param {string} preset - hour, day, today, yesterday, week, month
 * @param {number} now - Now (ms)
 * @returns {{start: number, end: number} | null} The period, null for an unknown preset
 */
function presetOf(preset, now) {
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    switch (preset) {
        case 'hour':
            return { start: now - 3600_000, end: now };
        case 'day':
            return { start: now - 24 * 3600_000, end: now };
        case 'today':
            return { start: midnight.getTime(), end: now };
        case 'yesterday': {
            const start = new Date(midnight);
            start.setDate(start.getDate() - 1);
            return { start: start.getTime(), end: midnight.getTime() };
        }
        case 'week':
            return { start: now - 7 * 24 * 3600_000, end: now };
        case 'month':
            return { start: now - 30 * 24 * 3600_000, end: now };
        default:
            return null;
    }
}

/**
 * A picture of the message (rule 7 of the catalog): a data URL, base64 with contentType, an iobfile:// path, an
 * http(s) URL, or {data, contentType} as camera.snapshot answers.
 *
 * @param {unknown} image - The picture field
 * @param {unknown} contentType - The type that goes with plain base64
 * @returns {{picture?: Picture, error?: Record<string, unknown>}} The picture or the failure
 */
function pictureOf(image, contentType) {
    if (image && typeof image === 'object' && !Buffer.isBuffer(image)) {
        const o = /** @type {Record<string, unknown>} */ (image);
        return pictureOf(o.data, o.contentType ?? contentType);
    }
    const text = typeof image === 'string' ? image.trim() : '';
    if (!text) {
        return { error: failure('the picture is missing (image)', 'BAD_REQUEST') };
    }
    const data = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(text);
    if (data) {
        return bytesOf(data[2], data[1]);
    }
    if (/^iobfile:\/\//i.test(text)) {
        const rest = text.replace(/^iobfile:\/\//i, '').replace(/^\/+/, '');
        const slash = rest.indexOf('/');
        if (slash <= 0 || slash === rest.length - 1 || rest.split('/').includes('..')) {
            return { error: failure(`no file in "${text}"`, 'BAD_REQUEST') };
        }
        return { picture: { file: { meta: rest.slice(0, slash), path: rest.slice(slash + 1) } } };
    }
    if (/^https?:\/\//i.test(text)) {
        try {
            return { picture: { url: new URL(text).href } };
        } catch {
            return { error: failure(`no address in "${text.slice(0, 80)}"`, 'BAD_REQUEST') };
        }
    }
    const type = textOf(contentType, 60).toLowerCase();
    if (!type) {
        return {
            error: failure(
                'the picture is no data URL, iobfile:// or http(s) address; plain base64 needs contentType',
                'BAD_REQUEST',
            ),
        };
    }
    return bytesOf(text, type);
}

/**
 * @param {string} base64 - Plain base64
 * @param {string} type - Its content type
 * @returns {{picture?: Picture, error?: Record<string, unknown>}} The picture or the failure
 */
function bytesOf(base64, type) {
    if (!/^image\//i.test(type)) {
        return { error: failure(`"${type}" is no picture`, 'BAD_REQUEST') };
    }
    const clean = base64.replace(/\s+/g, '');
    if (!clean || !/^[a-z0-9+/]+={0,2}$/i.test(clean)) {
        return { error: failure('the picture is no base64', 'BAD_REQUEST') };
    }
    if ((clean.length * 3) / 4 > MAX_PICTURE) {
        return { error: failure(`the picture is larger than ${MAX_PICTURE / 1024 / 1024} MB`, 'BAD_REQUEST') };
    }
    return { picture: { data: Buffer.from(clean, 'base64'), contentType: type.toLowerCase() } };
}

/**
 * @param {unknown} value - seconds of the message
 * @param {number} fallback - Without one
 * @param {number} max - At most
 * @returns {number | null} Whole seconds (0 allowed), null when it is no number
 */
function secondsOf(value, fallback, max) {
    if (value === undefined || value === null || value === '') {
        return fallback;
    }
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) {
        return null;
    }
    return Math.min(max, Math.round(n));
}

/**
 * Checks a screen.show (or, with kind ask, a screen.ask) and brings it into one shape.
 *
 * @param {Record<string, unknown>} msg - The message
 * @param {number} now - Now (ms), for the presets of a chart
 * @returns {{spec?: ShowSpec, error?: Record<string, unknown>}} What to show, or the failure
 */
function specOf(msg, now) {
    const kind = textOf(msg.kind, 20).toLowerCase();
    if (!kind) {
        return { error: failure(`kind is missing: ${TABLET_KINDS.join(', ')}`, 'BAD_REQUEST') };
    }
    if (kind !== 'ask' && !TABLET_KINDS.includes(kind)) {
        return {
            error: failure(
                CATALOG_KINDS.includes(kind)
                    ? `satellite-display cannot show kind "${kind}"; it shows ${TABLET_KINDS.join(', ')}`
                    : `unknown kind "${kind}"; satellite-display shows ${TABLET_KINDS.join(', ')}`,
                'NOT_SUPPORTED',
            ),
        };
    }
    const ask = kind === 'ask';
    const seconds = ask
        ? secondsOf(msg.timeoutSec, DEFAULT_ASK_SECONDS, MAX_ASK_SECONDS)
        : secondsOf(msg.seconds, DEFAULT_SECONDS, MAX_SECONDS);
    if (seconds === null || (ask && seconds === 0)) {
        return {
            error: failure(ask ? 'timeoutSec must be a number above 0' : 'seconds must be 0 or more', 'BAD_REQUEST'),
        };
    }
    /** @type {ShowSpec} */
    const spec = { kind, title: textOf(msg.title, MAX_TITLE), seconds };
    if (kind === 'text' || ask) {
        spec.text = textOf(msg.text, MAX_TEXT);
        if (!spec.text) {
            return { error: failure('text is missing', 'BAD_REQUEST') };
        }
    }
    if (kind === 'text') {
        const severity = textOf(msg.severity, 10).toLowerCase() || 'info';
        if (!SEVERITIES.includes(severity)) {
            return { error: failure(`severity is one of ${SEVERITIES.join(', ')}`, 'BAD_REQUEST') };
        }
        spec.severity = severity;
        spec.icon = textOf(msg.icon, 40).replace(/^mdi:/, '');
    }
    if (ask) {
        const answers = Array.isArray(msg.answers) ? msg.answers.map(a => textOf(a, MAX_ANSWER)).filter(Boolean) : [];
        if (!answers.length || answers.length > MAX_ANSWERS) {
            return { error: failure(`answers: 1 to ${MAX_ANSWERS} texts, e.g. ["Yes", "No"]`, 'BAD_REQUEST') };
        }
        spec.answers = answers;
    }
    if (kind === 'image') {
        const { picture, error } = pictureOf(msg.image, msg.contentType);
        if (error) {
            return { error };
        }
        spec.image = picture;
    }
    if (kind === 'image' || kind === 'camera') {
        const interval = msg.interval === undefined || msg.interval === null ? null : Number(msg.interval);
        if (interval !== null && (!Number.isFinite(interval) || interval < 0)) {
            return { error: failure('interval must be 0 (live) or more seconds', 'BAD_REQUEST') };
        }
        spec.interval = interval === null ? null : Math.min(3600, Math.round(interval));
    }
    if (kind === 'camera') {
        spec.camera = textOf(msg.camera, 200);
        spec.instance = textOf(msg.instance, 60);
        const url = textOf(msg.url, 2000);
        if (url) {
            const { picture, error } = pictureOf(url, undefined);
            if (error || !picture || !('url' in picture)) {
                return { error: error ?? failure('url must be an http(s) address', 'BAD_REQUEST') };
            }
            spec.url = picture.url;
        }
        if (!spec.camera && !spec.url) {
            return { error: failure('camera is missing (a name or an id)', 'BAD_REQUEST') };
        }
    }
    if (kind === 'chart') {
        const raw = Array.isArray(msg.ids) ? msg.ids : msg.ids ? [msg.ids] : msg.id ? [msg.id] : [];
        const ids = raw.map(id => textOf(id, 300)).filter(Boolean);
        if (!ids.length) {
            return { error: failure('ids is missing: the states of the chart', 'BAD_REQUEST') };
        }
        if (ids.length > MAX_SERIES) {
            return { error: failure(`a chart shows ${MAX_SERIES} states at most`, 'BAD_REQUEST') };
        }
        spec.ids = ids;
        let start = timeOf(msg.start);
        let end = timeOf(msg.end);
        const preset = textOf(msg.preset, 20).toLowerCase();
        if (preset) {
            const period = presetOf(preset, now);
            if (!period) {
                return { error: failure(`preset is one of ${PRESETS.join(', ')}`, 'BAD_REQUEST') };
            }
            ({ start, end } = period);
        }
        if (start === null) {
            const hours = Number(msg.hours);
            start = (end ?? now) - (Number.isFinite(hours) && hours > 0 ? hours : 24) * 3600_000;
        }
        end = end ?? now;
        if (!(end > start)) {
            return { error: failure('the chart needs an end after its start', 'BAD_REQUEST') };
        }
        spec.start = start;
        spec.end = end;
    }
    return { spec };
}

/**
 * Finds things by name or id (rule 5 of the catalog): without case, an exact name before a part of one.
 *
 * @template T
 * @param {T[]} items - The things
 * @param {string} wanted - Name or id as given
 * @param {(item: T) => string[]} namesOf - The names and ids of a thing
 * @returns {T[]} The things that fit best (several = ambiguous)
 */
function pickByName(items, wanted, namesOf) {
    const w = wanted.trim().toLowerCase();
    if (!w) {
        return [];
    }
    const wId = idOf(wanted);
    const exact = items.filter(i => namesOf(i).some(n => n.toLowerCase() === w || (wId && idOf(n) === wId)));
    if (exact.length) {
        return exact;
    }
    return items.filter(i => namesOf(i).some(n => n.toLowerCase().includes(w)));
}

/**
 * The screens a message means: one by screen, those of a room, or all.
 *
 * @param {ScreenInfo[]} screens - All screens
 * @param {Record<string, unknown>} msg - The message (screen, room)
 * @returns {{screens?: ScreenInfo[], named?: boolean, error?: Record<string, unknown>}} The screens, or the failure
 */
function pickScreens(screens, msg) {
    const names = screens.map(s => s.name);
    if (!screens.length) {
        return { error: failure('no satellite or tablet is configured', 'NOT_FOUND', { candidates: [] }) };
    }
    const screen = textOf(msg.screen, 100);
    if (screen) {
        const found = pickByName(screens, screen, s => [s.name, s.id]);
        if (!found.length) {
            return { error: failure(`no screen "${screen}"`, 'NOT_FOUND', { candidates: names }) };
        }
        if (found.length > 1) {
            return {
                error: failure(`"${screen}" fits several screens`, 'AMBIGUOUS', {
                    candidates: found.map(s => s.name),
                }),
            };
        }
        return { screens: found, named: true };
    }
    const room = textOf(msg.room, 100);
    if (room) {
        const inRooms = screens.filter(s => s.room);
        const found = pickByName(inRooms, room, s => [String(s.room), String(s.roomId)]);
        if (!found.length) {
            return {
                error: failure(`no screen in the room "${room}"`, 'NOT_FOUND', {
                    candidates: [...new Set(inRooms.map(s => String(s.room)))],
                }),
            };
        }
        return { screens: found, named: false };
    }
    return { screens, named: false };
}

/** The screen commands: the overlays on the screens, their pictures, the answers of questions. */
class ScreenCommands {
    /** @param {ScreenHost} host - The adapter */
    constructor(host) {
        this.host = host;
        /** @type {Map<string, Overlay>} */
        this.overlays = new Map();
        /** @type {Map<string, (event: Record<string, unknown>) => void>} `${overlay}|${screen}` → waits for an event */
        this.waiters = new Map();
        this.stopped = false;
    }

    /** @returns {number} Now (ms) */
    now() {
        return this.host.now ? this.host.now() : Date.now();
    }

    /**
     * Runs a command; every path answers.
     *
     * @param {string} command - One of SCREEN_COMMANDS
     * @param {Record<string, unknown>} msg - Message
     * @returns {Promise<Record<string, unknown>>} The answer
     */
    async run(command, msg) {
        switch (command) {
            case 'screen.getScreens':
                return { screens: (await this.screens()).map(publicInfo) };
            case 'screen.show':
                return this.show(msg);
            case 'screen.ask':
                return this.ask(msg);
            case 'screen.hide':
                return this.hide(msg);
            default:
                return failure(`unknown command "${command}"`, 'NOT_SUPPORTED');
        }
    }

    /**
     * @returns {Promise<ScreenInfo[]>} Every enabled display with what it draws
     */
    async screens() {
        /** @type {Map<string, {id: string, name: string}>} */
        let rooms = new Map();
        try {
            rooms = await this.host.roomsOf();
        } catch (e) {
            this.host.log.debug(`Rooms of the screens: ${e.message}`);
        }
        return this.host.displays().map(d => {
            const link = this.host.linkOf(d.id);
            const room = rooms.get(d.id);
            /** @type {string[]} */
            let kinds;
            let ask;
            if (d.kind === 'tablet') {
                kinds = [...TABLET_KINDS];
                ask = true;
            } else {
                kinds = link?.has('overlay_text') ? ['text'] : [];
                ask = !!link?.has('overlay_ask');
            }
            return {
                id: d.id,
                name: d.name,
                type: d.kind,
                connected: !!link?.ready,
                kinds,
                ask,
                ...(room ? { room: room.name, roomId: room.id } : {}),
            };
        });
    }

    /**
     * screen.show: an overlay for a while. Answers when the screens show it.
     *
     * @param {Record<string, unknown>} msg - Message
     * @returns {Promise<Record<string, unknown>>} {ok, id, screens} or a failure
     */
    async show(msg) {
        const { spec, error } = specOf(msg, this.now());
        if (!spec) {
            return /** @type {Record<string, unknown>} */ (error);
        }
        const target = await this.targets(msg, s => s.kinds.includes(spec.kind), `kind "${spec.kind}"`);
        if (target.error) {
            return target.error;
        }
        /** @type {Overlay} */
        const overlay = {
            id: crypto.randomBytes(6).toString('hex'),
            spec,
            source: null,
            screens: new Set(),
            until: spec.seconds ? this.now() + spec.seconds * 1000 : 0,
            timer: null,
        };
        if (spec.kind === 'image' || spec.kind === 'camera') {
            const source = await this.sourceOf(spec);
            if ('error' in source) {
                return source;
            }
            overlay.source = /** @type {Source} */ (source);
        }
        if (spec.kind === 'chart') {
            const chart = await this.chartOf(spec);
            if ('error' in chart) {
                return chart;
            }
            overlay.chart = chart;
        }
        return this.present(overlay, /** @type {ScreenInfo[]} */ (target.screens), target.offline ?? []);
    }

    /**
     * screen.ask: a question with buttons; answers with the tap, or {timeout: true}.
     *
     * @param {Record<string, unknown>} msg - Message
     * @returns {Promise<Record<string, unknown>>} {answer, index, screen}, {timeout: true} or a failure
     */
    async ask(msg) {
        const { spec, error } = specOf({ ...msg, kind: 'ask' }, this.now());
        if (!spec) {
            return /** @type {Record<string, unknown>} */ (error);
        }
        const target = await this.targets(msg, s => s.ask, 'questions');
        if (target.error) {
            return target.error;
        }
        /** @type {Overlay} */
        const overlay = {
            id: crypto.randomBytes(6).toString('hex'),
            spec,
            source: null,
            screens: new Set(),
            until: this.now() + spec.seconds * 1000,
            timer: null,
        };
        /** @type {Promise<Record<string, unknown>>} */
        const answered = new Promise(resolve => {
            overlay.onAnswer = resolve;
        });
        const shown = await this.present(overlay, /** @type {ScreenInfo[]} */ (target.screens), target.offline ?? []);
        if (shown.error) {
            return shown;
        }
        const result = await answered;
        this.end(overlay.id);
        return result;
    }

    /**
     * screen.hide: ends a show (by id) or every show on a screen, or all.
     *
     * @param {Record<string, unknown>} msg - Message
     * @returns {Promise<Record<string, unknown>>} {ok, hidden} or a failure
     */
    async hide(msg) {
        const id = textOf(msg.id, 40);
        /** @type {Set<string> | null} */
        let only = null;
        if (textOf(msg.screen, 100)) {
            const picked = pickScreens(await this.screens(), { screen: msg.screen });
            if (picked.error) {
                return picked.error;
            }
            only = new Set((picked.screens ?? []).map(s => s.id));
        }
        if (id && !this.overlays.has(id)) {
            return failure(`no show with the id "${id}" (it may have ended)`, 'NOT_FOUND', {
                candidates: [...this.overlays.keys()],
            });
        }
        let hidden = 0;
        for (const overlay of [...this.overlays.values()]) {
            if (id && overlay.id !== id) {
                continue;
            }
            const screens = [...overlay.screens].filter(s => !only || only.has(s));
            if (!screens.length) {
                continue;
            }
            hidden++;
            this.end(overlay.id, screens, { timeout: false, hidden: true });
        }
        return { ok: true, hidden };
    }

    /**
     * The screens of a show or a question: picked, able, connected.
     *
     * @param {Record<string, unknown>} msg - Message (screen, room)
     * @param {(s: ScreenInfo) => boolean} able - Whether a screen can do it
     * @param {string} what - What it is, for the failure
     * @returns {Promise<{screens?: ScreenInfo[], offline?: ScreenInfo[], error?: Record<string, unknown>}>} Screens
     */
    async targets(msg, able, what) {
        const all = await this.screens();
        const picked = pickScreens(all, msg);
        if (picked.error) {
            return { error: picked.error };
        }
        const screens = /** @type {ScreenInfo[]} */ (picked.screens);
        const can = screens.filter(able);
        if (!can.length) {
            const others = all.filter(able).map(s => s.name);
            return {
                error: failure(
                    picked.named
                        ? `${screens[0].name} cannot show ${what}${screens[0].type === 'satellite' ? ' (its firmware has no overlay)' : ''}`
                        : `no screen here can show ${what}`,
                    'NOT_SUPPORTED',
                    { candidates: others },
                ),
            };
        }
        if (!textOf(msg.screen, 100) && !textOf(msg.room, 100) && can.length > 1) {
            return {
                error: failure('which screen? Name it (screen) or a room (room)', 'AMBIGUOUS', {
                    candidates: can.map(s => s.name),
                }),
            };
        }
        const connected = can.filter(s => s.connected);
        if (!connected.length) {
            return {
                error: failure(
                    `${can.map(s => s.name).join(', ')} ${can.length === 1 ? 'is' : 'are'} not connected`,
                    'NOT_CONNECTED',
                ),
            };
        }
        return { screens: connected, offline: can.filter(s => !s.connected) };
    }

    /**
     * Sends an overlay to its screens and waits until they show it.
     *
     * @param {Overlay} overlay - The show
     * @param {ScreenInfo[]} screens - Connected screens that can show it
     * @param {ScreenInfo[]} offline - Screens of the room that are not connected
     * @returns {Promise<Record<string, unknown>>} {ok, id, screens} or a failure
     */
    async present(overlay, screens, offline) {
        this.overlays.set(overlay.id, overlay);
        const results = await Promise.all(screens.map(s => this.showOn(overlay, s)));
        const shown = screens.filter((_, i) => !results[i]);
        const failed = screens
            .map((s, i) => ({ screen: s.name, error: '', reason: '', ...results[i] }))
            .filter((_, i) => results[i])
            .concat(offline.map(s => ({ screen: s.name, error: 'not connected', reason: 'NOT_CONNECTED' })));
        if (!shown.length || this.stopped) {
            this.end(overlay.id, undefined, failure('not shown', 'NOT_CONNECTED'));
            const first = failed[0] ?? { error: 'not shown', reason: 'NOT_CONNECTED' };
            return failure(
                failed.map(f => `${f.screen}: ${f.error}`).join('; ') || 'not shown',
                String(first.reason ?? 'NOT_CONNECTED'),
            );
        }
        if (overlay.until) {
            overlay.timer = this.host.timers.setTimeout(
                () => {
                    overlay.timer = null;
                    this.end(overlay.id, undefined, { timeout: true });
                },
                Math.max(0, overlay.until - this.now()),
            );
        }
        const what = overlay.spec.kind === 'ask' ? 'Question' : `Shown (${overlay.spec.kind})`;
        this.host.log.info(`${what} on ${shown.map(s => s.name).join(', ')}: ${overlay.spec.title || overlay.id}`);
        return {
            ok: true,
            id: overlay.id,
            screens: shown.map(s => s.name),
            ...(failed.length ? { failed } : {}),
        };
    }

    /**
     * Sends the overlay to one screen and waits for "shown" (a satellite says nothing: sent counts).
     *
     * @param {Overlay} overlay - The show
     * @param {ScreenInfo} screen - The screen
     * @returns {Promise<Record<string, unknown> | null>} Null when shown, else the failure
     */
    async showOn(overlay, screen) {
        const link = this.host.linkOf(screen.id);
        if (!link?.ready) {
            return failure('not connected', 'NOT_CONNECTED');
        }
        if (screen.type === 'satellite') {
            const ok = this.sendTo(overlay, screen);
            if (ok) {
                overlay.screens.add(screen.id);
            }
            return ok ? null : failure('the satellite did not take it', 'NOT_CONNECTED');
        }
        if (!link.has('overlay_show')) {
            return failure('its web app is out of date: reload it on the tablet', 'NOT_SUPPORTED');
        }
        const key = `${overlay.id}|${screen.id}`;
        /** @type {Promise<Record<string, unknown>>} */
        const event = new Promise(resolve => {
            const timer = this.host.timers.setTimeout(() => {
                this.waiters.delete(key);
                resolve({ event: 'failed', error: 'it did not show it in time', reason: 'TIMEOUT' });
            }, SHOWN_WAIT_MS);
            this.waiters.set(key, ev => {
                this.host.timers.clearTimeout(timer);
                this.waiters.delete(key);
                resolve(ev);
            });
        });
        // the picture is served to the screens of the overlay only: it counts before the tablet asks for it
        overlay.screens.add(screen.id);
        if (!this.sendTo(overlay, screen)) {
            this.waiters.get(key)?.({ event: 'failed', error: 'not connected', reason: 'NOT_CONNECTED' });
        }
        const ev = await event;
        if (ev.event === 'shown') {
            return null;
        }
        overlay.screens.delete(screen.id);
        const text = textOf(ev.error, 200) || 'not shown';
        return failure(
            text,
            ev.reason
                ? String(ev.reason)
                : text === 'locked'
                  ? 'NOT_ALLOWED'
                  : overlay.source || overlay.spec.kind === 'image'
                    ? 'NOT_CONNECTED'
                    : 'FAILED',
        );
    }

    /**
     * The action that shows the overlay on one screen.
     *
     * @param {Overlay} overlay - The show
     * @param {ScreenInfo | {id: string, type: string}} screen - The screen
     * @returns {boolean} Sent
     */
    sendTo(overlay, screen) {
        const link = this.host.linkOf(screen.id);
        if (!link?.ready) {
            return false;
        }
        const spec = overlay.spec;
        const seconds = overlay.until ? Math.max(1, Math.round((overlay.until - this.now()) / 1000)) : 0;
        if (screen.type === 'satellite') {
            if (spec.kind === 'ask') {
                return link.call('overlay_ask', {
                    id: overlay.id,
                    title: spec.title,
                    text: spec.text,
                    answers: spec.answers,
                    seconds,
                });
            }
            return link.call('overlay_text', {
                id: overlay.id,
                title: spec.title,
                text: spec.text,
                severity: SEVERITIES.indexOf(spec.severity ?? 'info'),
                seconds,
            });
        }
        /** @type {Record<string, unknown>} */
        const data = { id: overlay.id, kind: spec.kind, title: spec.title, seconds };
        if (spec.kind === 'text') {
            Object.assign(data, { text: spec.text, severity: spec.severity, icon: spec.icon });
        } else if (spec.kind === 'ask') {
            Object.assign(data, { text: spec.text, answers: spec.answers });
        } else if (spec.kind === 'chart') {
            data.chart = overlay.chart;
        } else if (overlay.source) {
            Object.assign(data, { src: `ov/${overlay.id}`, interval: overlay.source.interval });
        }
        return link.call('overlay_show', data);
    }

    /**
     * Where the picture of a show comes from; a camera by its tile, its adapter, or its address.
     *
     * @param {ShowSpec} spec - The show
     * @returns {Promise<Source | Record<string, unknown>>} The source, or a failure
     */
    async sourceOf(spec) {
        if (spec.kind === 'image') {
            const picture = /** @type {Picture} */ (spec.image);
            if ('url' in picture) {
                return { type: 'url', url: picture.url, interval: spec.interval ?? 0 };
            }
            /** @type {{data: Buffer, contentType: string}} */
            let bytes;
            if ('file' in picture) {
                try {
                    const file = await this.host.readFile(picture.file.meta, picture.file.path);
                    const type = String(file.contentType || typeFromName(picture.file.path) || '');
                    if (!/^image\//.test(type)) {
                        return failure(`${picture.file.path} is no picture`, 'BAD_REQUEST');
                    }
                    bytes = { data: file.data, contentType: type };
                } catch (e) {
                    return failure(
                        `the file ${picture.file.meta}/${picture.file.path} cannot be read: ${e.message}`,
                        'NOT_FOUND',
                    );
                }
            } else {
                bytes = picture;
            }
            return { type: 'bytes', data: bytes.data, contentType: bytes.contentType, interval: 0 };
        }
        if (spec.url) {
            return { type: 'url', url: spec.url, interval: spec.interval ?? (looksLive(spec.url) ? 0 : 5) };
        }
        return this.cameraSource(spec);
    }

    /**
     * A camera by name: a camera tile of the tablets, else a camera adapter (camera.getStreamUrl, camera.snapshot).
     *
     * @param {ShowSpec} spec - The show
     * @returns {Promise<Source | Record<string, unknown>>} The source, or a failure
     */
    async cameraSource(spec) {
        const camera = String(spec.camera);
        if (!spec.instance) {
            const tiles = this.host.cameraTiles();
            const found = pickByName(tiles, camera, t => [t.name]);
            if (found.length) {
                // the same camera on several tablets is one camera
                return { type: 'tile', tile: found[0].ref, interval: spec.interval ?? found[0].interval };
            }
            const instances = await this.host.instancesWith('camera.snapshot').catch(() => []);
            if (!instances.length) {
                return failure(`no camera "${camera}"`, 'NOT_FOUND', { candidates: tiles.map(t => t.name) });
            }
            /** @type {Record<string, unknown> | null} */
            let last = null;
            for (const { instance } of instances) {
                const source = await this.adapterCamera(instance, camera, spec.interval ?? null);
                if (!('error' in source)) {
                    return source;
                }
                last = source;
            }
            return failure(`no camera "${camera}"`, 'NOT_FOUND', {
                candidates: tiles.map(t => t.name),
                ...(last ? { detail: last.error } : {}),
            });
        }
        return this.adapterCamera(spec.instance, camera, spec.interval ?? null);
    }

    /**
     * A camera of another adapter: its live stream (camera.getStreamUrl, mjpeg), else its picture
     * (camera.snapshot) again and again.
     *
     * @param {string} instance - The camera adapter, e.g. cameras.0
     * @param {string} camera - Name or id
     * @param {number | null} interval - Seconds between two pictures, null = the default
     * @returns {Promise<Source | Record<string, unknown>>} The source, or a failure
     */
    async adapterCamera(instance, camera, interval) {
        const stream = await this.host.commandOf(instance, 'camera.getStreamUrl').catch(() => null);
        if (stream && interval !== null && interval > 0) {
            // pictures were asked for
        } else if (stream) {
            const answer = asRecord(
                await this.host
                    .askAdapter(instance, stream, { camera, format: 'mjpeg' }, ASK_ADAPTER_MS)
                    .catch(e => ({ error: e.message })),
            );
            const url = typeof answer.url === 'string' ? answer.url : '';
            if (!answer.error && /^https?:\/\//i.test(url)) {
                return { type: 'url', url, interval: 0 };
            }
        }
        const snapshot = await this.host.commandOf(instance, 'camera.snapshot').catch(() => null);
        if (!snapshot) {
            return failure(`${instance} offers no camera.snapshot`, 'NOT_SUPPORTED');
        }
        /** @type {Source} */
        const source = { type: 'snapshot', instance, command: snapshot, camera, interval: interval || 2, last: null };
        const first = await this.snapshotOf(source);
        if ('error' in first) {
            return first;
        }
        return source;
    }

    /**
     * The picture of a camera adapter, kept for a second (several tablets, one request).
     *
     * @param {Source} source - A snapshot source
     * @returns {Promise<{data: Buffer, contentType: string} | Record<string, unknown>>} The picture, or a failure
     */
    async snapshotOf(source) {
        const now = this.now();
        if (source.last && now - source.last.at < SNAPSHOT_REUSE_MS) {
            return source.last;
        }
        const answer = asRecord(
            await this.host
                .askAdapter(String(source.instance), String(source.command), { camera: source.camera }, ASK_ADAPTER_MS)
                .catch(e => ({ error: e.message, reason: 'TIMEOUT' })),
        );
        if (answer.error) {
            return failure(String(answer.error), String(answer.reason || 'NOT_CONNECTED'), {
                ...(Array.isArray(answer.candidates) ? { candidates: answer.candidates } : {}),
            });
        }
        const { picture } = pictureOf(answer.data, answer.contentType);
        if (!picture || !('data' in picture)) {
            return failure(`${source.instance} sent no picture`, 'NOT_CONNECTED');
        }
        source.last = { at: now, data: picture.data, contentType: picture.contentType };
        return source.last;
    }

    /**
     * The series of a chart from the history instance of the settings.
     *
     * @param {ShowSpec} spec - The show
     * @returns {Promise<Record<string, unknown>>} {start, end, series} or a failure
     */
    async chartOf(spec) {
        const ids = /** @type {string[]} */ (spec.ids);
        const start = /** @type {number} */ (spec.start);
        const end = /** @type {number} */ (spec.end);
        let series;
        try {
            series = await this.host.history(ids, start, end);
        } catch (e) {
            return failure(`the history cannot be read: ${e.message}`, 'NOT_CONNECTED');
        }
        if (!series) {
            return failure(
                'no history adapter in the settings of satellite-display (tab Charts): a chart needs one',
                'NOT_SUPPORTED',
            );
        }
        return { start, end, series };
    }

    /**
     * An event of a screen about an overlay.
     *
     * @param {string} screenId - The screen
     * @param {{id: string, event: string, index?: number, error?: string, reason?: string}} ev - The event
     */
    onEvent(screenId, ev) {
        const overlay = this.overlays.get(ev.id);
        this.waiters.get(`${ev.id}|${screenId}`)?.(ev);
        if (!overlay) {
            return;
        }
        if (ev.event === 'answer' && overlay.onAnswer) {
            const index = Number(ev.index);
            const answers = overlay.spec.answers ?? [];
            if (Number.isInteger(index) && index >= 0 && index < answers.length) {
                const name = this.host.displays().find(d => d.id === screenId)?.name ?? screenId;
                overlay.onAnswer({ answer: answers[index], index, screen: name });
                overlay.onAnswer = undefined;
            }
        } else if (ev.event === 'closed') {
            // closed on the screen by a tap
            overlay.screens.delete(screenId);
            if (!overlay.screens.size) {
                this.end(overlay.id, [], { timeout: false, closed: true });
            }
        }
    }

    /**
     * A screen connected again: the overlays it still shows come back (with the rest of their time).
     *
     * @param {string} screenId - The screen
     */
    onReady(screenId) {
        const display = this.host.displays().find(d => d.id === screenId);
        if (!display) {
            return;
        }
        for (const overlay of this.overlays.values()) {
            if (overlay.screens.has(screenId)) {
                this.sendTo(overlay, { id: screenId, type: display.kind });
            }
        }
    }

    /**
     * Ends an overlay on some or all of its screens.
     *
     * @param {string} id - The overlay
     * @param {string[]} [screens] - Only these screens; all when left out
     * @param {Record<string, unknown>} [answer] - What a waiting question answers when it ends now
     */
    end(id, screens, answer = { timeout: true }) {
        const overlay = this.overlays.get(id);
        if (!overlay) {
            return;
        }
        const ending = screens ?? [...overlay.screens];
        for (const screenId of ending) {
            overlay.screens.delete(screenId);
            const link = this.host.linkOf(screenId);
            if (link?.ready) {
                link.call('overlay_hide', { id });
            }
        }
        if (overlay.screens.size) {
            return;
        }
        if (overlay.timer) {
            this.host.timers.clearTimeout(overlay.timer);
            overlay.timer = null;
        }
        this.overlays.delete(id);
        if (overlay.onAnswer) {
            overlay.onAnswer(answer.hidden || answer.closed ? { timeout: false, ...answer } : answer);
            overlay.onAnswer = undefined;
        }
    }

    /**
     * The picture of an overlay for a tablet that shows it: GET /t/<key>/ov/<id>.
     *
     * @param {string} screenId - The tablet that asks
     * @param {string} id - The overlay
     * @param {import('node:http').IncomingMessage} req - Request
     * @param {import('node:http').ServerResponse} res - Response
     * @param {Record<string, string>} headers - Headers of every answer
     */
    async servePicture(screenId, id, req, res, headers) {
        const overlay = this.overlays.get(id);
        const source = overlay?.source;
        if (!overlay || !source || !overlay.screens.has(screenId)) {
            res.writeHead(404, headers);
            res.end();
            return;
        }
        if (source.type === 'tile') {
            await this.host.servePicture(/** @type {object} */ (source.tile), screenId, req, res, headers);
            return;
        }
        if (source.type === 'url') {
            const ref = {
                tile: {
                    url: source.url,
                    label: overlay.spec.title || 'overlay',
                    satellite: screenId,
                    page: 0,
                    slot: 0,
                },
            };
            await this.host.servePicture(ref, screenId, req, res, headers);
            return;
        }
        let picture;
        if (source.type === 'snapshot') {
            const got = await this.snapshotOf(source);
            if ('error' in got) {
                res.writeHead(502, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
                res.end(String(got.error));
                return;
            }
            picture = /** @type {{data: Buffer, contentType: string}} */ (got);
        } else {
            picture = { data: /** @type {Buffer} */ (source.data), contentType: String(source.contentType) };
        }
        res.writeHead(200, {
            ...headers,
            'Content-Type': picture.contentType,
            'Content-Length': picture.data.length,
            'Cache-Control': 'no-store',
        });
        res.end(req.method === 'HEAD' ? undefined : picture.data);
    }

    /** The adapter stops: questions that wait end, timers go. */
    stop() {
        this.stopped = true;
        for (const waiter of [...this.waiters.values()]) {
            waiter({ event: 'failed', error: 'the adapter stops', reason: 'NOT_CONNECTED' });
        }
        for (const overlay of this.overlays.values()) {
            if (overlay.timer) {
                this.host.timers.clearTimeout(overlay.timer);
                overlay.timer = null;
            }
            overlay.onAnswer?.(failure('the adapter stops', 'NOT_CONNECTED'));
            overlay.onAnswer = undefined;
        }
        this.overlays.clear();
    }
}

/**
 * @param {ScreenInfo} s - A screen
 * @returns {Record<string, unknown>} As screen.getScreens lists it
 */
function publicInfo(s) {
    return {
        id: s.id,
        name: s.name,
        ...(s.room ? { room: s.room } : {}),
        type: s.type,
        connected: s.connected,
        kinds: s.kinds,
        ask: s.ask,
    };
}

/**
 * @param {unknown} value - An answer of another adapter
 * @returns {Record<string, unknown>} It as an object (a non-object becomes an error)
 */
function asRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? /** @type {Record<string, unknown>} */ (value)
        : { error: 'no answer' };
}

/**
 * @param {string} url - Address of a camera
 * @returns {boolean} It looks like a live stream (MJPEG), not like one picture
 */
function looksLive(url) {
    return /mjpe?g|stream|video|\.cgi\?.*action=stream/i.test(url) && !/snapshot|snap\.|still|\.jpe?g(\?|$)/i.test(url);
}

/**
 * @param {string} name - File name
 * @returns {string} Picture type by its extension, empty when it is none
 */
function typeFromName(name) {
    const ext = name.toLowerCase().split('.').pop();
    return (
        {
            jpg: 'image/jpeg',
            jpeg: 'image/jpeg',
            png: 'image/png',
            gif: 'image/gif',
            webp: 'image/webp',
            svg: 'image/svg+xml',
        }[ext ?? ''] ?? ''
    );
}

module.exports = {
    ScreenCommands,
    SCREEN_COMMANDS,
    SCREEN_COMMAND_LIST,
    TABLET_KINDS,
    SEVERITIES,
    DEFAULT_SECONDS,
    SHOWN_WAIT_MS,
    specOf,
    pictureOf,
    pickScreens,
    pickByName,
    timeOf,
    presetOf,
    looksLive,
};
