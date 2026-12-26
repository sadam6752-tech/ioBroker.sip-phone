/*
 * The SIP user agent: one UDP socket towards the registrar (the FRITZ!Box), transactions with the retransmission
 * timers of RFC 3261 (17.1), digest authentication, the registration and its refresh, and the NAT handling found in
 * stage 0: the FRITZ!Box sends an INVITE only to the address in Contact, so behind a router that translates the
 * address (UniFi in front of the FRITZ!Box) the phone registers with the address the registrar saw (Via
 * received/rport) and keeps the mapping open with a keepalive.
 *
 * SIP from any other address than the registrar is dropped without an answer. An account of an online provider has
 * its own SIP domain: the servers come from DNS SRV, SIP from each of them is accepted, and only the own binding is
 * removed (other devices of the account stay registered).
 *
 * With the transport TLS the phone keeps one encrypted connection to the server (SIP over TLS, RFC 3261 26.2):
 * requests, responses and the calls of the server travel over it, there are no retransmissions (reliable transport),
 * a lost connection is opened again and the phone registers anew.
 */

import * as dgram from 'node:dgram';
import * as net from 'node:net';
import { isIPv4 } from 'node:net';
import * as tls from 'node:tls';
import { promises as dns } from 'node:dns';
import { EventEmitter } from 'node:events';
// only for the bounded wait while the adapter stops, when its own timers are no longer available
import { setTimeout as sleep } from 'node:timers/promises';
import * as sip from './message';
import { authorize, parseChallenge } from './digest';
import type { Logger, Timers } from '../types';

export const T1 = 500;
const T2 = 4000;
export const TIMEOUT = 64 * T1; // Timer B / F: 32 s

export type UaStatus = 'stopped' | 'registering' | 'registered' | 'auth failed' | 'unreachable' | 'failed';

export interface UaOptions {
    /** Address of the registrar (IP or name); with an empty one the SIP domain is looked up (DNS SRV) */
    registrar: string;
    /** SIP domain of the account (online providers); empty = the address of the registrar, as with a FRITZ!Box */
    domain?: string;
    /** Name for the authentication when it differs from the user name */
    authUsername?: string;
    /** Its port, default 5060 (TLS: 5061) */
    registrarPort?: number;
    /** udp (default) or tls: SIP over an encrypted connection */
    transport?: 'udp' | 'tls';
    /** User name of the IP phone */
    username: string;
    /** Its password */
    password: string;
    /** Name shown on the other phones */
    displayName?: string;
    /** Own UDP port, 0 = any */
    localPort?: number;
    /** Own address; empty = the one the system uses towards the registrar */
    localAddress?: string;
    /** auto: register with the address the registrar saw */
    nat?: 'auto' | 'off';
    /** Asked registration time in seconds */
    expires?: number;
    /** Keepalive interval for the NAT mapping, 0 = off */
    keepaliveSec?: number;
    /** User-Agent header */
    userAgent?: string;
    /** Timer functions (the adapter's, so they end with it) */
    timers: Timers;
    log: Logger;
}

export interface RequestSpec {
    method: string;
    uri: string;
    /** From value with tag */
    from: string;
    /** To value (with tag inside a dialog) */
    to: string;
    callId: string;
    cseq: number;
    headers?: sip.HeaderList;
    body?: string;
    /** Content-Type of the body */
    contentType?: string;
    /** Via branch (new when missing) */
    branch?: string;
}

export interface ReplyOptions {
    headers?: sip.HeaderList;
    body?: string;
    contentType?: string;
    toTag?: string;
}

/** Answers a request from the registrar */
export type Reply = (status: number, reason: string, o?: ReplyOptions) => void;

export interface StatusEvent {
    status: UaStatus;
    error: string;
    registered: boolean;
}

interface ClientTransaction {
    resolve: (res: sip.SipMessage) => void;
    reject: (e: Error) => void;
    onProvisional?: (res: sip.SipMessage) => void;
    timer: unknown;
    retransmit: unknown;
    method: string;
    text: string;
    gotProvisional: boolean;
}

const ALLOW = 'INVITE, ACK, CANCEL, BYE, OPTIONS, INFO, UPDATE, NOTIFY';

