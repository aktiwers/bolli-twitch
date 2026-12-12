// Stitched pieces in a live media playlist. Twitch stitches segments of its own into the stream: a date range of its
// stitched class, and segments whose title is not "live" (the stream's own are titled "live"). The session's player
// types carry none; when some show up anyway the session asks the stream again as the next player type, and on the
// Media Source engine those segments meanwhile become gaps, which hls.js skips.

/** A stitched segment's title line: a title that is not "live" */
var AD_TITLE = /^#EXTINF:[^,]*,(?!live)\S/i;

/** Stitched segments marked as gaps so far (for the test hook's state) */
export var adStats = { marked: 0 };

/** Where the next stitched segment's title line ends (its line break) at or after from; -1 for none */
function nextAd(text: string, from: number): number {
    for (var at = text.indexOf('#EXTINF:', from); at >= 0; at = text.indexOf('#EXTINF:', at + 8)) {
        var end = text.indexOf('\n', at);
        if (end < 0) {
            return -1;
        }
        if (AD_TITLE.test(text.slice(at, end))) {
            return end;
        }
    }
    return -1;
}

/** Whether a live media playlist holds stitched markers */
export function hasAds(text: string): boolean {
    return text.indexOf('stitched-ad') >= 0 || nextAd(text, 0) >= 0;
}

/** The playlist with each stitched segment marked as a gap (#EXT-X-GAP before its address; the segments keep their
 * places, so the media sequence numbers of those around them stay right), and whether it held stitched markers. One
 * pass; a playlist without stitched segments comes back as it is. */
export function markAdGaps(text: string): { text: string; ads: boolean } {
    var out = '';
    var copied = 0;
    var found = text.indexOf('stitched-ad') >= 0;
    for (var end = nextAd(text, 0); end >= 0; end = nextAd(text, copied)) {
        found = true;
        // The segment's address: the next line that is neither a tag nor blank
        var line = end + 1;
        while (line < text.length && /[#\r\n]/.test(text.charAt(line))) {
            var next = text.indexOf('\n', line);
            line = next < 0 ? text.length : next + 1;
        }
        if (line >= text.length) {
            break;
        }
        out += text.slice(copied, line) + '#EXT-X-GAP\n';
        copied = line;
        adStats.marked++;
    }
    return { text: copied ? out + text.slice(copied) : text, ads: found };
}

/** Seconds of the commercial break in a live media playlist still to come after its newest segment, and which ad of
 * how many plays there; null: no break told */
export function breakLeft(text: string): { seconds: number; ad: number; ads: number } | null {
    var b = toldBreak(text);
    var edge = b ? newestEnd(text) : 0;
    if (!b || !(edge > 0)) {
        return null;
    }
    return { seconds: Math.max(0, (b.end - edge) / 1000), ad: b.ad, ads: b.ads };
}

/** When the commercial break a live media playlist tells ends, on Twitch's clock (ms; 0: none told) */
export function breakEnd(text: string): number {
    var b = toldBreak(text);
    return b ? b.end : 0;
}

/** The break a live media playlist tells: when it ends (ms), and which ad of how many its newest segments are. Twitch
 * tells each ad in a stitched date range: its start, its length, its place in the break and the break's ads and
 * length; the newest one tells the rest (the ads after it as long as the break's length shares out per ad) */
function toldBreak(text: string): { end: number; ad: number; ads: number } | null {
    var last: string | null = null;
    var lastStart = 0;
    for (var at = text.indexOf('CLASS="twitch-stitched-ad"'); at >= 0; at = text.indexOf('CLASS="twitch-stitched-ad"', at + 1)) {
        var lineStart = text.lastIndexOf('\n', at) + 1;
        var lineEnd = text.indexOf('\n', at);
        var line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
        var start = Date.parse(field(line, 'START-DATE'));
        if (start >= lastStart) {
            last = line;
            lastStart = start;
        }
    }
    if (!last) {
        return null;
    }
    var duration = parseFloat(field(last, 'DURATION')) || 0;
    var ads = parseInt(field(last, 'X-TV-TWITCH-AD-POD-LENGTH'), 10) || 1;
    var ad = (parseInt(field(last, 'X-TV-TWITCH-AD-POD-POSITION'), 10) || 0) + 1;
    var filled = parseFloat(field(last, 'X-TV-TWITCH-AD-POD-FILLED-DURATION')) || duration * ads;
    return { end: lastStart + (duration + (ads - ad) * filled / ads) * 1000, ad: ad, ads: ads };
}

/** An attribute's value in a tag line (quoted or not; '' when missing) */
function field(line: string, name: string): string {
    var m = new RegExp('[:,]' + name + '=("([^"]*)"|[^,]*)').exec(line);
    return m ? (m[2] !== undefined ? m[2] : m[1]) : '';
}

/** When the playlist's newest segment ends, as its date tags tell (ms; 0: not told) */
function newestEnd(text: string): number {
    var at = text.lastIndexOf('#EXT-X-PROGRAM-DATE-TIME:');
    if (at < 0) {
        return 0;
    }
    var lineEnd = text.indexOf('\n', at);
    var t = Date.parse(text.slice(at + 25, lineEnd < 0 ? text.length : lineEnd).trim());
    var re = /#EXTINF:([\d.]+)/g;
    re.lastIndex = at;
    for (var m = re.exec(text); m; m = re.exec(text)) {
        t += parseFloat(m[1]) * 1000;
    }
    return t;
}
