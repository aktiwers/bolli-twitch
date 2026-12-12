// One playback at a time on the app's video: a live channel, a past broadcast or a clip. The session resolves the
// stream: a token as one of the player types (popout first, or the one that last played without stitched segments in
// this run of the app, a live stream also as Twitch's PlayStation app's way when that one did), the master through
// usher (v1, or v2 once v1 fails in a way the token does not explain), its qualities, and, before any engine starts,
// the start quality's media playlist (a pre-roll there: the PlayStation app's way, then the next player type; one in
// every way: the one that ends first plays). Around the engines it owns the policy: which engine plays (engineFor:
// hls.js for live streams and past broadcasts wherever Media Source exists, the TV's own player for clips), stitched
// segments that show up later (the next player type), one retry
// budget per failure episode (a network failure while the line is down uses none: the playback stands, asks nothing,
// and goes on in place once the line answers, line.ts), the remembered quality, and what is the same for every engine (seek, pause, position,
// buffer). A worker that cannot start sends past broadcasts to the TV's own player for the rest of the run, while a
// live stream fails as not playable here (on the TV's own player it freezes on its first picture). Every engine start
// gets the current pause, and a past broadcast or clip that showed a picture starts where the viewer
// was. A past broadcast that still records plays to the end it had at its start, then is resolved again from there.
// prefetch() resolves a likely next start ahead. A target that already plays is handed over (a preview going full
// screen), not restarted. Ownership: the screen whose events play owns the playback; a screen going out of sight
// leaves it (leave), and unless the screen shown next plays the same target (a claim), it pauses once that
// navigation is done and stops when its screen goes. The video: the screen in sight places it (placeVideo) and takes
// its place away when it goes out of sight; it shows there while a playback runs that its screen has not left, and a
// stopped playback's last picture stays hidden until the next playback's first picture. The app going to the
// background tells the owner, lets the pipeline go and starts the same playback again on return. The player screens
// and the test hook (player/test-hook.ts) drive it.

import { getText, HttpError } from '../../core/http.js';
import { noteStall, noteZap } from '../../core/perf.js';
import { load, save } from '../../core/store.js';
import { releaseVideo } from '../../player/video.js';
import { clip } from '../api/clip.js';
import { GqlError, signedIn } from '../api/gql.js';
import { masterUrl, PLAYER_TYPES, PLAYSTATION, playbackUrl, StreamKind, Token, TokenRefusal, tokenRefuses, usherCode, UsherVersion, Way, WAYS, wayTokens } from '../api/playback.js';
import { aheadOf, Delay, dry, Engine, EngineEvents, Failure, FailureKind, Fetched, playVideo, Quality, showVideo, Source } from './engine.js';
import { byQuality, cutWindow, liveTarget, mediaSourcePlays, movedWindow, mutedRanges, newestStart, parseQualities, pastBroadcast, segmentStart, Span, windowAt } from './master.js';
import { extraQualities, highHere, mergedMaster, switchesCodec, takesCodec, tallScreen } from './high.js';
import { breakEnd, breakLeft, hasAds, markAdGaps } from './ads.js';
import { SegmentAhead, segmentAhead } from './segment.js';
import { stabilize } from './stable-volume.js';
import { awaitLine, onLineBack, probe } from './line.js';
import { bandwidth, fitQuality, startQuality } from './bandwidth.js';
import { loadHls } from './hls-loader.js';
import { MseEngine, quickHere } from './mse-engine.js';
import { NativeEngine } from './native-engine.js';
import { releasePipeline } from './pipeline.js';

export type EngineName = 'native' | 'mse';

export interface Target {
    kind: 'live' | 'vod' | 'clip';
    /** The channel's login, the video's id, the clip's slug */
    id: string;
    /** Where a past broadcast starts (s) */
    startAt?: number;
    /** A clip's files when the clip page has them already (api/clip.ts): no second request */
    files?: Quality[];
}

export interface PlayOptions {
    muted?: boolean;
    /** Whether a quality picked during this playback is remembered for the next ones (true unless false: a preview) */
    remember?: boolean;
}

/** What the player screen hears; every member is optional */
export interface SessionEvents {
    /** The picture moves (again) */
    playing?(): void;
    /** Waiting for data */
    buffering?(): void;
    paused?(): void;
    /** A past broadcast played to its end */
    ended?(): void;
    /** A past broadcast went into a stretch Twitch muted for copyrighted audio (true), or out of it */
    muted?(on: boolean): void;
    /** The qualities (best first), the one picked (-1 Auto) and the one playing (-1 not known yet): the menu's
     * Auto (720p60) */
    qualities?(list: Quality[], picked: number, playing: number): void;
    /** Another player type plays now (stitched segments showed up, or one was refused) */
    playerTypeChanged?(playerType: string): void;
    /** The picture waited for data after it had played; action: what was done about it ('' nothing) */
    stalled?(action: string): void;
    /** It cannot play */
    failed?(failure: Failure): void;
    /** The picture stands for the line, which is down (it goes on by itself once the line is back) */
    lineDown?(): void;
    /** The app goes to the background: the pipeline goes right after (where it stands can still be read) */
    background?(): void;
    /** A live stream's commercial break that every player type has (true; it plays on without the break, its picture
     * standing), or its end; left: when it ends (Date.now() ms) and which ad of how many plays, as Twitch tells it
     * (told again as each playlist comes; none: not told) */
    commercial?(on: boolean, left?: BreakLeft): void;
    /** The stream starts again at another quality, as this device cannot switch its video codec in place (a moment's
     * black): for a commercial break (break: the 1440p had it; back: its end), or the viewer's choice (quality) */
    restarted?(why: 'break' | 'back' | 'quality'): void;
    /** A commercial break was left behind (skipped): once per break, at the start too (a player type without its
     * pre-roll, a 1440p's break at the guest's quality), or not at all while it plays */
    adsSkipped?(): void;
}

/** A commercial break's end (Date.now() ms) and which ad of how many plays */
export interface BreakLeft {
    endsAt: number;
    ad: number;
    ads: number;
}

/** What plays, for the overlay and the tests (no token or address) */
export interface PlaybackState {
    kind: 'live' | 'vod' | 'clip';
    id: string;
    engine: EngineName;
    /** The player type playing ('' for a clip) */
    playerType: string;
    /** The usher version playing ('' for a clip) */
    usher: UsherVersion | '';
    qualities: string[];
    /** The quality picked (an index in qualities), -1 for Auto */
    picked: number;
    /** The quality playing ('' not known yet) */
    quality: string;
    picture: string;
    position: number;
    duration: number;
    bufferedAhead: number;
    droppedFrames: number;
    decodedFrames: number;
    paused: boolean;
    /** How often stitched segments showed up (each time the next player type was asked) */
    adBreaks: number;
    /** Media playlists with a commercial break that went on as another player type's without it */
    swaps: number;
    /** The signed-in viewer's qualities added to the guest's (Twitch's 1440p), and whether one plays lower for a break */
    high: string[];
    highLowered: boolean;
    /** Engine starts in this playback (a hand-over adds none) */
    starts: number;
    /** Why it stopped ('' while it plays) */
    failed: FailureKind | '';
}

var USHER_KEY = 'twitch.usher';
var QUALITY_KEY = 'twitch.quality';
/** A prefetched start is used this long */
var AHEAD_MS = 60 * 1000;
/** A live stream started ahead and not claimed stops after this: it would download for as long as focus rests */
var READY_LIVE_MS = 20 * 1000;
/** A past broadcast is kept this long after its player closed (keep) */
var KEPT_MS = 60 * 1000;
/** A live stream on the TV's own player has its playlist looked at for stitched segments this often */
var AD_CHECK_MS = 20 * 1000;
/** A seek this close to the end of the window hls.js has (or past it, or before it) starts the past broadcast again
 * with a new window there */
var REWINDOW_S = 60;
/** A live stream's spare player type is asked this long after its engine started (out of the start's way), then this
 * often */
var SPARE_FIRST_MS = 15 * 1000;
var SPARE_MS = 10 * 60 * 1000;
/** Spare player types by preference (indexes in PLAYER_TYPES): embed last, the type Twitch put its breaks into
 * while we watched */
var SPARE_ORDER = [2, 0, 3, 1];
/** Network and media failures tried again per failure episode */
var RETRIES = 2;
/** The wait before a retry, times the retry's number */
var RETRY_MS = 1000;
/** Playback that ran this long since the last failure starts a new episode (a full retry budget) */
var EPISODE_MS = 30 * 1000;
/** A picture that stands has the line probed this long after (a slow segment ends most stalls by itself; hls.js
 * says a stall itself only once it has stood a second) */
var STALL_LOOK_MS = 500;
/** A probe for a picture that stands with no answer this long: the viewer is told (the loading stops only once the
 * probe has waited its whole time, line.ts: a slow line is not cut off) */
var TELL_MS = 2000;

interface Resolved {
    token: Token;
    url: string;
    text: string;
    qualities: Quality[];
    /** A past broadcast's start quality's media playlist, fetched ahead with it (it does not change), or a live
     * stream's beside the wait for the signed-in list (guestLevel) */
    level?: Fetched;
    /** And the segment it starts in, being fetched, and the start position it was asked for */
    segment?: SegmentAhead;
    segmentFor?: number;
}

/** The signed-in viewer's stream list for a live channel, asked beside the guest's for Twitch's 1440p (high.ts) */
interface HighList {
    url: string;
    text: string;
    qualities: Quality[];
}

/** An usher answer that is not a master: its status, whether the token explains a refusal, and usher's own code */
interface UsherError {
    usherStatus: number;
    explained: boolean;
    code: string;
}

/** Usher's codes for a past broadcast or stream kept for subscribers (as Twitch's TV app reads them) */
var SUB_ONLY: { [code: string]: boolean } = { vod_manifest_restricted: true, unauthorized_entitlements: true };

/** What a failure means: the failure to tell, or a step to try first; resolve: it came from resolving the stream */
interface Outcome {
    failure: Failure;
    next?: 'type' | 'v2' | 'guest' | 'account';
    resolve?: boolean;
    /** A probe answered after this network failure: the retry budget holds */
    lineAnswers?: boolean;
}

