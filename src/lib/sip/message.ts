/*
 * SIP messages (RFC 3261, section 7): parse a datagram into a request or a response and build one again.
 * Only what an IP phone needs: header names are kept in lower case, compact forms are expanded, every header can
 * occur several times (Via, Contact), the body is a string (SDP, dtmf-relay).
 */

import { randomBytes } from 'node:crypto';

/** Compact header names (RFC 3261, 7.3.3) */
const COMPACT: Record<string, string> = {
    v: 'via',
    f: 'from',
    t: 'to',
    i: 'call-id',
    m: 'contact',
    l: 'content-length',
    c: 'content-type',
    e: 'content-encoding',
    k: 'supported',
    s: 'subject',
};

/** Spelling of header names when a message is built */
const CANONICAL: Record<string, string> = {
    via: 'Via',
    from: 'From',
    to: 'To',
    'call-id': 'Call-ID',
    cseq: 'CSeq',
    contact: 'Contact',
    'content-length': 'Content-Length',
    'content-type': 'Content-Type',
    'max-forwards': 'Max-Forwards',
    'www-authenticate': 'WWW-Authenticate',
    'proxy-authenticate': 'Proxy-Authenticate',
    authorization: 'Authorization',
    'proxy-authorization': 'Proxy-Authorization',
    'user-agent': 'User-Agent',
    'session-expires': 'Session-Expires',
    'min-se': 'Min-SE',
    'p-called-party-id': 'P-Called-Party-ID',
    'p-asserted-identity': 'P-Asserted-Identity',
    'record-route': 'Record-Route',
    route: 'Route',
    'retry-after': 'Retry-After',
};

export interface SipMessage {
    /** Request method (INVITE …); missing on a response */
    method?: string;
    /** Request URI */
    uri?: string;
    /** Response code; missing on a request */
    status?: number;
    /** Response reason phrase */
    reason?: string;
    /** Header values by lower-case name */
    headers: Record<string, string[]>;
    /** Message body */
    body: string;
}

export type HeaderList = Array<[string, string]>;

export interface BuildSpec {
    method?: string;
    uri?: string;
    status?: number;
    reason?: string;
    headers: HeaderList;
    body?: string;
}

function headerKey(name: string): string {
    const n = name.trim().toLowerCase();
    return COMPACT[n] || n;
}

function headerName(name: string): string {
    return CANONICAL[name] || name.replace(/(^|-)([a-z])/g, (_m, dash: string, ch: string) => dash + ch.toUpperCase());
}

/**
 * Splits a header value at commas that are not inside quotes or angle brackets.
 */
export function splitList(value: string): string[] {
    const out: string[] = [];
    let depth = 0;
    let quoted = false;
    let start = 0;
    for (let i = 0; i < value.length; i++) {
        const ch = value[i];
        if (ch === '"' && value[i - 1] !== '\\') {
            quoted = !quoted;
        } else if (!quoted && ch === '<') {
            depth++;
        } else if (!quoted && ch === '>') {
            depth = Math.max(0, depth - 1);
        } else if (!quoted && depth === 0 && ch === ',') {
            out.push(value.slice(start, i).trim());
            start = i + 1;
        }
    }
    out.push(value.slice(start).trim());
    return out.filter(Boolean);
}

/**
 * Parses one SIP message. Returns null for anything that is not one (a keepalive, garbage).
 */
export function parse(data: string | Buffer): SipMessage | null {
    const text = String(data);
    const split = text.indexOf('\r\n\r\n');
    const head = split < 0 ? text : text.slice(0, split);
    let body = split < 0 ? '' : text.slice(split + 4);
    const lines = head.split(/\r?\n/);
    while (lines.length && lines[0] === '') {
        lines.shift();
    }
    if (!lines.length) {
        return null;
    }
    const msg: SipMessage = { headers: {}, body: '' };
    const firstLine = lines[0];
    let m = /^SIP\/2\.0\s+(\d{3})\s*(.*)$/i.exec(firstLine);
    if (m) {
        msg.status = Number(m[1]);
        msg.reason = m[2];
    } else {
        m = /^([A-Z]+)\s+(\S+)\s+SIP\/2\.0$/i.exec(firstLine);
        if (!m) {
            return null;
        }
        msg.method = m[1].toUpperCase();
        msg.uri = m[2];
    }
    const unfolded: string[] = [];
    for (const line of lines.slice(1)) {
        if (/^[ \t]/.test(line) && unfolded.length) {
            unfolded[unfolded.length - 1] += ` ${line.trim()}`;
        } else if (line) {
            unfolded.push(line);
        }
    }
    for (const line of unfolded) {
        const i = line.indexOf(':');
        if (i <= 0) {
            continue;
        }
        const key = headerKey(line.slice(0, i));
        const value = line.slice(i + 1).trim();
        // Via and Contact may carry several values separated by commas (not inside <> or "")
        const values = key === 'via' || key === 'contact' ? splitList(value) : [value];
        (msg.headers[key] ||= []).push(...values);
    }
    const length = Number(msg.headers['content-length']?.[0]);
    if (Number.isFinite(length) && length >= 0) {
        body = Buffer.from(body).subarray(0, length).toString();
    }
    msg.body = body;
    return msg;
}

