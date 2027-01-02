/*
 * A complete voice menu in German by ipod86: the JavaScript that Blockly makes of the blocks in
 * docs/img/blockly-voice-menu.jpg. Paste it into a JavaScript script of ioBroker, adapt the states and the number to put
 * through to (it must be in the allow list or the contacts), and choose the script in the column "Script" of a rule for
 * incoming calls with the action "A script decides (Blockly)".
 */
var wahl, offen, taste;

var sipCall = null;
var sipLate = { id: '', count: 0 };
function sipRoute(msg, ms) {
    if (!sipCall) {
        return Promise.resolve({ error: 'no call' });
    }
    const id = sipCall.id;
    return new Promise(resolve =>
        sendTo(sipCall.adapter, 'route', Object.assign({ call: id }, msg), { timeout: ms || 3600000 }, res => {
            if (res && res.error && (res.reason === 'NOT_FOUND' || res.reason === 'NOT_CONNECTED')) {
                if (sipLate.id !== id) {
                    sipLate = { id, count: 0 };
                }
                // the caller hung up and a loop of the menu goes on: without an answer it stops here
                if (++sipLate.count > 50) {
                    if (sipLate.count === 51) {
                        log(
                            'sip-phone: the call is over, but a loop of the voice menu goes on. It is stopped now. Leave the loop when no key was pressed.',
                            'warn',
                        );
                    }
                    return;
                }
            }
            resolve(res || {});
        }),
    );
}

// Untermenü Wetter: am Ende 1 = zurück zum Hauptmenü, 2 = noch eine Wetterfrage.
async function Wettermenue() {
    while (true) {
        await sipRoute({ action: 'play', text: String('Wetter für heute.'), stopOnDigit: true });
        await sipRoute({ action: 'play', text: String('Für den Niederschlag drücke eins.'), stopOnDigit: true });
        await sipRoute({ action: 'play', text: String('Für die Sonnenstunden drücke zwei.'), stopOnDigit: true });
        await sipRoute({ action: 'play', text: String('Für die Temperaturen drücke drei.'), stopOnDigit: true });
        await sipRoute({ action: 'play', text: String('Zurück zum Hauptmenü mit der Sterntaste.'), stopOnDigit: true });
        wahl = (await sipRoute({ action: 'digit', timeoutSec: 8 }, 18000)).digit || '';
        if (wahl == '1') {
            await sipRoute({
                action: 'play',
                text: String(
                    [
                        'Heute werden etwa ',
                        Math.round(getState('0_userdata.0.openmeteo.day1.precipitation').val),
                        ' Millimeter Niederschlag erwartet. Die Regenwahrscheinlichkeit liegt bei ',
                        getState('0_userdata.0.openmeteo.day1.rain_probability').val,
                        ' Prozent.',
                    ].join(''),
                ),
                stopOnDigit: true,
            });
        } else if (wahl == '2') {
            await sipRoute({
                action: 'play',
                text: String(
                    [
                        'Heute scheint die Sonne etwa ',
                        Math.round(getState('0_userdata.0.openmeteo.day1.sunshine_hours').val),
                        ' Stunden.',
                    ].join(''),
                ),
                stopOnDigit: true,
            });
        } else if (wahl == '3') {
            await sipRoute({
                action: 'play',
                text: String(
                    [
                        'Heute zwischen ',
                        Math.round(getState('0_userdata.0.openmeteo.day1.temp_min').val),
                        ' und ',
                        Math.round(getState('0_userdata.0.openmeteo.day1.temp_max').val),
                        ' Grad.',
                    ].join(''),
                ),
                stopOnDigit: true,
            });
        } else {
            break;
        }
        await sipRoute({ action: 'play', text: String('Zurück zum Hauptmenü mit eins.'), stopOnDigit: true });
        await sipRoute({
            action: 'play',
            text: String('Für eine weitere Wetterfrage drücke zwei.'),
            stopOnDigit: true,
        });
        wahl = (await sipRoute({ action: 'digit', timeoutSec: 8 }, 18000)).digit || '';
        if (!(wahl == '2')) {
            break;
        }
    }
}

// Untermenü Haus.
async function Hausmenue() {
    while (true) {
        await sipRoute({ action: 'play', text: String('Infos aus dem Haus.'), stopOnDigit: true });
        await sipRoute({
            action: 'play',
            text: String('Wie viele Fenster offen sind: drücke eins.'),
            stopOnDigit: true,
        });
        await sipRoute({
            action: 'play',
            text: String('Die Temperatur im Wohnbereich: drücke zwei.'),
            stopOnDigit: true,
        });
        await sipRoute({
            action: 'play',
            text: String('Die Temperatur der Kühltruhe: drücke drei.'),
            stopOnDigit: true,
        });
        await sipRoute({ action: 'play', text: String('Zurück zum Hauptmenü mit der Sterntaste.'), stopOnDigit: true });
        wahl = (await sipRoute({ action: 'digit', timeoutSec: 8 }, 18000)).digit || '';
        if (wahl == '1') {
            offen = 0;
            if (getState('0_userdata.0.example.window_bathroom').val) {
                offen = (typeof offen === 'number' ? offen : 0) + 1;
            }
            if (getState('0_userdata.0.example.window_kitchen').val) {
                offen = (typeof offen === 'number' ? offen : 0) + 1;
            }
            await sipRoute({
                action: 'play',
                text: String(['Es sind ', offen, ' Fenster offen.'].join('')),
                stopOnDigit: true,
            });
        } else if (wahl == '2') {
            await sipRoute({
                action: 'play',
                text: String(
                    [
                        'Im Wohnbereich sind es ',
                        Math.round(getState('0_userdata.0.example.temperature_living').val),
                        ' Grad.',
                    ].join(''),
                ),
                stopOnDigit: true,
            });
        } else if (wahl == '3') {
            await sipRoute({
                action: 'play',
                text: String(
                    [
                        'Die Kühltruhe hat ',
                        Math.round(getState('0_userdata.0.example.temperature_freezer').val),
                        ' Grad.',
                    ].join(''),
                ),
                stopOnDigit: true,
            });
        } else {
            break;
        }
        await sipRoute({ action: 'play', text: String('Zurück zum Hauptmenü mit eins.'), stopOnDigit: true });
        await sipRoute({
            action: 'play',
            text: String('Für eine weitere Frage zum Haus drücke zwei.'),
            stopOnDigit: true,
        });
        wahl = (await sipRoute({ action: 'digit', timeoutSec: 8 }, 18000)).digit || '';
        if (!(wahl == '2')) {
            break;
        }
    }
}