interface Playback {
    /** A copy of what was asked (a hand-over may move its start) */
    target: Target;
    /** A clip's files (the target's, until a network failure asks them again) */
    files: Quality[] | null;
    events: SessionEvents;
    options: PlayOptions;
    engineName: EngineName;
    engine: Engine | null;
    source: Source | null;
    /** The token playing (null for a clip, and until an engine starts) */
    token: Token | null;
    /** Index in PLAYER_TYPES of the token asked; and of the one playing */
    type: number;
    playingType: number;
    /** A live stream asked as this way instead of its player type through this device's platform (the PlayStation
     * app's, after a pre-roll in the player type's), null: as the player type; and the way playing */
    way: Way | null;
    playingWay: Way | null;
    /** This start asked the PlayStation app's way already */
    triedWay: boolean;
    /** This start's ways so far that had a pre-roll of their own, each ready to play (emptied once an engine starts) */
    preRolls: PreRoll[];
    usher: UsherVersion;
    triedV2: boolean;
    triedGuest: boolean;
    /** The token is asked with the account (after a guest's was refused: subscribers only); else as a guest, whose
     * player types carry no stitched segments */
    withAccount: boolean;
    /** Raised by every resolve: answers of an older one are dropped */
    resolving: number;
    /** Raised by every engine start: events of an older run are dropped */
    run: number;
    /** The run whose stitched segments were acted on */
    adsRun: number;
    adBreaks: number;
    swaps: number;
    /** A live stream's look through the ways for a commercial break (its spare: kept ready), and when the spare was
     * last asked (or the engine started) */
    look: Look;
    spareAt: number;
    /** The quality the viewer had, while a lower one plays that a way has without the break (null: none lowered) */
    lowered: number | null;
    /** Every player type has the commercial break now (the screen was told) */
    inBreak: boolean;
    /** When the playing stream's break began (its first playlist with it; 0: none now) */
    breakSince: number;
    /** The signed-in viewer's list asked for Twitch's 1440p (null: not asked), and when (its addresses carry a token
     * that runs out) */
    highAsk: Promise<HighList | null> | null;
    highAskAt: number;
    /** A 1440p that plays a lower quality for a commercial break no way has it without: its index and the viewer's
     * choice before (null: none) */
    highLowered: { index: number; choice: number } | null;
    /** When the 1440p's own playlist was last looked at for the break's end */
    highLookAt: number;
    /** The 1440p's look through the signed-in ways for its break */
    highLook: Look;
    /** Auto stepped down from a 1440p after a stall: Auto again (among H.264's qualities) once one of them plays */
    highDown: boolean;
    /** The playlist on its way to the filter is a 1440p's with its break (the guest's quality takes over): the screen
     * is not told of a break every player type has */
    highQuiet: boolean;
    /** A start again at another video codec on its way (its media playlist being fetched first): the newest one's
     * mark, null none (a later choice, or one that goes on in the buffers, drops it) */
    restarting: object | null;
    /** The quality index the engine opened at (-1: Auto), what plays until it says (a codec change is judged by it) */
    opened: number;
    /** The break playing now was told left behind (adsSkipped), until a playlist without one */
    skipTold: boolean;
    /** This start left a player type's pre-roll (or a 1440p's break) behind: told as it starts */
    skippedAtStart: boolean;
    retries: number;
    /** Since when the picture moves after the last failure (0: not since) */
    movingSince: number;
    startedAt: number;
    /** The first picture was shown */
    shown: boolean;
    /** Where a past broadcast or clip stands (s), kept as it plays: a failed engine's video no longer tells */
    at: number;
    /** The past broadcast still records: its playlist got an end (pastBroadcast), so it goes on at that end */
    recording: boolean;
    /** A past broadcast's window on the Media Source engine (master.ts): what its playlists are cut to now (want),
     * where the last cut handed to hls.js begins and ends, and the broadcast's end; null: handed whole */
    window: { want: Span; from: number; to: number; end: number } | null;
    /** Its engine started and no playlist is cut yet: where the window falls is not known */
    cutting: boolean;
    /** The end it last went on from (s; 0: none) */
    wentOnAt: number;
    /** The viewer paused: every engine start holds it */
    paused: boolean;
    /** Its screen left it and no other claimed it: paused until a claim */
    left: boolean;
    held: boolean;
    /** Started ahead for a resting tile (ready) and not claimed yet */
    ahead: boolean;
    /** Kept after its player closed (keep), until a claim or keptTimer's end */
    kept: boolean;
    keptTimer: number;
    /** A past broadcast's stretches Twitch muted ([start, end] s), and whether it stands in one */
    muted: number[][];
    inMuted: boolean;
    failed: FailureKind | '';
    adTimer: number;
    retryTimer: number;
    /** It stands for the line (a probe got no answer): nothing is asked until the line answers (onLineBack), and the
     * failure to try again then (null: the engine runs, and goes on) */
    standing: boolean;
    lineFailure: Failure | null;
    /** The viewer was told it stands for the line (once a drop) */
    toldLine: boolean;
    lookTimer: number;
}

/** A way the start was asked as that had a pre-roll of its own: when that ends (on Twitch's clock, 0: not told), its
 * 1440p lowered for it (each way's start makes that anew), and the start on it */
interface PreRoll {
    end: number;
    type: number;
    way: Way | null;
    lowered: { index: number; choice: number } | null;
    play: () => void;
}

interface Ahead {
    at: number;
    type: number;
    usher: UsherVersion;
    /** The way it was asked as instead of its player type (null none) */
    way: Way | null;
    result: Promise<Resolved>;
    /** The signed-in viewer's list, asked beside it (null: not asked) */
    high: Promise<HighList | null> | null;
}

var video: HTMLVideoElement | null = null;
var engines: { [name: string]: Engine } = {};
var makeEngine = function (name: EngineName, v: HTMLVideoElement): Engine {
    return name === 'mse' ? new MseEngine(v) : new NativeEngine(v);
};
var now: Playback | null = null;
var ahead: { [key: string]: Ahead } = {};
/** For the rest of the app's run: the player type that last played without stitched segments (and for a live stream
 * the way it was asked as instead, null none), the usher version that worked when v1 did not, a Media Source worker
 * that could not start, the engine the test hook forced ('' none) and whether it asks stream tokens with the account */
var adFreeType = 0;
var adFreeWay: Way | null = null;
var usherForRun: UsherVersion | null = null;
var workerBroken = false;
var forced: EngineName | '' = '';
var accountForced = false;
/** What played when the app went to the background, to start again on return */
var parked: { target: Target; events: SessionEvents; options: PlayOptions; paused: boolean } | null = null;

/** A place for the video, in layout units */
export interface Box {
    left: number;
    top: number;
    width: number;
    height: number;
}

/** The video's place as last set (placeVideo; null: the stylesheet's) */
var placed: Box | null = null;

function noop(): undefined {
    return undefined;
}

/** The app's one video */
export function videoElement(): HTMLVideoElement {
    if (!video) {
        video = document.getElementById('video') as HTMLVideoElement;
        stabilize(video);
        document.addEventListener('visibilitychange', visibilityChanged, false);
        video.addEventListener('waiting', function () {
            if (now && now.shown) {
                lookAtLine(now, STALL_LOOK_MS);
            }
            if (now && now.events.buffering) {
                now.events.buffering();
            }
        });
        video.addEventListener('ended', function () {
            // (the end of a short length the engine told the TV, not the stream's: the engine goes on)
            if (now && now.engine && now.engine.length && now.engine.length()) {
                return;
            }
            if (now && now.recording && goOn(now)) {
                return;
            }
            if (now && now.events.ended) {
                now.events.ended();
            }
        });
        video.addEventListener('timeupdate', function () {
            var v = video as HTMLVideoElement;
            // Only with data where it stands (HAVE_CURRENT_DATA): an unloaded or starting video says 0
            if (now && now.shown && now.target.kind !== 'live' && v.readyState >= 2) {
                now.at = v.currentTime;
                mutedNow(now, v.currentTime);
                growWindow(now, v.currentTime);
            }
        });
    }
    return video;
}

/** Engines from make instead of the real ones (the tests) */
export function useEngines(make: (name: EngineName, v: HTMLVideoElement) => Engine): void {
    makeEngine = make;
    engines = {};
}

function engineOf(name: EngineName): Engine {
    return engines[name] || (engines[name] = makeEngine(name, videoElement()));
}

/** The engine a target starts on. hls.js plays live streams and past broadcasts wherever Media Source exists (webOS,
 * Android TV): the TV's own player cannot play Twitch live (it stands still after the first picture) nor fMP4. A past
 * broadcast goes to the TV's own player once the worker failed in this run (its TS plays there); a live stream stays
 * on hls.js and fails. Clips, plain MP4 files, play on the TV's own player, and so does everything on a device
 * without Media Source. The test hook may force one (forceEngine). */
export function engineFor(kind: 'live' | 'vod' | 'clip'): EngineName {
    if (kind === 'clip') {
        return 'native';
    }
    if (forced) {
        return forced;
    }
    if (!(window as unknown as { MediaSource?: unknown }).MediaSource) {
        return 'native';
    }
    return kind === 'vod' && workerBroken ? 'native' : 'mse';
}

/** The engine live streams and past broadcasts start on from now on in this run ('' the policy's): the test hook's,
 * never stored */
export function forceEngine(name: EngineName | ''): void {
    forced = name;
}

/** Stream tokens asked with the account from the next start on in this run (signed in), as Twitch then stitches its
 * segments into these player types too: the test hook's, to see them; never stored */
export function forceAccount(on: boolean): void {
    accountForced = on;
}

/** The stored stream request version ('' for the default: v1, v2 once v1 fails; v1 or v2: that one only) */
export function usherPref(): UsherVersion | '' {
    var pref = load<string>(USHER_KEY);
    return pref === 'v1' || pref === 'v2' ? pref : '';
}

export function setUsher(version: UsherVersion | ''): void {
    save(USHER_KEY, version);
}

function usherFor(): UsherVersion {
    return usherPref() || usherForRun || 'v1';
}

/** A target as the session tells them apart */
export function keyOf(target: Target): string {
    return target.kind + ':' + target.id.toLowerCase();
}

var key = keyOf;

/** What plays now as keyOf names it ('' for nothing, or a playback that failed) */
export function playingKey(): string {
    return now && !now.failed ? key(now.target) : '';
}

/** The quality new starts begin at (its height and frame rate), or null for Auto */
export function rememberedQuality(): { height: number; fps: number } | null {
    var r = load<{ height: number; fps: number }>(QUALITY_KEY);
    return r && r.height > 0 ? r : null;
}

/** The remembered quality's index in list: the best at or below its height and frame rate (-1: Auto) */
function rememberedIndex(list: Quality[]): number {
    var r = rememberedQuality();
    if (!r) {
        return -1;
    }
    for (var i = 0; i < list.length; i++) {
        if (list[i].height < r.height || (list[i].height === r.height && list[i].fps <= r.fps)) {
            return i;
        }
    }
    return list.length - 1;
}

/** The quality the next starts begin at (null: Auto) */
export function rememberQuality(q: Quality | null): void {
    save(QUALITY_KEY, q ? { height: q.height, fps: q.fps } : null);
}

/** Token, master and qualities of a live channel or past broadcast as PLAYER_TYPES[type] through usher, or as way */
function resolveStream(target: Target, type: number, usher: UsherVersion, withAccount?: boolean, high?: boolean, way?: Way | null): Promise<Resolved> {
    var kind = target.kind as StreamKind;
    return (way ? playbackUrl(kind, target.id, way.type, way.usher, withAccount, high, way.platform) :
        playbackUrl(kind, target.id, PLAYER_TYPES[type], usher, withAccount, high)).then(function (r) {
        return getText(r.url, 10000).then(function (text) {
            return { token: r.token, url: r.url, text: text, qualities: parseQualities(text, r.url) };
        }, function (e: HttpError) {
            throw { usherStatus: e.status, explained: tokenRefuses(r.token), code: usherCode(e.body || '') } as UsherError;
        });
    });
}

/** The way a start of kind through usher is asked as instead of its player type: a live stream's that last started
 * without a pre-roll (v1 only), else none */
function startWay(kind: string, usher: UsherVersion): Way | null {
    return kind === 'live' && usher === 'v1' ? adFreeWay : null;
}

function sweepAhead(): void {
    var t = Date.now();
    for (var k in ahead) {
        if (t - ahead[k].at >= AHEAD_MS) {
            delete ahead[k];
        }
    }
}

/** r with its start quality's media playlist as a full-screen start picks it (the remembered one, else Auto's) and
 * the segment holding at being fetched (at known: where its player starts it), or r as it is when that fails */
function withLevel(r: Resolved, at: number | undefined): Promise<Resolved> {
    var list = r.qualities.filter(mediaSourcePlays);
    var first = list[startQuality(list, rememberedIndex(list))];
    if (!first) {
        return Promise.resolve(r);
    }
    return getText(first.url, 10000).then(function (text) {
        r.level = { url: first.url, text: text, at: Date.now() };
        r.segment = at !== undefined ? segmentAhead(first.url, text, at, quickHere(), first.bandwidth) || undefined : undefined;
        r.segmentFor = at;
        return r;
    }, function () {
        return r;
    });
}