/** SIP user agent with registration, transactions and digest authentication. */
export class SipUA extends EventEmitter {
    readonly opts: Required<Omit<UaOptions, 'timers' | 'log'>>;
    private readonly timers: Timers;
    private readonly log: Logger;
    private socket: dgram.Socket | null = null;
    /** The connection with the transport TLS */
    private tlsSocket: tls.TLSSocket | null = null;
    /** Received bytes of the TLS connection not yet a whole message */
    private stream: Buffer = Buffer.alloc(0);
    /** Name in the certificate of the server (TLS) */
    private tlsServername = '';
    registrarIp = '';
    /** Port the requests go to (from DNS SRV or the settings) */
    targetPort = 5060;
    /** Addresses SIP is accepted from: the registrar, and with DNS SRV every server of the domain */
    private allowedIps = new Set<string>();
    /** When the servers were looked up last, and whether the next attempt has to look them up again */
    private lookedUpAt = 0;
    private lookupDue = false;
    /** Addresses whose SIP was ignored, logged once each */
    private readonly droppedIps = new Set<string>();
    /** Shortest registration time the registrar accepts (423 Interval Too Brief) */
    private minExpires = 0;
    localIp = '';
    localPort = 0;
    /** Address in Contact and Via: the own one, or the one the registrar saw (NAT) */
    contactHost = '';
    contactPort = 0;
    registered = false;
    status: UaStatus = 'stopped';
    lastError = '';
    grantedExpires = 0;
    registeredSince = 0;
    private readonly regCallId = `${sip.randomId(10)}@iobroker`;
    private readonly regTag = sip.randomId(6);
    private regCseq = 0;
    private stopped = true;
    /** The adapter is stopping: no more timers (they would be refused), only bounded waits */
    closing = false;
    private readonly clients = new Map<string, ClientTransaction>();
    /** Responses of server transactions, to answer a retransmitted request again */
    private readonly servers = new Map<string, { text: string; until: number }>();
    private refreshTimer: unknown = null;
    private keepaliveTimer: unknown = null;
    private retryDelay = 5000;

    constructor(opts: UaOptions) {
        super();
        const { timers, log, ...rest } = opts;
        this.opts = {
            registrarPort: 5060,
            transport: 'udp',
            domain: '',
            authUsername: '',
            displayName: '',
            localPort: 0,
            localAddress: '',
            nat: 'auto',
            expires: 300,
            keepaliveSec: 15,
            userAgent: 'ioBroker.sip-phone',
            ...rest,
        };
        this.timers = timers;
        this.log = log;
    }

    /** AOR of the phone */
    get aor(): string {
        return `sip:${this.opts.username}@${this.registrarHostForUri()}`;
    }

    /** Host part used in URIs towards the registrar: the SIP domain, or the address of the FRITZ!Box */
    registrarHostForUri(): string {
        return this.opts.domain || this.registrarIp || this.opts.registrar;
    }

    /** SIP over TLS: one connection, no retransmissions */
    get reliable(): boolean {
        return this.opts.transport === 'tls';
    }

    /** An account of an online provider (own SIP domain): its other devices keep their registrations */
    get provider(): boolean {
        return !!this.opts.domain;
    }

    /**
     * Finds the server: an IP address as given; a name through DNS SRV (_sip._udp, the servers of an online provider,
     * e.g. tel.t-online.de has no address of its own) and otherwise its address. With an empty registrar the SIP
     * domain is looked up.
     */
    async resolveTarget(): Promise<void> {
        const name = this.opts.registrar || this.opts.domain;
        const allowed = new Set<string>();
        let target = '';
        // the default port of SIP over TLS is 5061; 5060 in the settings is the default of UDP
        let port = this.reliable && this.opts.registrarPort === 5060 ? 5061 : this.opts.registrarPort;
        let servername = name;
        if (isIPv4(name)) {
            this.registrarIp = name;
            this.targetPort = port;
            this.tlsServername = '';
            this.allowedIps = new Set([name]);
            return;
        }
        let srv = await dns.resolveSrv(`${this.reliable ? '_sips._tcp' : '_sip._udp'}.${name}`).catch(() => []);
        if (this.reliable && !srv.length) {
            srv = await dns.resolveSrv(`_sip._tls.${name}`).catch(() => []);
        }
        srv.sort((a, b) => a.priority - b.priority || b.weight - a.weight);
        for (const r of srv) {
            const ips = await dns.resolve4(r.name).catch(() => [] as string[]);
            for (const ip of ips) {
                allowed.add(ip);
            }
            if (!target && ips.length) {
                target = ips[0];
                port = r.port;
                // the certificate carries the name of the server the record points to
                servername = r.name.replace(/\.$/, '');
            }
        }
        if (!target) {
            target = (await dns.lookup(name, { family: 4 })).address;
            allowed.add(target);
        }
        await this.addDomainServers(name, allowed);
        // only now: when the lookup fails the phone keeps the servers it knows
        this.registrarIp = target;
        this.targetPort = port;
        this.tlsServername = servername;
        this.allowedIps = allowed;
        this.lookedUpAt = Date.now();
        this.log.debug(
            `SIP servers of ${name}: ${[...this.allowedIps].join(', ')}, using ${this.registrarIp}:${this.targetPort}`,
        );
    }

