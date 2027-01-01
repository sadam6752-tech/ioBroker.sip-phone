/*
 * Tells when the phone has been without registration for a while, and when it is back: a phone that cannot call is
 * silent otherwise, and nobody notices until an alarm is missed.
 */

import type { Timers } from './types';

/** Watches the registration. */
export class RegistrationWatch {
    private since = 0;
    private error = '';
    private timer: unknown = null;
    private told = false;

    constructor(
        private readonly o: {
            timers: Timers;
            /** Shorter losses are not reported */
            afterMs: number;
            lost: (since: number, error: string) => void;
            back: () => void;
        },
    ) {}

    /** The state of the registration, also when it did not change */
    set(registered: boolean, error = ''): void {
        if (registered) {
            this.stop();
            if (this.told) {
                this.told = false;
                this.o.back();
            }
            return;
        }
        this.error = error || this.error;
        if (!this.since) {
            this.since = Date.now();
            this.timer = this.o.timers.setTimeout(() => {
                this.timer = null;
                this.told = true;
                this.o.lost(this.since, this.error);
            }, this.o.afterMs);
        }
    }

    stop(): void {
        this.o.timers.clearTimeout(this.timer);
        this.timer = null;
        this.since = 0;
        this.error = '';
    }
}
