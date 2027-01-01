/*
 * The part of SDP (RFC 4566, offer/answer RFC 3264) an audio phone needs: one audio stream, G.711, G.722 and
 * telephone-event (RFC 4733). The FRITZ!Box offers G.722, PCMA, PCMU, 16 kHz G.711 variants and telephone-event and
 * answers an offer with PCMA (stage 0).
 */

export type CodecName = 'PCMA' | 'PCMU' | 'G722';

export const CODECS: Record<
    CodecName,
    {
        pt: number;
        rate: number;
    }
> = {
    PCMA: { pt: 8, rate: 8000 },
    PCMU: { pt: 0, rate: 8000 },
    // 16 kHz audio, but the clock in SDP and RTP is 8000 (RFC 3551 4.5.2)
    G722: { pt: 9, rate: 8000 },
};

export interface MediaInfo {
    /** Connection address of the audio stream */
    address: string;
    /** RTP port, 0 = stream refused */
    port: number;
    /** Offered formats in order */
    formats: Array<{
        pt: number;
        name: string;
        rate: number;
    }>;
    /** Payload type of telephone-event, null when missing */
    telephoneEvent: number | null;
    /** sendrecv, sendonly, recvonly or inactive */
    direction: string;
    /** Packet time in ms */
    ptime: number;
    /** Transport of the stream: RTP/AVP, or RTP/SAVP with SRTP */
    proto: string;
    /** Values of the a=crypto lines (SDES keys for SRTP) */
    crypto: string[];
}

export interface Codec {
    name: CodecName;
    pt: number;
}

/**
 * Builds an offer or an answer.
 */
export function buildSdp(o: {
    address: string;
    port: number;
    codecs: CodecName[];
    telephoneEvent?: number | null;
    sessionId?: number;
    version?: number;
    direction?: string;
    /** a=crypto value: the stream is SRTP (RTP/SAVP) with this key */
    crypto?: string;
    /** Transport in the m line; default RTP/SAVP with a key, RTP/AVP without */
    proto?: string;
}): string {
    const id = o.sessionId || Math.floor(Date.now() / 1000);
    const pts = o.codecs.map(c => CODECS[c].pt);
    const event = o.telephoneEvent ?? null;
    const lines = [
        'v=0',
        `o=iobroker ${id} ${o.version || id} IN IP4 ${o.address}`,
        's=ioBroker',
        `c=IN IP4 ${o.address}`,
        't=0 0',
        `m=audio ${o.port} ${o.proto || (o.crypto ? 'RTP/SAVP' : 'RTP/AVP')} ${[...pts, ...(event !== null ? [event] : [])].join(' ')}`,
    ];
    for (const c of o.codecs) {
        lines.push(`a=rtpmap:${CODECS[c].pt} ${c}/${CODECS[c].rate}`);
    }
    if (event !== null) {
        lines.push(`a=rtpmap:${event} telephone-event/8000`, `a=fmtp:${event} 0-15`);
    }
    if (o.crypto) {
        lines.push(`a=crypto:${o.crypto}`);
    }
    lines.push('a=ptime:20', `a=${o.direction || 'sendrecv'}`);
    return `${lines.join('\r\n')}\r\n`;
}

/**
 * Reads the first audio stream of an SDP; null when there is none.
 */
export function parseSdp(sdp: string): MediaInfo | null {
    let sessionAddress = '';
    let sessionDirection = 'sendrecv';
    let media: MediaInfo | null = null;
    const rtpmap: Record<number, { name: string; rate: number }> = {};
    let inAudio = false;
    let seenAudio = false;
    for (const raw of String(sdp || '').split(/\r?\n/)) {
        const line = raw.trim();
        const type = line[0];
        const value = line.slice(2);
        if (type === 'm') {
            if (seenAudio) {
                inAudio = false;
                continue;
            }
            const m = /^audio\s+(\d+)\s+(\S+)\s*(.*)$/.exec(value);
            inAudio = !!m;
            if (m) {
                seenAudio = true;
                media = {
                    address: '',
                    port: Number(m[1]),
                    formats: m[3]
                        .split(/\s+/)
                        .filter(Boolean)
                        .map(p => ({ pt: Number(p), name: '', rate: 8000 })),
                    telephoneEvent: null,
                    direction: '',
                    ptime: 20,
                    proto: m[2],
                    crypto: [],
                };
            }
        } else if (type === 'c') {
            const addr = value.split(/\s+/)[2] || '';
            if (inAudio && media) {
                media.address = addr;
            } else if (!seenAudio) {
                sessionAddress = addr;
            }
        } else if (type === 'a') {
            const dir = /^(sendrecv|sendonly|recvonly|inactive)$/.exec(value);
            if (dir) {
                if (inAudio && media) {
                    media.direction = dir[1];
                } else if (!seenAudio) {
                    sessionDirection = dir[1];
                }
            }
            if (!inAudio || !media) {
                continue;
            }
            const map = /^rtpmap:(\d+)\s+([^/\s]+)\/(\d+)/.exec(value);
            if (map) {
                rtpmap[Number(map[1])] = { name: map[2], rate: Number(map[3]) };
            }
            if (value.startsWith('crypto:')) {
                media.crypto.push(value.slice(7));
            }
            const pt = /^ptime:(\d+)/.exec(value);
            if (pt) {
                media.ptime = Number(pt[1]);
            }
        }
    }
    if (!media) {
        return null;
    }
    const m: MediaInfo = media;
    m.address = m.address || sessionAddress;
    m.direction = m.direction || sessionDirection;
    for (const f of m.formats) {
        const known = rtpmap[f.pt];
        if (known) {
            f.name = known.name;
            f.rate = known.rate;
        } else if (f.pt === 0) {
            f.name = 'PCMU'; // static payload types (RFC 3551)
        } else if (f.pt === 8) {
            f.name = 'PCMA';
        } else if (f.pt === 9) {
            f.name = 'G722';
        }
        if (/^telephone-event$/i.test(f.name) && f.rate === 8000 && m.telephoneEvent === null) {
            m.telephoneEvent = f.pt;
        }
    }
    return m;
}

/**
 * The codec to use: the first of the remote list we support.
 */
export function pickCodec(remote: MediaInfo, ours: CodecName[]): Codec | null {
    for (const f of remote.formats) {
        const name = f.name.toUpperCase() as CodecName;
        if (ours.includes(name) && f.rate === 8000) {
            return { name, pt: f.pt };
        }
    }
    return null;
}

/**
 * The codecs of an answer: the chosen one first (the other side sends with it), then ours that were offered too.
 */
export function answerCodecs(remote: MediaInfo, ours: CodecName[], chosen: CodecName): CodecName[] {
    const offered = new Set(remote.formats.filter(f => f.rate === 8000).map(f => f.name.toUpperCase()));
    return [chosen, ...ours.filter(c => c !== chosen && offered.has(c))];
}