/** Resolves a likely next start ahead (used by a start within AHEAD_MS); loads hls.js when it will play it. Settles
 * (never rejects) once the stream is resolved or failed */
export function prefetch(target: Target): Promise<unknown> {
    // (what plays already, also kept after its player closed, is claimed as it stands: no start to fetch)
    if (target.kind === 'clip' || (now && !now.failed && key(now.target) === key(target))) {
        return Promise.resolve();
    }
    if (engineFor(target.kind) === 'mse') {
        loadHls().then(null, noop);
    }
    sweepAhead();
    var k = key(target);
    var usher = usherFor();
    var had = ahead[k];
    var way = startWay(target.kind, usher);
    if (had && had.type === adFreeType && had.usher === usher && had.way === way) {
        return had.result.then(noop, noop);
    }
    var result = resolveStream(target, adFreeType, usher, false, false, way);
    if (target.kind === 'vod' && engineFor('vod') === 'mse') {
        result = result.then(function (r) {
            return withLevel(r, target.startAt);
        });
    }
    var high = highWanted(target.kind, engineFor(target.kind), accountForced) ? askHigh(target, adFreeType, usher) : null;
    var entry: Ahead = { at: Date.now(), type: adFreeType, usher: usher, way: way, result: result, high: high };
    ahead[k] = entry;
    return entry.result.then(noop, function () {
        if (ahead[k] === entry) {
            delete ahead[k];
        }
    });
}

/** Starts target out of sight for the player likely to open it next (focus resting on its tile): a past broadcast
 * paused where it starts, a live stream muted (so it stays live). The player's play() of it hands it over: the TV's
 * slow first picture (it works through the whole first segment, 1.7 s for 10 s at 60 fps) is done by then. Not while
 * something plays for a screen, also one under another screen (a channel page's preview keeps its stream, a player
 * under the channel page its avatar opened stays ready for Back); a live one not claimed in READY_LIVE_MS
 * stops (a past broadcast stops loading once its buffer is full) */
export function ready(target: Target): void {
    var p = now;
    // (a past broadcast kept after its player closed gives way to another tile's, as one started ahead does)
    if (target.kind === 'clip' || p && (!(p.ahead || p.kept) || key(p.target) === key(target) && !p.failed)) {
        return;
    }
    play(target, {}, { muted: true, remember: false });
    var started = now as Playback;
    started.ahead = true;
    started.held = target.kind !== 'live';
    if (target.kind === 'live') {
        setTimeout(function () {
            if (started === now && started.ahead) {
                stop();
            }
        }, READY_LIVE_MS);
    }
}

/** Focus left the tile a playback was started ahead for, or its screen hid: it stops unless a play() claims it in this
 * navigation (OK opened its player) */
export function unready(): void {
    var p = now;
    if (!p || !p.ahead) {
        return;
    }
    var started = p;
    Promise.resolve().then(function () {
        if (started === now && started.ahead) {
            stop();
        }
    });
}

/** The prefetched start of p's target, if it was asked as p's player type and usher version (always as a guest) */
function takeAhead(p: Playback): Promise<Resolved> | null {
    sweepAhead();
    var k = key(p.target);
    var had = ahead[k];
    delete ahead[k];
    if (!had || had.type !== p.type || had.usher !== p.usher || had.way !== p.way || p.withAccount) {
        return null;
    }
    if (had.high && !p.highAsk) {
        p.highAsk = had.high;
        p.highAskAt = had.at;
    }
    return had.result;
}

/** Plays target. When it plays already (a preview going full screen) its new owner claims it: only the events and
 * options change, a past broadcast or clip goes to a new start position, and a playback paused while left goes on.
 * Played again after it failed (Reload), a past broadcast or clip starts where it stood unless told otherwise. */
export function play(target: Target, events: SessionEvents, options?: PlayOptions): void {
    var opts = options || {};
    var p = now;
    var startAt = target.startAt;
    if (p && key(p.target) === key(target)) {
        if (!p.failed) {
            p.events = events;
            p.left = false;
            p.ahead = false;
            p.kept = false;
            clearTimeout(p.keptTimer);
            applyOptions(p, opts);
            moveTo(p, startAt);
            unhold(p);
            drawVideo();
            replay(p);
            return;
        }
        if (startAt === undefined && p.target.kind !== 'live') {
            startAt = p.at;
        }
    }
    stop();
    var name = engineFor(target.kind);
    if (name === 'mse') {
        // Loads while the token and the master are asked
        loadHls().then(null, noop);
    }
    var usher = usherFor();
    p = now = {
        target: { kind: target.kind, id: target.id, startAt: startAt },
        files: target.files && target.files.length ? target.files : null, events: events, options: opts,
        engineName: name, engine: null, source: null, token: null, type: adFreeType, playingType: adFreeType, usher: usher,
        way: startWay(target.kind, usher), playingWay: null, triedWay: false, preRolls: [], breakSince: 0,
        triedV2: false, triedGuest: false, withAccount: accountForced && signedIn(), resolving: 0, run: 0, adsRun: -1, adBreaks: 0, swaps: 0, look: newLook(false), spareAt: 0, lowered: null, inBreak: false, highAsk: null, highAskAt: 0, highLowered: null, highLookAt: 0, highLook: newLook(true), highDown: false, highQuiet: false, restarting: null, opened: -1, skipTold: false, skippedAtStart: false, retries: 0, movingSince: 0, standing: false, lineFailure: null, toldLine: false, lookTimer: 0,
        startedAt: Date.now(), shown: false, at: startAt || 0, recording: false, window: null, cutting: false, wentOnAt: 0, paused: false, left: false, held: false,
        ahead: false, kept: false, keptTimer: 0, muted: [], inMuted: false, failed: '', adTimer: 0, retryTimer: 0
    };
    applyOptions(p, opts);
    drawVideo();
    if (events.buffering) {
        events.buffering();
    }
    restart(p);
}

function applyOptions(p: Playback, opts: PlayOptions): void {
    p.options = opts;
    videoElement().muted = !!opts.muted;
}

/** A past broadcast or clip handed over with another start position goes there */
function moveTo(p: Playback, at: number | undefined): void {
    if (p.target.kind === 'live' || typeof at !== 'number' || at === p.target.startAt) {
        return;
    }
    p.target.startAt = at;
    if (p.shown) {
        seek(at);
        return;
    }
    p.at = at;
    if (p.engine && p.source) {
        // Started, no picture yet: started again from there
        startEngine(p, p.source, null);
    }
}

/** Tells p's screen when it goes into or out of a stretch Twitch muted */
function mutedNow(p: Playback, at: number): void {
    var on = false;
    for (var i = 0; i < p.muted.length && !on; i++) {
        on = at >= p.muted[i][0] && at < p.muted[i][1];
    }
    if (on !== p.inMuted) {
        p.inMuted = on;
        if (p.events.muted) {
            p.events.muted(on);
        }
    }
}

/** Tells new events where a handed-over playback stands */
function replay(p: Playback): void {
    var e = p.events;
    if (p.inMuted && e.muted) {
        e.muted(true);
    }
    if (p.source && e.qualities) {
        e.qualities(p.source.qualities, p.source.quality, p.engine ? p.engine.current() : -1);
    }
    if (p.toldLine && e.lineDown) {
        e.lineDown();
    }
    var moving = p.shown && !videoElement().paused;
    if (moving && e.playing) {
        e.playing();
    } else if (!moving && p.shown && e.paused) {
        e.paused();
    } else if (!moving && e.buffering) {
        e.buffering();
    }
}

function stale(p: Playback, attempt: number): boolean {
    return p !== now || attempt !== p.resolving;
}

/** Resolves p's target again from the start (a new token, or the clip's files) */
function restart(p: Playback): void {
    if (p.target.kind === 'clip') {
        startClip(p);
    } else {
        startStream(p);
    }
}

/** A past broadcast still recording at the end its playlist had: resolved again to go on with what was recorded
 * since; false when the last time added nothing (the viewer is where the recording stands) */
function goOn(p: Playback): boolean {
    var end = videoElement().duration;
    if (!(end > p.wentOnAt + 1)) {
        return false;
    }
    p.wentOnAt = end;
    p.at = end;
    restart(p);
    return true;
}

function startClip(p: Playback): void {
    var attempt = ++p.resolving;
    var files = p.files ? Promise.resolve(p.files) : clip(p.target.id).then(function (c) { return c.files; });
    files.then(function (list) {
        if (stale(p, attempt)) {
            return;
        }
        if (!list.length) {
            failed(p, { failure: { kind: 'offline', detail: 'the clip has no file' } });
            return;
        }
        startEngine(p, { kind: 'clip', url: list[0].url, master: '', qualities: list, quality: rememberedIndex(list) }, null);
    }, function (e) {
        if (!stale(p, attempt)) {
            failed(p, outcome(p, e));
        }
    });
}

/** Token, master and the start quality's media playlist as the current player type; stitched segments there move on
 * to the next player type before any engine starts */
function startStream(p: Playback): void {
    var attempt = ++p.resolving;
    // (a 1440p lowered at an earlier attempt: its index is of a list this one makes anew)
    p.highLowered = null;
    var took = takeAhead(p);
    var high = highWanted(p.target.kind, p.engineName, p.withAccount);
    if (high && (!p.highAsk || Date.now() - p.highAskAt >= SPARE_MS)) {
        p.highAsk = askHigh(p.target, p.type, p.usher);
        p.highAskAt = Date.now();
    }
    (took || resolveStream(p.target, p.type, p.usher, p.withAccount, false, p.way)).then(function (r) {
        if (!high || stale(p, attempt)) {
            return r;
        }
        return Promise.all([withHigh(r, p.highAsk), guestLevel(r)]).then(function (both) {
            if (both[1] && !both[0].level) {
                both[0].level = both[1];
            }
            return both[0];
        });
    }).then(function (r) {
        if (stale(p, attempt)) {
            return undefined;
        }
        // hls.js plays only the qualities whose codecs this device's Media Source plays (an HEVC variant on a device
        // without HEVC): the menu offers those; none of them is a stream this device cannot play
        var list = p.engineName === 'mse' ? r.qualities.filter(mediaSourcePlays) : r.qualities;
        if (!list.length) {
            failed(p, { failure: { kind: 'stream', detail: r.qualities.length ? 'no quality this device plays' : 'no qualities' } });
            return undefined;
        }
        var source: Source = { kind: p.target.kind, url: r.url, master: r.text, qualities: list, quality: rememberedIndex(list) };
        var live = p.target.kind === 'live';
        if (!live && p.engineName === 'native') {
            // Nothing stitched to look for, and the TV's player fetches the playlist itself
            startEngine(p, source, r.token, true);
            return undefined;
        }
        var begin = function (first: Quality): Promise<void> {
        var kept = r.level && r.level.url === first.url ? r.level : null;
        return (kept ? Promise.resolve(kept.text) : getText(first.url, 10000)).then(function (text) {
            if (stale(p, attempt)) {
                return undefined;
            }
            var readAt = kept ? kept.at : Date.now();
            var ads = live && (hasAds(text) || preRollFor.length > 0 && preRollFor.indexOf(typeName(p.way, p.type)) >= 0);
            var down = ads && first.high ? plainBest(list) : -1;
            if (down >= 0) {
                // The signed-in viewer's 1440p has a commercial break: the start plays the guest's best quality, and
                // the 1440p comes back with the break's end (swapper: highBack)
                // (the viewer's choice stays the source's, for the menu)
                p.highLowered = { index: list.indexOf(first), choice: source.quality };
                lookAtEnd(p, text);
                p.skippedAtStart = true;
                source.openAt = down;
                return begin(list[down]);
            }
            var play = function (): void {
                source.level = { url: first.url, text: text, at: readAt };
                var at = (p.shown ? p.at : p.target.startAt) || 0;
                if (kept && r.segment && r.segmentFor === at) {
                    source.segment = r.segment;
                } else if (!live && quickHere()) {
                    // The segment the start lands in is asked now: hls.js asks for it only once it has read the
                    // playlist (0.25-0.45 s later on the TV); one fetched ahead for another position (a seek
                    // meanwhile) is let go
                    source.segment = segmentAhead(first.url, text, at, true, first.bandwidth) || undefined;
                }
                // Stitched segments in the last way too: it plays (those left out) but is not remembered
                startEngine(p, source, r.token, !ads);
                if (p.skippedAtStart) {
                    p.skippedAtStart = false;
                    if (!ads) {
                        skipped(p);
                    }
                }
                // (after the start's segment is asked and the engine started: only the playing picture needs them)
                if (!live) {
                    p.muted = mutedRanges(text);
                }
            };
            if (!ads) {
                play();
                return undefined;
            }
            var mine: PreRoll = { end: breakEnd(text), type: p.type, way: p.way, lowered: p.highLowered, play: play };
            if (nextStart(p)) {
                p.adBreaks++;
                p.skippedAtStart = true;
                p.preRolls.push(mine);
                return undefined;
            }
            // Every way had a pre-roll of its own: the one that ends first plays (the first asked began its own a few
            // seconds before the last)
            playFirstToEnd(p, p.preRolls.concat([mine]));
            return undefined;
        }, function () {
            // The engine asks for it again and tells what is wrong
            if (!stale(p, attempt)) {
                startEngine(p, source, r.token, false);
            }
        });
        };
        return begin(list[startQuality(list, source.quality)]);
    }).then(null, function (e) {
        if (!stale(p, attempt)) {
            failed(p, outcome(p, e));
        }
    });
}