    /**
     * Looks the servers up again before a registration: after a failed one (the provider may have moved to another
     * address), and once an hour. While the registration works its server stays, only new ones are accepted as well.
     */
    private async refreshTarget(): Promise<void> {
        const failed = this.lookupDue;
        if (isIPv4(this.opts.registrar || this.opts.domain) || (!failed && Date.now() - this.lookedUpAt < 3_600_000)) {
            return;
        }
        const before = { ip: this.registrarIp, port: this.targetPort, name: this.tlsServername };
        try {
            await this.resolveTarget();
        } catch (e) {
            this.log.debug(`SIP servers not found: ${(e as Error).message}`);
            return;
        }
        if (!failed) {
            this.registrarIp = before.ip;
            this.targetPort = before.port;
            this.tlsServername = before.name;
            this.allowedIps.add(before.ip);
        } else if (this.registrarIp !== before.ip || this.targetPort !== before.port) {
            this.log.info(
                `The SIP server moved from ${before.ip}:${before.port} to ${this.registrarIp}:${this.targetPort}`,
            );
        }
    }

    /**
     * A provider may send the ACK or BYE of a call from another server of its domain than the proxy (dus.net:
     * INVITE from proxy.dus.net, ACK from dus.net): the servers of the SIP domain (DNS SRV and its address) are
     * accepted as well.
     */
    private async addDomainServers(name: string, allowed: Set<string>): Promise<void> {
        const domain = this.opts.domain;
        if (!domain || domain === name || isIPv4(domain)) {
            return;
        }
        const srv = await dns.resolveSrv(`_sip._udp.${domain}`).catch(() => []);
        const hosts = [domain, ...srv.map(r => r.name)];
        for (const host of hosts) {
            for (const ip of await dns.resolve4(host).catch(() => [] as string[])) {
                allowed.add(ip);
            }
        }
    }

    /** From value of the phone, without tag */
    fromValue(): string {
        const name = this.opts.displayName ? `"${this.opts.displayName.replace(/"/g, '')}" ` : '';
        return `${name}<${this.aor}>`;
    }

    contactValue(): string {
        const transport = this.reliable ? ';transport=tls' : '';
        return `<sip:${this.opts.username}@${this.contactHost}:${this.contactPort}${transport}>`;
    }

    /**
     * Opens the socket and registers. Resolves when the socket is open; the registration goes on in the background
     * and is reported with the event "status".
     */
    async start(): Promise<void> {
        this.stopped = false;
        await this.resolveTarget();
        this.localIp = this.opts.localAddress || (await this.routeAddress(this.registrarIp));
        if (this.reliable) {
            this.setStatus('registering');
            this.registerLoop(true).catch((e: Error) => this.log.warn(`Registration: ${e.message}`));
            this.startKeepalive();
            return;
        }
        const sock = dgram.createSocket('udp4');
        this.socket = sock;
        try {
            await new Promise<void>((resolve, reject) => {
                sock.once('error', reject);
                sock.bind(this.opts.localPort || 0, this.localIp, () => {
                    sock.removeListener('error', reject);
                    resolve();
                });
            });
        } catch (e) {
            // port in use or address gone: close the socket, a later start makes a new one
            this.socket = null;
            sock.close();
            throw e;
        }
        sock.on('error', e => this.log.warn(`SIP socket: ${e.message}`));
        sock.on('message', (buf, rinfo) => this.onDatagram(buf, rinfo));
        this.localPort = sock.address().port;
        this.contactHost = this.localIp;
        this.contactPort = this.localPort;
        this.log.debug(`SIP socket on ${this.localIp}:${this.localPort}, registrar ${this.registrarIp}`);
        this.setStatus('registering');
        this.registerLoop(true).catch((e: Error) => this.log.warn(`Registration: ${e.message}`));
        this.startKeepalive();
    }