/**
 * Builds a request or a response. Content-Length is always set from the body.
 */
export function build(m: BuildSpec): string {
    const body = m.body || '';
    const firstLine = m.method ? `${m.method} ${m.uri} SIP/2.0` : `SIP/2.0 ${m.status} ${m.reason || ''}`.trimEnd();
    const lines = [firstLine];
    for (const [name, value] of m.headers) {
        if (name.toLowerCase() !== 'content-length') {
            lines.push(`${headerName(name.toLowerCase())}: ${value}`);
        }
    }
    lines.push(`Content-Length: ${Buffer.byteLength(body)}`);
    return `${lines.join('\r\n')}\r\n\r\n${body}`;
}

/**
 * The first value of a header ('' when missing).
 */
export function first(msg: SipMessage, name: string): string {
    return msg.headers[name]?.[0] || '';
}

/**
 * A parameter of a header value (`;tag=…`, `;branch=…`, `;received=…`), case-insensitive: '' for a flag without a
 * value, undefined when missing.
 */
export function param(value: string, name: string): string | undefined {
    // parameters after the closing > of a name-addr, or after the URI of a plain value
    const tail = value.includes('>') ? value.slice(value.lastIndexOf('>') + 1) : value;
    for (const part of tail.split(';').slice(1)) {
        const [k, ...v] = part.split('=');
        if (k.trim().toLowerCase() === name.toLowerCase()) {
            return v.join('=').trim();
        }
    }
    return undefined;
}

/**
 * The URI of a name-addr or addr-spec (`"Name" <sip:x@y>;tag=1` → `sip:x@y`).
 */
export function uriOf(value: string): string {
    const m = /<([^>]*)>/.exec(value);
    return (m ? m[1] : value.split(';')[0]).trim();
}

/**
 * The display name of a From/To value (`"Wohnen OG 2" <sip:**611@fritz.box>` → `Wohnen OG 2`).
 */
export function displayName(value: string): string {
    const quoted = /^\s*"((?:[^"\\]|\\.)*)"/.exec(value);
    if (quoted) {
        return quoted[1].replace(/\\(.)/g, '$1');
    }
    const bare = /^\s*([^<"]+?)\s*</.exec(value);
    return bare ? bare[1].trim() : '';
}

/**
 * The user part of a SIP URI (`sip:**611@fritz.box` → `**611`).
 */
export function userOf(uri: string): string {
    const m = /^sips?:([^@;>]+)@/i.exec(uri.trim());
    return m ? decodeURIComponent(m[1]) : '';
}

/**
 * Host and port of a SIP URI; port 5060 when none is given.
 */
export function hostOf(uri: string): { host: string; port: number } {
    const m = /^sips?:(?:[^@]*@)?(\[[^\]]+\]|[^:;>?]+)(?::(\d+))?/i.exec(uri.trim());
    return { host: m ? m[1].replace(/^\[|\]$/g, '') : '', port: m && m[2] ? Number(m[2]) : 5060 };
}

/**
 * Random hex string.
 */
export function randomId(bytes = 8): string {
    return randomBytes(bytes).toString('hex');
}

/** A new Via branch (RFC 3261 magic cookie). */
export function newBranch(): string {
    return `z9hG4bK${randomId(8)}`;
}

/**
 * The CSeq header as number and method.
 */
export function cseqOf(msg: SipMessage): { seq: number; method: string } {
    const [seq, method] = first(msg, 'cseq').split(/\s+/);
    return { seq: Number(seq) || 0, method: (method || '').toUpperCase() };
}

/**
 * Cuts the bytes of a stream connection (TLS) into whole SIP messages by their Content-Length (RFC 3261 18.3).
 * Empty lines between the messages (the CRLF keepalive of RFC 5626) are skipped.
 *
 * @param buf - received bytes
 * @returns the whole messages and the bytes of the next, incomplete one
 */
export function splitStream(buf: Buffer): { messages: Buffer[]; rest: Buffer } {
    const messages: Buffer[] = [];
    let pos = 0;
    for (;;) {
        while (pos < buf.length && (buf[pos] === 0x0d || buf[pos] === 0x0a)) {
            pos++;
        }
        const end = buf.indexOf('\r\n\r\n', pos);
        if (end < 0) {
            break;
        }
        const head = buf.subarray(pos, end).toString();
        const m = /^(?:content-length|l)[ \t]*:[ \t]*(\d+)/im.exec(head);
        const total = end + 4 + (m ? Number(m[1]) : 0);
        if (buf.length < total) {
            break;
        }
        messages.push(buf.subarray(pos, total));
        pos = total;
    }
    return { messages, rest: buf.subarray(pos) };
}