/** Of a start's ways that each had a pre-roll of its own (in the order asked), the one whose pre-roll ends first plays:
 * by the ends their playlists tell (a told one before one not told), else the first asked */
function playFirstToEnd(p: Playback, list: PreRoll[]): void {
    var best = list[0];
    for (var i = 1; i < list.length; i++) {
        if (list[i].end && (!best.end || list[i].end < best.end)) {
            best = list[i];
        }
    }
    p.preRolls = [];
    p.type = best.type;
    p.way = best.way;
    p.highLowered = best.lowered;
    best.play();
}

/** Asks the stream again as the next player type (remembered for the app's run once it starts without stitched
 * segments); false after the last one, and for a clip (one query, no player types) */
function nextType(p: Playback): boolean {
    if (p.target.kind === 'clip' || p.type >= PLAYER_TYPES.length - 1) {
        return false;
    }
    p.type++;
    p.way = null;
    startStream(p);
    return true;
}

/** A pre-roll in the start's playlist: the stream asked again as the PlayStation app's way (once a start, through
 * v1); when that way was the run's first and had it, as the player type itself; else as the next player type. False
 * after the last (its pre-roll then plays, left out) */
function nextStart(p: Playback): boolean {
    if (p.triedWay || (!p.way && p.usher !== 'v1')) {
        return nextType(p);
    }
    p.way = p.way ? null : PLAYSTATION;
    p.triedWay = true;
    startStream(p);
    return true;
}

/** Stitched segments showed up in what plays: the next player type (meanwhile the Media Source engine leaves them
 * out) */
function adsShowedUp(p: Playback): void {
    if (p.adsRun !== p.run) {
        p.adsRun = p.run;
        p.adBreaks++;
        nextType(p);
    }
}

/** A live stream's media playlists on the Media Source engine: stitched segments become gaps (the session is told),
 * and the target duration is the real segments' (master.ts liveTarget) */
function liveFilter(p: Playback): (text: string) => string {
    return function (text: string): string {
        var r = markAdGaps(text);
        if (p === now) {
            if (p.highQuiet) {
                p.highQuiet = false;
            } else {
                breakNow(p, r.ads, r.ads ? breakLeft(text) : null);
            }
            keepSpare(p);
        }
        return liveTarget(r.text);
    };
}

/** Stitched segments still in what plays (every player type has the break: the swap found none without it), or not
 * any more: the screen is told when that changes, and while it lasts what is left of it as each playlist tells */
function breakNow(p: Playback, on: boolean, left?: { seconds: number; ad: number; ads: number } | null): void {
    if (on === p.inBreak && !(on && left)) {
        return;
    }
    if (on && !p.inBreak) {
        p.adBreaks++;
    }
    p.inBreak = on;
    if (p.events.commercial) {
        p.events.commercial(on, left ? { endsAt: Date.now() + left.seconds * 1000, ad: left.ad, ads: left.ads } : undefined);
    }
}

/** The test hook's: every live media playlist taken for one with a commercial break (the swap then runs as in one) */
var breakForced = false;
/** And the player types whose playlists are taken as having it too (the look through every way runs) */
var typesInBreak: string[] = [];

export function forceBreak(on: boolean, types?: string[]): void {
    breakForced = on;
    typesInBreak = on && types ? types : [];
}

/** The test hook's: the ways whose start playlist is taken as having a pre-roll (player types, or a way's key as
 * wayKey makes it, such as the PlayStation app's site/ps4/v1) */
var preRollFor: string[] = [];

export function forcePreRoll(ways?: string[]): void {
    preRollFor = ways || [];
}

/** The test hook's: the screen told that every player type has a commercial break (true; seconds: what is left of
 * it, as the first of two ads), or that it ended */
export function showBreak(on: boolean, seconds?: number): void {
    if (now) {
        breakNow(now, on, on && seconds ? { seconds: seconds, ad: 1, ads: 2 } : null);
    }
}

/** A live stream's media playlists with a commercial break go on as the same quality's playlist of another way of
 * asking the stream without it: the running hls.js simply goes on (the ways' playlists line up, the same segments with
 * the same numbers, dates and addresses; only the stitched ones differ), so nothing restarts. The spare is asked
 * first, then every way (sweep); with none found the text as it is (its stitched segments become gaps). The break's
 * end (a playlist of p's own without it) gives back a quality lowered for it */
function swapper(p: Playback): (url: string, text: string) => Promise<string> | null {
    return function (url: string, text: string): Promise<string> | null {
        if (p !== now) {
            return null;
        }
        var list = p.source ? p.source.qualities : [];
        var at = -1;
        for (var i = 0; i < list.length; i++) {
            if (list[i].url === url) {
                at = i;
            }
        }
        var q = list[at];
        if (!(breakForced || hasAds(text))) {
            p.breakSince = 0;
            p.skipTold = false;
            if (p.lowered !== null && p.engine) {
                p.engine.setQuality(p.lowered);
                p.lowered = null;
            }
            if (p.highLowered !== null && !(q && q.high)) {
                highBack(p);
            }
            return null;
        }
        if (!p.breakSince) {
            p.breakSince = Date.now();
        }
        // (a 1440p's: through the signed-in ways; with none, the guest's best quality plays, quietly: highLower)
        var high = !!(q && q.high);
        var look = high ? p.highLook : p.look;
        var name = q ? q.name : '';
        var spare = look.spare;
        var first = spare ? levelOf(spare.qualities, name) : Promise.resolve(null);
        return first.then(function (clean) {
            return clean !== null && !inBreak(spare ? spare.way : null, clean) && linesUp(datesByNumber(text), clean) ? clean : soon(sweep(p, look, name, at, text));
        }).then(function (clean) {
            if (p === now) {
                if (clean !== null) {
                    p.swaps++;
                    skipped(p);
                } else if (high) {
                    p.highQuiet = true;
                }
            }
            return clean !== null ? clean : text;
        });
    };
}

/** A commercial break left behind (another way's playlist, a lower quality, the guest's for a 1440p): the player told,
 * once per break */
function skipped(p: Playback): void {
    if (p === now && !p.skipTold) {
        p.skipTold = true;
        if (p.events.adsSkipped) {
            p.events.adsSkipped();
        }
    }
}

/** A look through every way waits this long before the playlist goes on as it is (its stitched segments gaps); the
 * look goes on, and the next playlist (2 s later) takes what it found */
var SWEEP_WAIT_MS = 1500;
/** A look that found no way without the break is made again after this (the break's next ad may differ per way) */
var SWEEP_MS = 30 * 1000;
/** From this far into a break no way left behind, a look asks the first ways (a wave) anew instead of reading the kept
 * ones, and comes this often. Measured by other players while Twitch put its ad into every way (2026-12): the ways
 * kept from before stayed in the break, a new one came with an ad of its own, and one asked anew a minute or more into
 * the break came without it (at 61, 62, 66 and 180 s), while the stream's own break went on */
var RENEW_AFTER_MS = 60 * 1000;
var RENEW_MS = 15 * 1000;
/** Ways asked at a time in a look, in WAYS' order (as many as the TV's browser fetches from one host at once) */
var WAVE = 6;

function wayKey(w: Way): string {
    return w.type + '/' + w.platform + '/' + w.usher;
}

/** What a stream is asked as: way's key, else the player type's name */
function typeName(way: Way | null, type: number): string {
    return way ? wayKey(way) : PLAYER_TYPES[type];
}

/** The way p plays as */
function ownWay(p: Playback): Way {
    return p.playingWay || { type: PLAYER_TYPES[p.playingType], platform: p.usher === 'v2' ? 'web' : '', usher: p.usher };
}

/** found, or null once SWEEP_WAIT_MS passed first */
function soon(found: Promise<string | null>): Promise<string | null> {
    return new Promise(function (resolve) {
        var timer = setTimeout(function () { resolve(null); }, SWEEP_WAIT_MS);
        found.then(function (text) {
            clearTimeout(timer);
            resolve(text);
        }, function () {
            clearTimeout(timer);
            resolve(null);
        });
    });
}

/** Whether way's playlist text has the break (or the test hook says its type, or the way itself, has) */
function inBreak(way: Way | null, text: string): boolean {
    return hasAds(text) || !!way && typesInBreak.length > 0 && (typesInBreak.indexOf(way.type) >= 0 || typesInBreak.indexOf(wayKey(way)) >= 0);
}

/** The index of the quality called name in list, or -1 */
function named(list: Quality[], name: string): number {
    for (var i = 0; i < list.length; i++) {
        if (list[i].name === name) {
            return i;
        }
    }
    return -1;
}

/** The media playlist of the quality called name in list, or null when there is none or it cannot be had */
function levelOf(list: Quality[], name: string): Promise<string | null> {
    var q = list[named(list, name)];
    return q ? getText(q.url, 5000).then(null, function () { return null; }) : Promise.resolve(null);
}

/** For i from 0 to n - 1, ask(i) WAVE at a time: the first i (in order) whose answer is not null, with the answer;
 * null when none is, or once p no longer plays */
function inWaves<T>(p: Playback, n: number, ask: (i: number) => Promise<T | null>): Promise<{ i: number; found: T } | null> {
    function wave(from: number): Promise<{ i: number; found: T } | null> {
        if (from >= n || p !== now) {
            return Promise.resolve(null);
        }
        var asked: Promise<T | null>[] = [];
        for (var i = from; i < Math.min(n, from + WAVE); i++) {
            asked.push(ask(i).then(null, function () { return null; }));
        }
        return Promise.all(asked).then(function (answers) {
            for (var j = 0; j < answers.length; j++) {
                if (answers[j] !== null) {
                    return { i: from + j, found: answers[j] as T };
                }
            }
            return wave(from + WAVE);
        });
    }
    return wave(0);
}