    /** Keeps the NAT mapping (UDP) or the connection (TLS, the CRLF ping of RFC 5626) open */
    private startKeepalive(): void {
        if (this.opts.keepaliveSec > 0) {
            this.keepaliveTimer = this.timers.setInterval(
                () => this.sendRaw('\r\n\r\n'),
                this.opts.keepaliveSec * 1000,
            );
        }
    }

    /**
     * Opens the TLS connection to the server; the certificate must match its name.
     */
    private async connectTls(): Promise<void> {
        // TCP from the own address (the one towards the server, or the one in the settings), TLS on top
        const raw = net.connect({
            host: this.registrarIp,
            port: this.targetPort,
            localAddress: this.localIp || undefined,
        });
        const sock = tls.connect({
            socket: raw,
            // the name the certificate is checked against
            host: this.tlsServername || this.registrarIp,
            servername: this.tlsServername || undefined,
            minVersion: 'TLSv1.2',
        });
        await new Promise<void>((resolve, reject) => {
            const fail = (e: Error): void => {
                sock.destroy();
                reject(e);
            };
            sock.setTimeout(10_000, () => fail(new Error('timeout: no TLS connection')));
            sock.once('error', fail);
            sock.once('secureConnect', () => {
                sock.removeListener('error', fail);
                sock.setTimeout(0);
                resolve();
            });
        });
        if (this.stopped) {
            sock.destroy();
            throw new Error('stopped');
        }
        this.tlsSocket = sock;
        this.stream = Buffer.alloc(0);
        sock.setKeepAlive(true, 30_000);
        sock.on('data', (chunk: Buffer) => this.onStream(chunk));
        sock.on('error', e => this.log.debug(`SIP TLS: ${e.message}`));
        sock.on('close', () => this.onTlsClosed(sock));
        this.localPort = sock.localPort || 0;
        this.contactHost = this.localIp;
        this.contactPort = this.localPort;
        this.log.debug(
            `SIP over TLS to ${this.tlsServername || this.registrarIp} (${this.registrarIp}:${this.targetPort}), ` +
                `${sock.getProtocol()}, local ${this.localIp}:${this.localPort}`,
        );
    }

    /** The server closed the connection or it broke: the next registration opens a new one */
    private onTlsClosed(sock: tls.TLSSocket): void {
        if (this.tlsSocket !== sock) {
            return;
        }
        this.tlsSocket = null;
        for (const [, c] of this.clients) {
            this.timers.clearTimeout(c.timer);
            this.timers.clearTimeout(c.retransmit);
            c.reject(new Error('connection closed'));
        }
        this.clients.clear();
        if (this.stopped) {
            return;
        }
        this.registered = false;
        this.lookupDue = true;
        this.log.info('The TLS connection to the SIP server was closed, connecting again');
        this.setStatus('registering', 'connection closed');
        this.timers.clearTimeout(this.refreshTimer);
        this.refreshTimer = this.timers.setTimeout(() => this.again(), 2000);
    }

    /** Bytes of the TLS connection: cuts them into SIP messages (Content-Length) */
    private onStream(chunk: Buffer): void {
        this.stream = Buffer.concat([this.stream, chunk]);
        const { messages, rest } = sip.splitStream(this.stream);
        this.stream = rest;
        if (rest.length > 256 * 1024) {
            this.log.warn('SIP TLS: message too long, connection closed');
            this.tlsSocket?.destroy();
            return;
        }
        for (const m of messages) {
            this.onMessage(m);
        }
    }

    /**
     * The local address the system uses towards an address.
     */
    routeAddress(ip: string): Promise<string> {
        return new Promise((resolve, reject) => {
            const s = dgram.createSocket('udp4');
            s.once('error', e => {
                s.close();
                reject(e);
            });
            s.connect(9, ip, () => {
                const a = s.address().address;
                s.close();
                resolve(a);
            });
        });
    }