// Untermenü Anrufbeantworter.
async function Anrufbeantwortermenue() {
    await sipRoute({ action: 'play', text: String('Anrufbeantworter.'), stopOnDigit: true });
    await sipRoute({
        action: 'play',
        text: String('Für die Anzahl neuer Nachrichten drücke eins.'),
        stopOnDigit: true,
    });
    await sipRoute({
        action: 'play',
        text: String('Um eine Nachricht zu hinterlassen drücke zwei.'),
        stopOnDigit: true,
    });
    await sipRoute({ action: 'play', text: String('Zum Abhören der Nachrichten drücke drei.'), stopOnDigit: true });
    await sipRoute({ action: 'play', text: String('Zurück zum Hauptmenü mit der Sterntaste.'), stopOnDigit: true });
    wahl = (await sipRoute({ action: 'digit', timeoutSec: 8 }, 18000)).digit || '';
    if (wahl == '1') {
        await sipRoute({
            action: 'play',
            text: String(['Du hast ', getState('sip-phone.0.voicemail.unread').val, ' neue Nachrichten.'].join('')),
            stopOnDigit: true,
        });
    } else if (wahl == '2') {
        await sipRoute({ action: 'voicemail', text: String('Bitte sprich deine Nachricht nach dem Ton.') });
    } else if (wahl == '3') {
        await sipRoute({ action: 'mailbox', pin: true, callBack: 'allowed' });
    }
}

// Das Hauptmenü: wiederholt sich, bis aufgelegt
// wird. Untermenüs kehren hierher zurück.
async function Hauptmenue() {
    while (true) {
        await sipRoute({ action: 'play', text: String('Hauptmenü.'), stopOnDigit: true });
        await sipRoute({ action: 'play', text: String('Für die Uhrzeit drücke eins.'), stopOnDigit: true });
        await sipRoute({ action: 'play', text: String('Für das Wetter drücke zwei.'), stopOnDigit: true });
        await sipRoute({ action: 'play', text: String('Für Infos aus dem Haus drücke drei.'), stopOnDigit: true });
        await sipRoute({ action: 'play', text: String('Für den Anrufbeantworter drücke vier.'), stopOnDigit: true });
        await sipRoute({ action: 'play', text: String('Zum Durchstellen drücke null.'), stopOnDigit: true });
        await sipRoute({ action: 'play', text: String('Um ioBroker zu steuern drücke neun.'), stopOnDigit: true });
        await sipRoute({ action: 'play', text: String('Zum Auflegen drücke die Sterntaste.'), stopOnDigit: true });
        taste = (await sipRoute({ action: 'digit', timeoutSec: 10 }, 20000)).digit || '';
        if (taste == '1') {
            await sipRoute({
                action: 'play',
                text: String(['Es ist ', formatDate(new Date(), 'hh:mm'), ' Uhr.'].join('')),
                stopOnDigit: true,
            });
        } else if (taste == '2') {
            await Wettermenue();
        } else if (taste == '3') {
            await Hausmenue();
        } else if (taste == '4') {
            await Anrufbeantwortermenue();
        } else if (taste == '0') {
            await sipRoute({
                action: 'play',
                text: String('Ich stelle dich durch, einen Moment bitte.'),
                stopOnDigit: false,
            });
            if ((await sipRoute({ action: 'transfer', to: String('**611'), ringSec: 29 })).answered === true) {
                break;
            } else {
                await sipRoute({ action: 'play', text: String('Leider hat niemand abgenommen.'), stopOnDigit: false });
            }
        } else if (taste == '9') {
            await sipRoute({ action: 'agent', pin: true });
            break;
        } else if (taste == '*') {
            await sipRoute({ action: 'play', text: String('Auf Wiederhören.'), stopOnDigit: false });
            break;
        } else if (taste == '') {
            await sipRoute({
                action: 'play',
                text: String('Ich habe keine Eingabe erkannt. Auf Wiederhören.'),
                stopOnDigit: false,
            });
            break;
        } else {
            await sipRoute({ action: 'play', text: String('Diese Taste ist nicht belegt.'), stopOnDigit: true });
        }
    }
}

// Demo-Sprachmenü. Läuft, wenn eine Regel der Instanz
// sip-phone.0 die Aktion „Ein Skript entscheidet“ hat.
on({ id: 'sip-phone.0.call.incoming', change: 'any', ack: true }, async obj => {
    let c;
    try {
        c = JSON.parse(obj.state.val || '{}');
    } catch (e) {
        return;
    }
    if (!c.id) {
        return;
    }
    // the rule of the instance may name the script that gets the call
    if (c.script && c.script !== scriptName) {
        return;
    }
    sipCall = c;
    await sipRoute({ action: 'answer' });
    await sipRoute({ action: 'play', text: String('Willkommen beim ioBroker-Telefon.'), stopOnDigit: true });
    await Hauptmenue();
    await sipRoute({ action: 'end', how: 'hangup' });
});