/** A look through the ways for a commercial break, and what it keeps: the guest's (the quality's own ways), or a
 * 1440p's (high: asked as the signed-in viewer, who alone is listed it) */
interface Look {
    high: boolean;
    /** The way last found without the break, and its qualities, ready for the next */
    spare: { way: Way; qualities: Quality[] } | null;
    /** Every way's qualities asked in a break (by wayKey), and when they were (their addresses carry a token that
     * runs out) */
    ways: { [key: string]: Quality[] };
    waysAt: number;
    /** The look on its way (one at a time), and when the last found none */
    sweeping: Promise<string | null> | null;
    sweptAt: number;
    /** When the last look that asked the first wave anew began */
    renewedAt: number;
}

function newLook(high: boolean): Look {
    return { high: high, spare: null, ways: {}, waysAt: 0, sweeping: null, sweptAt: 0, renewedAt: 0 };
}

/** Every other way's playlist of the quality called name (at its index), in WAYS' order, until one has no break and
 * lines up with text: it is look's spare, and its playlist is the answer. With none, the best lower quality a way has
 * without the break plays meanwhile (lower), or for a 1440p the guest's best quality until the break ends
 * (highLower); null: the playlist goes on as it is until hls.js asks for that one. The ways' tokens are asked in one
 * query and their qualities kept for SPARE_MS; one look at a time, and after one that found nothing none for
 * SWEEP_MS. From RENEW_AFTER_MS into the break a look asks the first wave of ways anew, every RENEW_MS */
function sweep(p: Playback, look: Look, name: string, at: number, text: string): Promise<string | null> {
    if (look.sweeping || !p.source) {
        return Promise.resolve(null);
    }
    // (a renewal on its own clock: a look that found a lower quality sets no sweptAt, and the next comes at once)
    var t = Date.now();
    var renew = p.breakSince > 0 && t - p.breakSince >= RENEW_AFTER_MS && t - look.renewedAt >= RENEW_MS;
    if (!renew && Date.now() - look.sweptAt < SWEEP_MS) {
        if (look.high) {
            highLower(p, at, text);
        }
        return Promise.resolve(null);
    }
    // (the playing way's own is the one with the break)
    var own = wayKey(ownWay(p));
    var ways = WAYS.filter(function (w) { return wayKey(w) !== own; });
    var fresh = false;
    if (renew) {
        look.renewedAt = Date.now();
        ways = ways.slice(0, WAVE);
        ways.forEach(function (w) { delete look.ways[wayKey(w)]; });
    } else {
        fresh = Date.now() - look.waysAt < SPARE_MS;
        if (!fresh) {
            look.ways = {};
        }
    }
    var lists: (Quality[] | null)[] = [];
    var mine = datesByNumber(text);
    var tokens: Promise<(Token | null)[] | null> = fresh ? Promise.resolve(null) :
        wayTokens(p.target.id, ways, look.high || p.withAccount).then(null, function () { return []; });
    var listOf = function (tk: (Token | null)[] | null, i: number): Promise<Quality[] | null> {
        var k = wayKey(ways[i]);
        var t = tk && tk[i];
        if (look.ways[k] || !t) {
            return Promise.resolve(look.ways[k] || null);
        }
        var url = masterUrl('live', p.target.id, t, look.high);
        return getText(url, 5000).then(function (master) {
            return (look.ways[k] = parseQualities(master, url).filter(mediaSourcePlays));
        }, function () { return null; });
    };
    var done = function (found: string | null): string | null {
        look.sweeping = null;
        // (a guest's lower quality found: looked again sooner, for its own)
        if (found === null && (look.high || p.lowered === null)) {
            look.sweptAt = Date.now();
        }
        if (found === null && look.high) {
            highLower(p, at, text);
        }
        return found;
    };
    look.sweeping = tokens.then(function (tk) {
        // (the kept ways' age stays theirs: a renewal asks only some)
        if (tk && !renew) {
            look.waysAt = Date.now();
        }
        return inWaves(p, ways.length, function (i) {
            return listOf(tk, i).then(function (q) {
                lists[i] = q;
                return q ? levelOf(q, name) : null;
            }).then(function (other) {
                return other !== null && !inBreak(ways[i], other) && linesUp(mine, other) ? other : null;
            });
        });
    }).then(function (hit) {
        if (!hit) {
            return look.high ? null : lower(p, ways, lists, name, mine);
        }
        if (p === now) {
            look.spare = { way: ways[hit.i], qualities: lists[hit.i] as Quality[] };
        }
        return hit.found;
    }).then(done, function () { return done(null); });
    return look.sweeping;
}

/** No way has the quality called name without the break: of the ways without that quality, the best quality p's
 * stream also has (not above the viewer's choice) without the break plays until it ends, through that way (its
 * engine switches to it from the next segment; the viewer's choice comes back with the break's end); mine: the playing
 * playlist's dates by number. Always null */
function lower(p: Playback, ways: Way[], lists: (Quality[] | null)[], name: string, mine: Dates): Promise<null> {
    var have = p.source ? p.source.qualities : [];
    var floor = p.lowered !== null ? p.lowered : p.source ? p.source.quality : -1;
    var picks: { way: number; q: Quality; at: number }[] = [];
    lists.forEach(function (list, i) {
        if (!list || named(list, name) >= 0) {
            return;
        }
        for (var j = 0; j < list.length; j++) {
            var at = named(have, list[j].name);
            if (at >= 0 && at >= floor) {
                picks.push({ way: i, q: list[j], at: at });
                return;
            }
        }
    });
    // (have is best first: the best quality first, in WAYS' order within one)
    picks.sort(function (a, b) { return a.at - b.at || a.way - b.way; });
    return inWaves(p, picks.length, function (k) {
        return getText(picks[k].q.url, 5000).then(function (other) {
            return !inBreak(ways[picks[k].way], other) && linesUp(mine, other) ? other : null;
        });
    }).then(function (hit) {
        if (hit && p === now && p.engine) {
            var pick = picks[hit.i];
            p.look.spare = { way: ways[pick.way], qualities: lists[pick.way] as Quality[] };
            if (p.lowered === null) {
                p.lowered = p.source ? p.source.quality : -1;
            }
            p.engine.setQuality(pick.at);
            skipped(p);
        }
        return null;
    });
}

/** Whether the playing live media playlist (its dates by number) and another (b) number their segments alike: no stream
 * segment that both number has two dates (a way whose numbers stood for other segments would have hls.js play the
 * wrong ones); nothing to compare: alike (numbers apart, as a session that opened with an ad of its own has from 0,
 * hls.js follows by the dates: a jump of 9000 either way played on, seen 2026-12-12) */
function linesUp(da: Dates, b: string): boolean {
    var db = datesByNumber(b);
    for (var n in da) {
        if (db[n] !== undefined && Math.abs(da[n] - db[n]) > 1000) {
            return false;
        }
    }
    return true;
}

/** The date of each stream segment (titled live) that has one, by its sequence number */
type Dates = { [n: string]: number };

function datesByNumber(text: string): Dates {
    var dates: Dates = {};
    var m = /#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text);
    var n = m ? parseInt(m[1], 10) : 0;
    var date = 0;
    var live = false;
    var lines = text.split('\n');
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i];
        if (line.indexOf('#EXT-X-PROGRAM-DATE-TIME:') === 0) {
            date = Date.parse(line.slice(25));
        } else if (line.indexOf('#EXTINF:') === 0) {
            live = /,live\s*$/.test(line);
        } else if (line && line.charAt(0) !== '#') {
            if (live && date) {
                dates[n] = date;
            }
            n++;
            date = 0;
            live = false;
        }
    }
    return dates;
}

/** The signed-in viewer's list is waited for this long after the guest's is in (both are asked at once; a start
 * from a resting tile has both already): a slow answer does not hold the start, which plays without the 1440p */
var HIGH_WAIT_MS = 300;
/** While a 1440p plays a lower quality for a break, its own playlist is looked at this often for the break's end */
var HIGH_LOOK_MS = 4000;

/** Whether a start of kind on engineName asks the signed-in viewer's list beside the guest's: a live stream on the
 * Media Source engine, signed in, on a device that plays Twitch's 1440p, unless the stream itself is the account's */
function highWanted(kind: string, engineName: EngineName, withAccount: boolean): boolean {
    return kind === 'live' && engineName === 'mse' && !withAccount && signedIn() && highHere();
}

/** The signed-in viewer's stream list of target as PLAYER_TYPES[type] through usher, with HEVC and no width limit;
 * null when it cannot be had */
function askHigh(target: Target, type: number, usher: UsherVersion): Promise<HighList | null> {
    return resolveStream(target, type, usher, true, true).then(null, function () { return null; });
}

/** r with the signed-in viewer's qualities its own lacks added (its master too, for hls.js), once ask answers or
 * HIGH_WAIT_MS passed; r itself without them. Never rejects */
function withHigh(r: Resolved, ask: Promise<HighList | null> | null): Promise<Resolved> {
    if (!ask) {
        return Promise.resolve(r);
    }
    return new Promise<Resolved>(function (resolve) {
        var done = false;
        var timer = setTimeout(function () {
            done = true;
            resolve(r);
        }, HIGH_WAIT_MS);
        ask.then(function (h) {
            if (done) {
                return;
            }
            done = true;
            clearTimeout(timer);
            var extra = h ? extraQualities(r.qualities, h.qualities) : [];
            resolve(!h || !extra.length ? r : {
                token: r.token, url: r.url, text: mergedMaster(r.text, h.text, h.url, extra),
                qualities: r.qualities.concat(extra).sort(byQuality), level: r.level, segment: r.segment, segmentFor: r.segmentFor
            });
        });
    });
}

/** Beside the wait for the signed-in list (withHigh): the start quality's media playlist as the guest's list has it,
 * asked at once where the start cannot open at the 1440p (Auto does not pick it here, and it is not the remembered
 * quality): that quality is the same with the list merged, and the wait no longer comes before its request. null:
 * not asked, or it failed (the start asks it then) */
function guestLevel(r: Resolved): Promise<Fetched | null> {
    var list = r.qualities.filter(mediaSourcePlays);
    var remembered = rememberedQuality();
    if (!list.length || r.level || (remembered ? remembered.height > list[0].height : tallScreen() && switchesCodec())) {
        return Promise.resolve(null);
    }
    var first = list[startQuality(list, rememberedIndex(list))];
    return getText(first.url, 10000).then(function (text): Fetched {
        return { url: first.url, text: text, at: Date.now() };
    }, function () {
        return null;
    });
}

/** The best quality in list that is not the signed-in viewer's alone (the guest's best), or -1 */
function plainBest(list: Quality[]): number {
    for (var i = 0; i < list.length; i++) {
        if (!list[i].high) {
            return i;
        }
    }
    return -1;
}

/** No way has the 1440p (at its index) without the break (text: its playlist): the guest's best quality plays until
 * it ends (highBack gives the 1440p back) */
function highLower(p: Playback, at: number, text: string): void {
    if (p !== now || !p.source || !p.engine || p.highLowered !== null || at < 0) {
        return;
    }
    var down = plainBest(p.source.qualities);
    if (down < 0) {
        return;
    }
    p.highLowered = { index: at, choice: p.source.quality };
    lookAtEnd(p, text);
    if (toQuality(p, down, undefined, 'break')) {
        // (the start again tells it: restarted)
        p.skipTold = true;
    } else {
        skipped(p);
    }
}