    /**
     * Removes the registration and closes the socket.
     */
    async stop(waitMs = 2000): Promise<void> {
        if (this.stopped) {
            return;
        }
        this.stopped = true;
        this.closing = true;
        this.timers.clearTimeout(this.refreshTimer);
        this.timers.clearInterval(this.keepaliveTimer);
        this.refreshTimer = null;
        this.keepaliveTimer = null;
        if (this.registered) {
            // an online provider: only this phone signs off, its other devices stay registered
            await Promise.race([
                this.register(0, this.provider ? undefined : '*').catch(() => undefined),
                sleep(waitMs),
            ]);
        }
        this.registered = false;
        for (const [, c] of this.clients) {
            this.timers.clearTimeout(c.timer);
            this.timers.clearTimeout(c.retransmit);
            c.reject(new Error('stopped'));
        }
        this.clients.clear();
        this.socket?.close();
        this.socket = null;
        const t = this.tlsSocket;
        this.tlsSocket = null;
        t?.end();
        t?.destroy();
        this.setStatus('stopped');
    }

    private setStatus(status: UaStatus, error = ''): void {
        const changed = status !== this.status || error !== this.lastError;
        this.status = status;
        this.lastError = error;
        if (changed) {
            const ev: StatusEvent = { status, error, registered: this.registered };
            this.emit('status', ev);
        }
    }

    /**
     * Registers and keeps the registration: at the start the old bindings of the account are removed
     * (Contact: *), refreshes at 60 % of the granted time, retries with a growing delay after a failure and
     * stops for good when the registrar refuses the password.
     */
    /** The next registration attempt from a timer */
    private again(): void {
        this.registerLoop(false).catch((e: Error) => this.log.warn(`Registration: ${e.message}`));
    }

    async registerLoop(firstRun = false): Promise<void> {
        if (this.stopped) {
            return;
        }
        try {
            if (!firstRun) {
                await this.refreshTarget();
                if (this.stopped) {
                    return;
                }
            }
            if (this.reliable && !this.tlsSocket) {
                await this.connectTls();
            }
            if (firstRun && !this.provider) {
                // learns the address the registrar sees, and removes leftovers of an earlier run (FRITZ!Box: the
                // account belongs to this phone alone; at an online provider other devices use it as well)
                const res = await this.register(0, '*').catch((e: Error) => {
                    this.log.debug(`Removing old registrations: ${e.message}`);
                    return null;
                });
                if (res) {
                    this.learnAddress(res);
                }
            }
            let res = await this.register(this.opts.expires);
            if (res.status === 423) {
                // Interval Too Brief: the registrar names the shortest time (Telekom 1620 s)
                const min = Number(sip.first(res, 'min-expires'));
                if (min > 0 && min <= 86400 && min !== this.minExpires) {
                    this.minExpires = min;
                    this.log.info(`The registrar asks for a registration time of at least ${min} s`);
                    res = await this.register(this.opts.expires);
                }
            }
            if (res.status === 200 && this.learnAddress(res)) {
                // the address the registrar sees changed: register again with it
                res = await this.register(this.opts.expires);
            }
            if (this.stopped) {
                return;
            }
            if (res.status === 200) {
                this.grantedExpires = this.expiresOf(res);
                const bindings = res.headers.contact?.length ?? 0;
                if (bindings > 1) {
                    // each registration of the account gets every incoming call; several of this phone mean forks
                    this.log.debug(`The registrar lists ${bindings} registrations of this account`);
                }
                if (!this.registered) {
                    this.registeredSince = Date.now();
                }
                this.registered = true;
                this.lookupDue = false;
                this.retryDelay = 5000;
                this.setStatus('registered');
                const refresh = Math.max(20, Math.floor(this.grantedExpires * 0.6)) * 1000;
                this.refreshTimer = this.timers.setTimeout(() => this.again(), refresh);
                return;
            }
            this.registered = false;
            if (res.status === 401 || res.status === 403 || res.status === 407) {
                // a wrong password tried again and again gets the address blocked
                this.setStatus('auth failed', `${res.status} ${res.reason}`);
                this.log.error(
                    `The registrar refused the user name or password (${res.status} ${res.reason}). ` +
                        'Correct them in the settings; no further attempts until then.',
                );
                return;
            }
            throw new Error(`${res.status} ${res.reason}`);
        } catch (e) {
            if (this.stopped) {
                return;
            }
            const message = (e as Error).message;
            this.registered = false;
            this.lookupDue = true;
            if (this.tlsSocket) {
                // a dead connection would swallow the next attempt too: open a new one
                const old = this.tlsSocket;
                this.tlsSocket = null;
                old.destroy();
            }
            this.setStatus(/timeout/i.test(message) ? 'unreachable' : 'failed', message);
            this.log.warn(`Registration failed (${message}), next attempt in ${Math.round(this.retryDelay / 1000)} s`);
            this.refreshTimer = this.timers.setTimeout(() => this.again(), this.retryDelay);
            this.retryDelay = Math.min(300_000, this.retryDelay * 2);
        }
    }