/** A 1440p lowered for its break (text: its playlist then): its own playlist is first looked at when Twitch says
 * the break ends (its date ranges), then every HIGH_LOOK_MS; not each one meanwhile (a 3-minute break was 45
 * requests), nor during the start again's black */
function lookAtEnd(p: Playback, text: string): void {
    var left = breakLeft(text);
    p.highLookAt = Date.now() + Math.max(0, (left ? left.seconds * 1000 : 0) - HIGH_LOOK_MS);
}

/** A 1440p lowered for a break: its own playlist looked at (at most every HIGH_LOOK_MS, from lookAtEnd); without the
 * break it plays again (from the next segment), and the viewer's choice is as before */
function highBack(p: Playback): void {
    var lowered = p.highLowered;
    var t = Date.now();
    if (!lowered || !p.source || p.restarting || t - p.highLookAt < HIGH_LOOK_MS) {
        return;
    }
    p.highLookAt = t;
    var q = p.source.qualities[lowered.index];
    if (!q) {
        p.highLowered = null;
        return;
    }
    var was = lowered;
    getText(q.url, 5000).then(function (own) {
        if (p !== now || p.highLowered !== was || !p.source || !p.engine || breakForced || hasAds(own)) {
            return;
        }
        p.highLowered = null;
        toQuality(p, was.index, was.choice, 'back', own);
        if (p.events.qualities) {
            p.events.qualities(p.source.qualities, p.source.quality, p.engine.current());
        }
    }, noop);
}

/** The picture stood in Auto while a 1440p played: the best H.264 quality the line allows plays from the next
 * segment, then Auto among those (hls.js's Auto never leaves the codec it plays, and the 1440p is HEVC's only one) */
function highStepDown(p: Playback): void {
    if (!p.source || !p.engine || p.source.quality !== -1 || p.highDown) {
        return;
    }
    var list = p.source.qualities;
    var playing = list[p.engine.current()];
    if (!playing || !playing.high) {
        return;
    }
    var plain = list.filter(function (x) { return !x.high; });
    var fit = plain[fitQuality(plain, bandwidth())];
    if (!fit) {
        return;
    }
    p.highDown = true;
    toQuality(p, list.indexOf(fit), undefined, 'quality');
}

/** A start again waits this long at most for its segment fetched ahead before it starts (a slow line) */
var RESTART_WAIT_MS = 1500;

/** The engine to quality index (-1: Auto) from the next segment; where the video codec changes and this device's
 * buffers cannot change theirs (switchesCodec: Chrome 38), the stream starts again at it instead (a moment's black,
 * seen on the TV's own screen capture whatever is done with the last pipeline: a fresh Media Source blanks its video
 * plane; a live stream at the live point; restartAt), and the player is told why. choice: the viewer's choice the
 * source keeps afterwards (for the menu and later starts), as it is unless given; known: the new quality's media
 * playlist, fetched just now. Whether it starts again */
function toQuality(p: Playback, index: number, choice: number | undefined, why: 'break' | 'back' | 'quality', known?: string): boolean {
    if (!p.source || !p.engine) {
        return false;
    }
    var list = p.source.qualities;
    var from = list[p.engine.current()] || list[startQuality(list, p.opened)];
    var to = list[index >= 0 ? index : startQuality(list, -1)];
    var keep = choice === undefined ? p.source.quality : choice;
    if (p.engineName === 'mse' && from && to && !takesCodec(from.codecs, to.codecs)) {
        restartAt(p, index, to, keep, why, known);
        return true;
    }
    p.restarting = null;
    p.opened = index;
    p.source.quality = keep;
    p.engine.setQuality(index);
    return false;
}

/** The stream starts again at quality index (to: the quality that is) for why: its media playlist fetched first
 * (known: fetched just now), its commercial break swapped as hls.js's loads have it, then a live stream's newest
 * segment (where hls.js's own live start lands too), both served to the new hls.js, which starts there. Meanwhile
 * the playing picture goes on: the fresh Media Source's black begins only once what it shows first is in (on the
 * TV 0.04 s for the playlist and 0.28 s for a 1080p segment that were black before). Not past RESTART_WAIT_MS for
 * the segment (it is served when it comes); with stitched segments left, hls.js's own start (they are gaps); a
 * failed fetch starts it anyway (hls.js asks again and tells). keep: the viewer's choice the source keeps */
function restartAt(p: Playback, index: number, to: Quality, keep: number, why: 'break' | 'back' | 'quality', known?: string): void {
    var source = p.source as Source;
    var run = p.run;
    var mark = p.restarting = {};
    var go = function (text: string | null, ahead?: SegmentAhead, at?: number): void {
        if (p !== now || p.restarting !== mark || p.run !== run || p.source !== source || !p.engine) {
            return;
        }
        p.restarting = null;
        if (text !== null) {
            source.level = { url: to.url, text: text, at: Date.now() };
        }
        if (ahead) {
            source.segment = ahead;
            source.liveStart = at;
        }
        source.openAt = index;
        source.quality = keep;
        startEngine(p, source, p.token);
        if (p.events.restarted) {
            p.events.restarted(why);
        }
    };
    (known !== undefined ? Promise.resolve(known) : getText(to.url, 5000)).then(function (text: string): Promise<string> | string {
        // (only a playlist with the break: the swap's other side would act on the playback the start replaces)
        var swapped = source.swap && (breakForced || hasAds(text)) ? source.swap(to.url, text) : null;
        return swapped || text;
    }).then(function (text: string) {
        var at = source.kind === 'live' && !hasAds(text) ? newestStart(text) : -1;
        var ahead = at >= 0 ? segmentAhead(to.url, text, at) : null;
        if (!ahead || !ahead.data) {
            go(text);
            return;
        }
        var got = ahead;
        var done = function (): void {
            clearTimeout(timer);
            go(text, got, at);
        };
        var timer = setTimeout(done, RESTART_WAIT_MS);
        ahead.data.then(done, done);
    }, function () {
        go(null);
    });
}

/** Keeps p's spare as its media playlists come (every 2 s while live plays): asked SPARE_FIRST_MS after the engine
 * started (the first type of SPARE_ORDER that is not p's), then again every SPARE_MS (its addresses carry a token
 * that runs out) */
function keepSpare(p: Playback): void {
    var t = Date.now();
    if (t - p.spareAt < (p.look.spare ? SPARE_MS : SPARE_FIRST_MS)) {
        return;
    }
    p.spareAt = t;
    var type = SPARE_ORDER[0] === p.playingType ? SPARE_ORDER[1] : SPARE_ORDER[0];
    var way = p.look.spare ? p.look.spare.way : { type: PLAYER_TYPES[type], platform: p.usher === 'v2' ? 'web' : '', usher: p.usher };
    wayTokens(p.target.id, [way], p.withAccount).then(function (tk) {
        var token = tk[0];
        if (!token) {
            return undefined;
        }
        var url = masterUrl('live', p.target.id, token);
        return getText(url, 10000).then(function (master) {
            if (p === now) {
                p.look.spare = { way: way, qualities: parseQualities(master, url).filter(mediaSourcePlays) };
            }
        });
    }).then(null, noop);
}

/** A past broadcast's media playlists on the Media Source engine: one date tag, an end while it records, and cut to
 * a window: around at (where this start begins) when the first one comes, then as p's window has moved on */
function vodFilter(p: Playback, at: number): (text: string) => string {
    return function (text: string): string {
        var r = pastBroadcast(text);
        p.recording = r.recording;
        p.cutting = false;
        var w = p.window;
        var want = w ? w.want : windowAt(r.text, at);
        if (!want) {
            return r.text;
        }
        var cut = cutWindow(r.text, want);
        p.window = { want: want, from: cut.from, to: cut.to, end: cut.end };
        return cut.text;
    };
}

/** Playback at at nears the end of p's window: it moves on, and the engine hands hls.js the grown playlist. Only
 * within what hls.js has: right after a start the video may still say where the last one stood */
function growWindow(p: Playback, at: number): void {
    var w = p.window;
    var next = w && at >= w.from && at <= w.to ? movedWindow(w.want, at, w.end) : null;
    if (w && next) {
        w.want = next;
        if (p.engine && p.engine.refresh) {
            p.engine.refresh();
        }
    }
}

/** A past broadcast goes on from at with a new window around it: its engine started again there, where the segment
 * holding at begins (the TV shows a picture once it has about 5 s from where it starts), the playlist of the quality
 * the new start plays first served as fetched before and that segment asked at once */
function rewindow(p: Playback, at: number): void {
    var source = p.source;
    var q = source ? source.qualities[startQuality(source.qualities, source.quality)] : null;
    var text = q && source && source.levels ? source.levels[q.url] : undefined;
    if (source && q && typeof text === 'string') {
        at = segmentStart(text, at);
        source.level = { url: q.url, text: text, at: Date.now() };
        source.segment = quickHere() ? segmentAhead(q.url, text, at, true, q.bandwidth) || undefined : undefined;
    }
    p.window = null;
    p.at = at;
    if (!p.shown) {
        // (a start without a picture yet starts where it was asked to)
        p.target.startAt = at;
    }
    if (source) {
        startEngine(p, source, null);
    }
}

/** Whether a seek to at leaves p's window (before it, or near or past its end), or may: the window is not cut yet,
 * and the first cut is made around where the start began (a seek past it would wait for a playlist that never
 * grows, one before it land in the gap) */
function outsideWindow(p: Playback, at: number): boolean {
    var w = p.window;
    return (p.cutting && !p.failed) || (!!w && (at < w.from || (w.to < w.end && at > w.to - REWINDOW_S)));
}

/** Starts p's engine on source. token: a new one for it, which was asked as p's player type (or way); adFree: that
 * start was seen without stitched segments (only then is its player type, and a live stream's way, remembered for the
 * run). A past broadcast or clip that showed a picture starts where the viewer was. */
function startEngine(p: Playback, source: Source, token: Token | null, adFree?: boolean): void {
    var v = videoElement();
    var engine = engineOf(p.engineName);
    if (p.engine && p.engine !== engine) {
        p.engine.stop();
    }
    if (!engine.keepsPipeline) {
        releasePipeline(v, true);
    }
    var typeChanged = !!p.source && p.target.kind !== 'clip' && (p.playingType !== p.type || p.playingWay !== p.way);
    p.preRolls = [];
    if (typeChanged) {
        // (another way's break is its own: its minute counts from its first playlist with it)
        p.breakSince = 0;
    }
    p.engine = engine;
    p.source = source;
    source.startAt = p.shown && p.target.kind !== 'live' ? p.at : p.target.startAt;
    if (!p.shown && source.kind === 'vod' && source.startAt && source.level) {
        // A past broadcast opens where the segment holding its start begins (at most 10 s before): the TV shows its
        // first picture once it has worked through about 5 s of video from there, so a start late in a segment waits
        // for all of it
        source.startAt = segmentStart(source.level.text, source.startAt);
    }
    if (token) {
        p.token = token;
        p.playingType = p.type;
        p.playingWay = p.way;
        if (adFree) {
            adFreeType = p.type;
            if (p.target.kind === 'live') {
                adFreeWay = p.way;
            }
        }
        if (token.usher === 'v2' && p.triedV2) {
            usherForRun = 'v2';
        }
    }
    if (source.kind === 'live' && p.engineName === 'mse') {
        source.filter = liveFilter(p);
        source.swap = swapper(p);
        p.spareAt = Date.now();
    } else if (source.kind === 'vod' && p.engineName === 'mse') {
        // A fresh hls.js gets a fresh window (with the gap before it)
        p.window = null;
        p.cutting = true;
        source.filter = vodFilter(p, source.startAt || 0);
        source.whole = function (): number {
            return p.window ? p.window.end : 0;
        };
        source.levels = source.levels || {};
        if (source.level) {
            // (as hls.js's first load of it keeps it: a seek before that starts again with it, nothing fetched)
            source.levels[source.level.url] = source.level.text;
        }
    } else {
        // (a source an engine of the other kind had: the TV's own player after a failed worker gets the stream whole)
        p.window = null;
        p.cutting = false;
        source.filter = source.whole = source.swap = source.levels = undefined;
    }
    p.opened = source.openAt !== undefined ? source.openAt : source.quality;
    var run = ++p.run;
    clearTimeout(p.adTimer);
    p.adTimer = 0;
    if (p.events.qualities) {
        p.events.qualities(source.qualities, source.quality, -1);
    }
    engine.start(source, engineEvents(p, run), p.paused || p.held);
    if (typeChanged && p.events.playerTypeChanged) {
        p.events.playerTypeChanged(typeName(p.way, p.type));
    }
}