    /**
     * Takes the address the registrar saw from the Via of a response (NAT mode "auto").
     *
     * @returns true when the contact address changed
     */
    learnAddress(res: sip.SipMessage): boolean {
        if (this.opts.nat !== 'auto') {
            return false;
        }
        const via = sip.first(res, 'via');
        const received = sip.param(via, 'received');
        const rport = Number(sip.param(via, 'rport'));
        const host = received || this.contactHost;
        const port = rport > 0 ? rport : this.contactPort;
        if (host !== this.contactHost || port !== this.contactPort) {
            if (host !== this.localIp || port !== this.localPort) {
                this.log.info(`The registrar sees this phone as ${host}:${port} (NAT), registering with that address`);
            }
            this.contactHost = host;
            this.contactPort = port;
            return true;
        }
        return false;
    }

    /**
     * Granted registration time in seconds from a 200 OK of a REGISTER
     */
    expiresOf(res: sip.SipMessage): number {
        for (const c of res.headers.contact || []) {
            // providers add parameters to the URI (Telekom: ;uniq=…;user=phone): user, host and port decide
            if (sip.uriOf(c).split(';')[0] === sip.uriOf(this.contactValue()).split(';')[0]) {
                const e = Number(sip.param(c, 'expires'));
                if (e > 0) {
                    return e;
                }
            }
        }
        const e = Number(sip.first(res, 'expires'));
        return e > 0 ? e : Math.max(this.opts.expires, this.minExpires);
    }

    /**
     * One REGISTER with authentication; contact '*' removes every binding.
     */
    register(expires: number, contact?: '*'): Promise<sip.SipMessage> {
        const uri = `sip:${this.registrarHostForUri()}`;
        if (expires > 0 && expires < this.minExpires) {
            expires = this.minExpires;
        }
        return this.requestWithAuth(cseq => ({
            method: 'REGISTER',
            uri,
            from: `${this.fromValue()};tag=${this.regTag}`,
            to: this.fromValue(),
            callId: this.regCallId,
            cseq,
            headers: [
                ['Contact', contact === '*' ? '*' : this.contactValue()],
                ['Expires', String(expires)],
                ['Allow', ALLOW],
            ],
        }));
    }

    /**
     * Sends a request; answers a 401/407 once with credentials. The CSeq comes from `nextCseq` or the
     * registration counter.
     */
    async requestWithAuth(
        make: (cseq: number) => RequestSpec,
        opts: {
            onProvisional?: (res: sip.SipMessage) => void;
            nextCseq?: () => number;
            onSent?: (spec: RequestSpec) => void;
        } = {},
    ): Promise<sip.SipMessage> {
        const next = opts.nextCseq || (() => ++this.regCseq);
        let spec = make(next());
        spec.branch = spec.branch || sip.newBranch();
        opts.onSent?.(spec);
        let res = await this.request(spec, opts.onProvisional);
        if (res.status === 401 || res.status === 407) {
            const ch = parseChallenge(sip.first(res, res.status === 401 ? 'www-authenticate' : 'proxy-authenticate'));
            if (!ch) {
                return res;
            }
            spec = make(next());
            const value = authorize(ch, {
                username: this.opts.authUsername || this.opts.username,
                password: this.opts.password,
                method: spec.method,
                uri: spec.uri,
            });
            spec.headers = [
                ...(spec.headers || []),
                [res.status === 401 ? 'Authorization' : 'Proxy-Authorization', value],
            ];
            spec.branch = spec.branch || sip.newBranch();
            opts.onSent?.(spec);
            res = await this.request(spec, opts.onProvisional);
        }
        return res;
    }

    buildRequest(spec: RequestSpec): string {
        const headers: sip.HeaderList = [
            [
                'Via',
                `SIP/2.0/${this.reliable ? 'TLS' : 'UDP'} ${this.contactHost}:${this.contactPort};branch=${spec.branch};rport`,
            ],
            ['Max-Forwards', '70'],
            ['From', spec.from],
            ['To', spec.to],
            ['Call-ID', spec.callId],
            ['CSeq', `${spec.cseq} ${spec.method}`],
            ['User-Agent', this.opts.userAgent],
            ...(spec.headers || []),
        ];
        if (spec.body) {
            headers.push(['Content-Type', spec.contentType || 'application/sdp']);
        }
        return sip.build({ method: spec.method, uri: spec.uri, headers, body: spec.body || '' });
    }

    /**
     * Sends a request as a client transaction; rejects with "timeout" after 32 s without a final response.
     */
    request(spec: RequestSpec, onProvisional?: (res: sip.SipMessage) => void): Promise<sip.SipMessage> {
        if (this.reliable ? !this.tlsSocket : !this.socket) {
            return Promise.reject(new Error(this.reliable ? 'no TLS connection' : 'not started'));
        }
        spec.branch = spec.branch || sip.newBranch();
        const text = this.buildRequest(spec);
        const key = `${spec.branch}|${spec.method}`;
        return new Promise((resolve, reject) => {
            const entry: ClientTransaction = {
                resolve,
                reject,
                onProvisional,
                method: spec.method,
                text,
                gotProvisional: false,
                timer: null,
                retransmit: null,
            };
            this.clients.set(key, entry);
            this.sendRaw(text);
            if (this.closing) {
                return; // one try without retransmissions; stop() waits a bounded time for the answer
            }
            let interval = T1;
            // a reliable transport (TLS) delivers the request: no retransmissions, only the timeout
            const retransmits = !this.reliable;
            const again = (): void => {
                if (!this.clients.has(key) || entry.gotProvisional) {
                    return;
                }
                this.sendRaw(text);
                interval = spec.method === 'INVITE' ? interval * 2 : Math.min(interval * 2, T2);
                entry.retransmit = this.timers.setTimeout(again, interval);
            };
            if (retransmits) {
                entry.retransmit = this.timers.setTimeout(again, interval);
            }
            entry.timer = this.timers.setTimeout(() => {
                // an INVITE that rings waits for the answer, the caller ends it with CANCEL
                if (spec.method === 'INVITE' && entry.gotProvisional) {
                    return;
                }
                this.clients.delete(key);
                this.timers.clearTimeout(entry.retransmit);
                reject(new Error(`timeout: no answer to ${spec.method}`));
            }, TIMEOUT);
        });
    }

    /**
     * Ends a pending client transaction without an answer (the INVITE after a CANCEL that got no final answer).
     */
    abandon(branch: string, method: string): void {
        const key = `${branch}|${method}`;
        const c = this.clients.get(key);
        if (c) {
            this.clients.delete(key);
            this.timers.clearTimeout(c.timer);
            this.timers.clearTimeout(c.retransmit);
            c.reject(new Error('cancelled'));
        }
    }

    /**
     * Sends a request without a transaction (ACK).
     */
    sendStateless(spec: RequestSpec): void {
        spec.branch = spec.branch || sip.newBranch();
        this.sendRaw(this.buildRequest(spec));
    }

    /**
     * A message to the registrar: a datagram, or over the TLS connection
     */
    sendRaw(text: string): void {
        if (this.reliable) {
            this.tlsSocket?.write(text);
            return;
        }
        this.socket?.send(text, this.targetPort, this.registrarIp, e => {
            if (e) {
                this.log.debug(`SIP send: ${e.message}`);
            }
        });
    }

    private onDatagram(buf: Buffer, rinfo: dgram.RemoteInfo): void {
        if (!this.allowedIps.has(rinfo.address)) {
            // only the registrar (or the servers of the SIP domain) talks to this phone
            if (!this.droppedIps.has(rinfo.address) && this.droppedIps.size < 20) {
                this.droppedIps.add(rinfo.address);
                this.log.debug(`SIP from ${rinfo.address}:${rinfo.port} ignored (not a server of the registrar)`);
            }
            return;
        }
        this.onMessage(buf);
    }