function engineEvents(p: Playback, run: number): EngineEvents {
    var mine = function (): boolean {
        return p === now && run === p.run;
    };
    return {
        playing: function () {
            if (!mine()) {
                return;
            }
            var t = Date.now();
            if (!p.shown) {
                p.shown = true;
                noteZap(p.target.id, t - p.startedAt);
            }
            // A stopped engine hid its last picture: shown again with this one
            showVideo(videoElement());
            if (!p.movingSince) {
                p.movingSince = t;
            }
            watchAds(p);
            if (p.events.playing) {
                p.events.playing();
            }
        },
        quality: function (index: number) {
            if (!mine() || !p.source) {
                return;
            }
            var q = p.source.qualities[index];
            if (p.highDown && q && !q.high && p.engine) {
                // Stepped down from a 1440p: Auto again, among H.264's qualities (hls.js's Auto stays in one codec)
                p.highDown = false;
                p.engine.setQuality(-1);
            }
            if (p.events.qualities) {
                p.events.qualities(p.source.qualities, p.source.quality, index);
            }
        },
        stalled: function (action: string) {
            if (!mine()) {
                return;
            }
            if (!action) {
                highStepDown(p);
            }
            if (action) {
                noteStall(p.target.id, action);
            } else if (p.standing) {
                tellLine(p);
            } else {
                lookAtLine(p, 0);
            }
            if (p.events.stalled) {
                p.events.stalled(action);
            }
        },
        failed: function (failure: Failure) {
            if (mine()) {
                failed(p, { failure: failure });
            }
        },
        lost: function () {
            if (mine()) {
                lookAtLine(p, 0);
            }
        }
    };
}

/** The picture stands, or a request for it got no answer: the line is probed (ms later; a stall the picture has left
 * by then asks nothing) and, with no answer, p stands for it */
function lookAtLine(p: Playback, ms: number): void {
    if (p.standing || p.lookTimer || p.paused || p.held) {
        return;
    }
    var run = p.run;
    var mine = function (): boolean {
        return p === now && run === p.run;
    };
    p.lookTimer = setTimeout(function () {
        p.lookTimer = 0;
        var v = videoElement();
        if (!mine() || p.standing || (ms && (v.seeking || !dry(v)))) {
            return;
        }
        var tell = setTimeout(function () {
            if (mine() && dry(v)) {
                tellLine(p);
            }
        }, TELL_MS);
        probe().then(function (answered) {
            clearTimeout(tell);
            if (!mine()) {
                return;
            }
            if (!answered) {
                standForLine(p, null);
            } else if (!p.standing) {
                // (told for a slow answer: told again at the next drop)
                p.toldLine = false;
            }
        });
    }, ms) as unknown as number;
}

/** p stands for the line: its engine asks nothing more (what is buffered still plays) and the line is watched for its
 * return (onLineBack goes on with it); f: the failure to try again then (the engine stopped) */
function standForLine(p: Playback, f: Failure | null): void {
    p.lineFailure = f;
    if (p.standing) {
        return;
    }
    p.standing = true;
    noteStall(p.target.id, 'stands for the line');
    if (p.engine && p.engine.wait) {
        p.engine.wait(true);
    }
    watchLine(p);
    if (f || dry(videoElement())) {
        tellLine(p);
    }
}

/** The line is watched while p stands for it, and only while it plays: paused or held, nobody waits on it (resuming
 * watches again, and the first answer goes on) */
function watchLine(p: Playback): void {
    awaitLine(p.standing && !p.paused && !p.held);
}

/** The viewer is told the picture stands for the line, once a drop (what is still buffered plays first) */
function tellLine(p: Playback): void {
    if (!p.toldLine) {
        p.toldLine = true;
        if (p.events.lineDown) {
            p.events.lineDown();
        }
    }
}

/** The line answers again: what stands for it goes on at once, in place (its engine loads from where the video
 * stands), or a failure it stopped for is tried again outside the retry budget */
onLineBack(function () {
    var p = now;
    if (!p || !p.standing) {
        return;
    }
    var f = p.lineFailure;
    p.standing = false;
    p.toldLine = false;
    p.lineFailure = null;
    noteStall(p.target.id, 'the line is back');
    if (f) {
        p.retries = 0;
        retry(p, f, 0);
    } else if (p.engine && p.engine.wait) {
        p.engine.wait(false);
    }
});

/** A live stream on the TV's own player: its playlist looked at for stitched segments every AD_CHECK_MS from the
 * first picture on (the start was checked already), not while paused or in the background */
function watchAds(p: Playback): void {
    if (p.adTimer || p.engineName !== 'native' || p.target.kind !== 'live' || p.type >= PLAYER_TYPES.length - 1) {
        return;
    }
    var run = p.run;
    var mine = function (): boolean {
        return p === now && run === p.run;
    };
    var check = function (): void {
        var q = p.source && p.engine ? p.source.qualities[p.engine.current()] : null;
        if (!mine()) {
            return;
        }
        if (!q || videoElement().paused || document.hidden) {
            p.adTimer = setTimeout(check, AD_CHECK_MS) as unknown as number;
            return;
        }
        getText(q.url, 10000).then(function (text) {
            if (!mine()) {
                return;
            }
            if (hasAds(text)) {
                adsShowedUp(p);
            } else {
                p.adTimer = setTimeout(check, AD_CHECK_MS) as unknown as number;
            }
        }, function () {
            if (mine()) {
                p.adTimer = setTimeout(check, AD_CHECK_MS) as unknown as number;
            }
        });
    };
    p.adTimer = setTimeout(check, AD_CHECK_MS) as unknown as number;
}

function failure(kind: FailureKind, detail: string): Failure {
    return { kind: kind, detail: detail };
}

/** What a failed resolve means */
function outcome(p: Playback, e: unknown): Outcome {
    var o = classify(p, e);
    o.resolve = true;
    return o;
}

function classify(p: Playback, e: unknown): Outcome {
    var g = e as GqlError;
    if (g && g.errors && g.kind) {
        var detail = 'gql: ' + g.errors.join('; ');
        // auth: the account's token was refused and dropped (api/gql.ts), so the next ask goes as a guest
        return g.kind === 'network' ? { failure: failure('network', detail) } :
            g.kind === 'auth' ? { failure: failure('auth', detail), next: 'guest' } :
            g.kind === 'notfound' ? { failure: failure('offline', detail) } :
            { failure: failure('stream', detail), next: 'type' };
    }
    var u = e as UsherError;
    if (u && typeof u.usherStatus === 'number') {
        var s = u.usherStatus;
        var said = 'usher ' + p.usher + ' ' + s;
        if (s === 404) {
            return { failure: failure('offline', said) };
        }
        if (s === 403 && SUB_ONLY[u.code] === true) {
            // A subscriber's account may watch it
            return { failure: failure('subonly', said + ' ' + u.code), next: accountMay(p) ? 'account' : undefined };
        }
        if (s === 403 && u.explained) {
            return { failure: failure('forbidden', said), next: accountMay(p) ? 'account' : undefined };
        }
        if (s === 0 || s >= 500) {
            return { failure: failure('network', said) };
        }
        // v2 only when no version was chosen in Settings
        return { failure: failure('stream', said), next: p.usher === 'v1' && !p.triedV2 && !usherPref() ? 'v2' : 'type' };
    }
    var r = e as TokenRefusal;
    if (r && (r.kind === 'offline' || r.kind === 'forbidden')) {
        return { failure: failure(r.kind, r.detail), next: r.kind === 'forbidden' && accountMay(p) ? 'account' : undefined };
    }
    return { failure: failure('stream', e instanceof Error ? e.message : String(e)) };
}

/** Whether a refusal of the guest's token may be asked again with the account (signed in, not tried yet) */
function accountMay(p: Playback): boolean {
    return !p.withAccount && signedIn();
}

/** The policy for a failure: the next step it names, for a missing worker the TV's own player (a past broadcast) or
 * not playable here (live), a retry for network and media failures while the episode's budget lasts; else it is
 * told */
function failed(p: Playback, o: Outcome): void {
    var f = o.failure;
    if (o.resolve && p.way && p.way !== p.playingWay && f.kind !== 'network' && f.kind !== 'auth') {
        // Twitch refused the PlayStation app's way (anything but the line or the account's token: the player type may
        // still play): the run forgets it; the next player type when it was asked for its type's pre-roll, else (the
        // run's first way) the type itself, which also plays the last type's pre-roll
        adFreeWay = null;
        var afterPreRoll = p.triedWay;
        p.way = null;
        p.triedWay = true;
        if (!(afterPreRoll && nextType(p))) {
            startStream(p);
        }
        return;
    }
    if (o.next === 'type' && nextType(p)) {
        return;
    }
    if (o.next === 'v2') {
        p.triedV2 = true;
        p.usher = 'v2';
        // (the PlayStation app's way is asked through v1 only)
        p.way = null;
        startStream(p);
        return;
    }
    if (o.next === 'guest' && !p.triedGuest) {
        p.triedGuest = true;
        restart(p);
        return;
    }
    if (o.next === 'account' && !p.withAccount) {
        p.withAccount = true;
        startStream(p);
        return;
    }
    if (o.resolve && p.shown && p.engine && (p.playingType !== p.type || p.playingWay !== p.way)) {
        // Moving on cannot be done: what plays goes on (the Media Source engine leaves the stitched segments out)
        p.type = p.playingType;
        p.way = p.playingWay;
        return;
    }
    if (f.kind === 'worker' && p.engineName === 'mse') {
        workerBroken = true;
        if (engineFor(p.target.kind) !== 'native') {
            // Live: not on the TV's own player, where it would freeze on its first picture
            f = failure('stream', f.detail);
        } else {
            p.engineName = 'native';
            if (p.source) {
                // The stream is resolved already: no new token
                startEngine(p, p.source, p.token);
            } else {
                restart(p);
            }
            return;
        }
    }
    if (f.kind === 'network' && !o.lineAnswers) {
        // The line down: no try uses up the budget, nothing is asked until it is back
        var run = p.run;
        var resolving = p.resolving;
        probe().then(function (answered) {
            if (p !== now || run !== p.run || resolving !== p.resolving) {
                return;
            }
            if (answered) {
                failed(p, { failure: f, lineAnswers: true });
            } else {
                standForLine(p, f);
            }
        });
        return;
    }
    if (o.resolve && p.preRolls.length) {
        // The start's ways asked before had a pre-roll of their own: one of them plays rather than nothing
        playFirstToEnd(p, p.preRolls);
        return;
    }
    // (a pre-roll left behind by this start is not a later one's)
    p.skippedAtStart = false;
    if ((f.kind === 'network' || f.kind === 'media') && retry(p, f)) {
        return;
    }
    p.failed = f.kind;
    if (p.events.failed) {
        p.events.failed(f);
    }
}