    /** A SIP message of the registrar (a datagram, or cut from the TLS connection) */
    private onMessage(buf: Buffer): void {
        const msg = sip.parse(buf);
        if (!msg) {
            return; // keepalive answer or garbage
        }
        if (msg.status) {
            this.onResponse(msg);
        } else {
            this.onRequest(msg);
        }
    }

    private onResponse(res: sip.SipMessage): void {
        const branch = sip.param(sip.first(res, 'via'), 'branch') || '';
        const { method } = sip.cseqOf(res);
        const key = `${branch}|${method}`;
        const status = res.status || 0;
        const c = this.clients.get(key);
        if (!c) {
            // a retransmitted 200 OK of an INVITE: the dialog sends its ACK again
            if (method === 'INVITE' && status >= 200 && status < 300) {
                this.emit('invite-2xx-again', res);
            }
            return;
        }
        if (status < 200) {
            c.gotProvisional = true;
            this.timers.clearTimeout(c.retransmit);
            c.onProvisional?.(res);
            return;
        }
        this.clients.delete(key);
        this.timers.clearTimeout(c.timer);
        this.timers.clearTimeout(c.retransmit);
        if (method === 'INVITE' && status >= 300) {
            // ACK of a failed INVITE belongs to the transaction: same branch, To with the tag of the answer
            this.ackFailure(c.text, res);
        }
        c.resolve(res);
    }

    private ackFailure(inviteText: string, res: sip.SipMessage): void {
        const inv = sip.parse(inviteText);
        if (!inv) {
            return;
        }
        const { seq } = sip.cseqOf(inv);
        this.sendRaw(
            sip.build({
                method: 'ACK',
                uri: inv.uri || '',
                headers: [
                    ['Via', sip.first(inv, 'via')],
                    ['Max-Forwards', '70'],
                    ['From', sip.first(inv, 'from')],
                    ['To', sip.first(res, 'to')],
                    ['Call-ID', sip.first(inv, 'call-id')],
                    ['CSeq', `${seq} ACK`],
                ],
            }),
        );
    }

    private onRequest(req: sip.SipMessage): void {
        const method = req.method || '';
        if (method === 'ACK') {
            this.emit('ack', req);
            return;
        }
        const branch = sip.param(sip.first(req, 'via'), 'branch') || '';
        const key = `${branch}|${method}`;
        const now = Date.now();
        for (const [k, v] of this.servers) {
            if (v.until < now) {
                this.servers.delete(k);
            }
        }
        const cached = this.servers.get(key);
        if (cached) {
            if (cached.text) {
                this.sendRaw(cached.text); // a retransmission: the same answer again
            }
            return;
        }
        this.servers.set(key, { text: '', until: now + TIMEOUT });
        let answered = false;
        const reply: Reply = (status, reason, o = {}) => {
            const text = this.buildResponse(req, status, reason, o);
            this.sendRaw(text);
            if (status >= 200) {
                answered = true;
                this.servers.set(key, { text, until: Date.now() + TIMEOUT });
            }
        };
        if (method === 'OPTIONS') {
            reply(200, 'OK', { headers: [['Allow', ALLOW]] });
            return;
        }
        const handled = this.emit('request', req, reply);
        if (!handled && !answered) {
            reply(
                method === 'INVITE' ? 486 : 481,
                method === 'INVITE' ? 'Busy Here' : 'Call/Transaction Does Not Exist',
            );
        }
    }

    buildResponse(req: sip.SipMessage, status: number, reason: string, o: ReplyOptions): string {
        let to = sip.first(req, 'to');
        if (status > 100 && sip.param(to, 'tag') === undefined) {
            to += `;tag=${o.toTag || sip.randomId(6)}`;
        }
        const headers: sip.HeaderList = [
            ...(req.headers.via || []).map((v): [string, string] => ['Via', v]),
            // proxies that record-route get their entries back, so ACK and BYE find the way (RFC 3261 12.1.1)
            ...(req.headers['record-route'] || []).map((v): [string, string] => ['Record-Route', v]),
            ['From', sip.first(req, 'from')],
            ['To', to],
            ['Call-ID', sip.first(req, 'call-id')],
            ['CSeq', sip.first(req, 'cseq')],
            ['User-Agent', this.opts.userAgent],
            ...(o.headers || []),
        ];
        if (o.body) {
            headers.push(['Content-Type', o.contentType || 'application/sdp']);
        }
        return sip.build({ status, reason, headers, body: o.body || '' });
    }
}