/** Tries again after a network or media failure, while the episode's budget lasts (after ms: none, the retry's
 * number times RETRY_MS) */
function retry(p: Playback, f: Failure, ms?: number): boolean {
    var t = Date.now();
    if (p.movingSince && t - p.movingSince >= EPISODE_MS) {
        p.retries = 0;
    }
    p.movingSince = 0;
    if (p.retries >= RETRIES) {
        return false;
    }
    p.retries++;
    noteStall(p.target.id, 'retry after ' + f.kind + ': ' + f.detail);
    var attempt = ++p.resolving;
    p.retryTimer = setTimeout(function () {
        if (stale(p, attempt)) {
            return;
        }
        if (f.kind === 'media' && p.source) {
            // The same source on a fresh pipeline (a failed engine keeps none)
            startEngine(p, p.source, p.token);
        } else {
            // A lost stream (an expired session, a dropped line): resolved again
            p.files = null;
            restart(p);
        }
    }, ms === undefined ? RETRY_MS * p.retries : ms) as unknown as number;
    return true;
}

/** Whether a picture plays in sight: a playback runs at its place, not held under another screen, moving, the app in
 * front (the screensaver and watch time ask; the video is not made for it) */
export function pictureRuns(): boolean {
    var v = video;
    return !!v && !!placed && !!now && !now.held && !v.paused && !v.ended && !v.error && v.readyState > 2 && !document.hidden;
}

/** How far the live stream that plays is behind (the test hook), or null */
/** The past broadcast's window in hls.js (the test hook): where the cut it has begins and ends, and the broadcast's
 * end; null: it has all of it */
export function vodWindow(): { from: number; to: number; end: number } | null {
    var w = now && now.window;
    return w ? { from: w.from, to: w.to, end: w.end } : null;
}

export function liveDelay(): Delay | null {
    return now && now.engine && now.engine.liveDelay ? now.engine.liveDelay() : null;
}

/** Whether what plays was started, or last claimed, with these events: a screen stops the playback only while it
 * still owns it (the screen shown after it may have claimed it) */
export function owns(events: SessionEvents): boolean {
    return !!now && now.events === events;
}

/** A screen goes out of sight: its place for the video goes at once (the screen shown next places its own); the
 * playback it owns, unless a play() of the same target claims it before this navigation is done, pauses (its screen
 * stops it when it goes) */
export function leave(events: SessionEvents): void {
    placeVideo(null);
    var p = now;
    if (!p || p.events !== events) {
        return;
    }
    var left = p;
    left.left = true;
    Promise.resolve().then(function () {
        if (left === now && left.left) {
            hold(left);
        }
    });
}

/** Paused without the viewer's pause (that one stays as it was) and out of sight until a claim: the box the screen
 * shown next placed is for what that screen plays itself */
function hold(p: Playback): void {
    if (p.held) {
        return;
    }
    p.held = true;
    watchLine(p);
    drawVideo();
    videoElement().pause();
    if (p.engine) {
        p.engine.paused(true);
    }
}

/** The video plays, unless p's engine plays it itself later: none started yet (the stream is still resolved; the
 * video still has the last one), or it still stands in the last stream */
function playOn(p: Playback): void {
    if (p.engine && (!p.engine.mayPlay || p.engine.mayPlay())) {
        playVideo(videoElement());
    }
}

/** Claimed again: plays on unless the viewer paused */
function unhold(p: Playback): void {
    if (!p.held) {
        return;
    }
    p.held = false;
    watchLine(p);
    if (!p.paused) {
        playOn(p);
        if (p.engine) {
            p.engine.paused(false);
        }
    }
}

/** The app hidden: what plays lets its pipeline go; shown again, the same playback starts again where it was (one
 * left by its screen waits for that screen's next play()) */
function visibilityChanged(): void {
    var p = now;
    if (document.hidden) {
        if (p) {
            if (p.events.background) {
                p.events.background();
            }
            var at = p.shown && p.target.kind !== 'live' ? p.at : p.target.startAt;
            var kept = !p.failed && !p.left && !p.ahead ? { target: { kind: p.target.kind, id: p.target.id, startAt: at, files: p.files || undefined },
                events: p.events, options: p.options, paused: p.paused } : null;
            release();
            parked = kept;
        }
        return;
    }
    var k = parked;
    parked = null;
    if (k && !now) {
        play(k.target, k.events, k.options);
        if (k.paused) {
            pause();
        }
    }
}

/** The video's place on the screen (a box, or null: none); the screen in sight sets it, and leave() takes it away */
export function placeVideo(box: Box | null): void {
    var was = placed;
    if (box && was ? box.left === was.left && box.top === was.top && box.width === was.width && box.height === was.height : box === was) {
        return;
    }
    placed = box;
    writePlace(box);
    drawVideo();
}

function writePlace(box: Box | null): void {
    var s = videoElement().style;
    s.left = box ? box.left + 'px' : '';
    s.top = box ? box.top + 'px' : '';
    s.width = box ? box.width + 'px' : '';
    s.height = box ? box.height + 'px' : '';
}

/** The video shows at its place while a playback runs there that its screen has not left (else the stylesheet hides
 * it: no picture of a stopped or held playback under another screen) */
function drawVideo(): void {
    videoElement().style.visibility = placed && now && !now.held ? 'visible' : '';
}

/** Stops what plays (a Media Source engine keeps its pipeline for the next start); the video hides */
export function stop(): void {
    var p = now;
    now = null;
    parked = null;
    if (p) {
        clearTimeout(p.adTimer);
        clearTimeout(p.retryTimer);
        clearTimeout(p.keptTimer);
        clearTimeout(p.lookTimer);
        awaitLine(false);
        if (p.engine) {
            p.engine.stop();
        }
        drawVideo();
    }
}

/** Its player closes (Back): a past broadcast that has shown its picture is kept KEPT_MS, paused and out of sight,
 * instead of stopped. Its player opened again claims it (play), and it plays on where it stood, nothing loaded
 * anew. It goes when its time is up, when anything else plays, when focus rests on another tile (ready) and when
 * the app hides. Not a live stream (it would come back that far behind) nor a clip; those stop. */
export function keep(events: SessionEvents): void {
    var p = now;
    if (!p || p.events !== events) {
        return;
    }
    if (p.target.kind !== 'vod' || p.failed || !p.shown) {
        stop();
        return;
    }
    var kept = p;
    // (its screen is gone: it hears no more of it)
    kept.events = {};
    kept.left = true;
    kept.kept = true;
    hold(kept);
    clearTimeout(kept.keptTimer);
    kept.keptTimer = setTimeout(function () {
        if (kept === now && kept.kept) {
            stop();
        }
    }, KEPT_MS) as unknown as number;
}

/** Stops and lets the video and the kept pipeline go (the app going to the background); the video stays where its
 * screen placed it */
export function release(): void {
    stop();
    var v = videoElement();
    // One unload for both
    releasePipeline(v, true);
    showVideo(v);
    releaseVideo(v);
    writePlace(placed);
}

/** For this playback: an index in its qualities, -1 for Auto; also remembered unless it plays with remember: false */
export function setQuality(index: number): void {
    var p = now;
    if (!p || !p.source) {
        return;
    }
    var q = p.source.qualities[index] || null;
    p.source.quality = q ? index : -1;
    // (the viewer's choice holds also through a break that lowered it)
    p.lowered = null;
    p.highLowered = null;
    p.highDown = false;
    if (p.options.remember !== false) {
        rememberQuality(q);
    }
    if (p.engine) {
        toQuality(p, p.source.quality, undefined, 'quality');
    }
    if (p.events.qualities) {
        p.events.qualities(p.source.qualities, p.source.quality, p.engine ? p.engine.current() : -1);
    }
}

/** Past broadcasts and clips */
export function seek(seconds: number): void {
    var p = now;
    if (p && p.target.kind !== 'live') {
        var at = Math.max(0, seconds);
        if (outsideWindow(p, at)) {
            rewindow(p, at);
            return;
        }
        if (!p.engine) {
            // Still resolved: the start goes there. The video is not touched: it still stands in the last stream (a
            // kept pipeline's), and a seek there to where nothing comes would be left waiting for the next start
            p.at = at;
            if (!p.shown) {
                p.target.startAt = at;
            }
        } else if (p.engine.seek) {
            p.at = p.engine.seek(at);
        } else {
            p.at = at;
            videoElement().currentTime = at;
        }
    }
}

/** Also while the stream is resolved or started again: the next engine start stays paused */
export function pause(): void {
    var p = now;
    if (p) {
        p.paused = true;
        watchLine(p);
        videoElement().pause();
        if (p.engine) {
            p.engine.paused(true);
        }
        if (p.events.paused) {
            p.events.paused();
        }
    }
}

export function resume(): void {
    var p = now;
    if (p) {
        p.paused = false;
        watchLine(p);
        playOn(p);
        if (p.engine) {
            p.engine.paused(false);
        }
    }
}

/** Seconds played (0 when nothing plays); until a past broadcast's or clip's first picture, where it starts (the
 * video still stands in the last stream) */
export function position(): number {
    if (!now) {
        return 0;
    }
    return now.shown || now.target.kind === 'live' ? videoElement().currentTime || 0 : now.at;
}

export function bufferedAhead(): number {
    return now ? aheadOf(videoElement()) : 0;
}

/** The whole video's seconds (past broadcasts, clips; 0 live or not known yet) */
export function duration(): number {
    if (!now || now.target.kind === 'live') {
        return 0;
    }
    // (until the first picture the video's length is the last stream's: a live preview's 40 s made a position kept
    // far into a past broadcast look like its end, and leaving forgot it)
    var d = now.engine && now.engine.length && now.engine.length() || (now.shown ? videoElement().duration : 0);
    return isFinite(d) ? d : 0;
}

export function playbackState(): PlaybackState | null {
    var p = now;
    if (!p) {
        return null;
    }
    var v = videoElement() as HTMLVideoElement & { webkitDroppedFrameCount?: number; webkitDecodedFrameCount?: number;
        getVideoPlaybackQuality?: () => { droppedVideoFrames: number; totalVideoFrames: number } };
    var q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null;
    var list = p.source ? p.source.qualities : [];
    var playing = p.engine ? list[p.engine.current()] : null;
    var stream = p.target.kind !== 'clip';
    return {
        kind: p.target.kind,
        id: p.target.id,
        engine: p.engineName,
        playerType: stream ? typeName(p.playingWay, p.playingType) : '',
        usher: stream && p.token ? p.token.usher : '',
        qualities: list.map(function (x) { return x.name; }),
        picked: p.source ? p.source.quality : -1,
        quality: playing ? playing.name : '',
        picture: v.videoWidth + 'x' + v.videoHeight,
        position: Math.round(position() * 10) / 10,
        duration: Math.round(duration()),
        bufferedAhead: Math.round(bufferedAhead() * 10) / 10,
        droppedFrames: q ? q.droppedVideoFrames : v.webkitDroppedFrameCount || 0,
        decodedFrames: q ? q.totalVideoFrames : v.webkitDecodedFrameCount || 0,
        paused: v.paused,
        adBreaks: p.adBreaks,
        swaps: p.swaps,
        high: list.filter(function (x) { return !!x.high; }).map(function (x) { return x.name; }),
        highLowered: !!p.highLowered,
        starts: p.run,
        failed: p.failed
    };
}
