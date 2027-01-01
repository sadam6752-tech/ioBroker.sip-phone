/*
 * The scripts to choose from in the rules for incoming calls. The object browser of admin hides scripts without the
 * expert mode, because the script editor saves them with common.expert.
 */

type Translated = { en: string } & Record<string, string>;

const STOPPED: Translated = {
    en: 'stopped',
    de: 'gestoppt',
    ru: 'остановлен',
    pt: 'parado',
    nl: 'gestopt',
    fr: 'arrêté',
    it: 'arrestato',
    es: 'detenido',
    pl: 'zatrzymany',
    uk: 'зупинено',
    'zh-cn': '已停止',
};

const MISSING: Translated = {
    en: 'does not exist',
    de: 'existiert nicht',
    ru: 'не существует',
    pt: 'não existe',
    nl: 'bestaat niet',
    fr: "n'existe pas",
    it: 'non esiste',
    es: 'no existe',
    pl: 'nie istnieje',
    uk: 'не існує',
    'zh-cn': '不存在',
};

const EVERY: Translated = {
    en: 'all scripts with "when a call comes in"',
    de: 'alle Skripte mit „bei eingehendem Anruf“',
    ru: 'все скрипты с триггером входящего вызова',
    pt: 'todos os scripts com o gatilho de chamada recebida',
    nl: 'alle scripts met de trigger voor inkomende oproepen',
    fr: "tous les scripts avec le déclencheur d'appel entrant",
    it: 'tutti gli script con il trigger di chiamata in arrivo',
    es: 'todos los scripts con el disparador de llamada entrante',
    pl: 'wszystkie skrypty z wyzwalaczem połączenia przychodzącego',
    uk: 'усі скрипти з тригером вхідного виклику',
    'zh-cn': '所有带来电触发器的脚本',
};

export interface ScriptChoice {
    /** ID of the script, empty for every script */
    value: string;
    /** Folder and name, with a note when the script is stopped or missing. Never a plain text: admin would translate it */
    label: Translated;
}

/** "Name (note)" in every language of the note. */
function withNote(name: string, note: Translated): Translated {
    const label: Translated = { en: `${name} (${note.en})` };
    for (const [language, text] of Object.entries(note)) {
        label[language] = `${name} (${text})`;
    }
    return label;
}

/** The trigger of the Blockly block, of JavaScript and of a regular expression for the ID */
const TRIGGER = /call\\?\.incoming/;

/**
 * The list for the column "Script": ID, folder and name, never the source.
 *
 * Only scripts that react to call.incoming can answer a call, so the others are left out. The script of a saved rule
 * always stays in the list, also when it was deleted, so the rule still shows it.
 *
 * @param scripts - The objects of the type script by ID
 * @param rules - The saved rules for incoming calls
 */
export function scriptChoices(scripts: Record<string, ioBroker.Object | null>, rules: unknown): ScriptChoice[] {
    const rows: unknown[] = Array.isArray(rules) ? rules : [];
    const saved = new Set<string>();
    for (const row of rows) {
        const script = typeof row === 'object' && row && 'script' in row ? row.script : undefined;
        if (typeof script === 'string' && script.trim()) {
            saved.add(script.trim());
        }
    }
    const choices: Array<{ value: string; name: string; note?: Translated }> = [];
    for (const [id, obj] of Object.entries(scripts)) {
        const source = obj?.type === 'script' ? obj.common?.source : undefined;
        // global scripts have no triggers of their own: they are put in front of the other scripts
        const answers = typeof source === 'string' && TRIGGER.test(source) && !id.startsWith('script.js.global.');
        if (obj?.type === 'script' && (answers || saved.has(id))) {
            const folder = id.split('.').slice(2, -1);
            const title = obj.common?.name;
            const name = typeof title === 'string' && title ? title : id.split('.').pop() || id;
            choices.push({
                value: id,
                name: [...folder, name].join(' / '),
                note: obj.common?.enabled ? undefined : STOPPED,
            });
        }
    }
    for (const id of saved) {
        if (!choices.some(choice => choice.value === id)) {
            choices.push({ value: id, name: id, note: MISSING });
        }
    }
    choices.sort((a, b) => a.name.localeCompare(b.name) || a.value.localeCompare(b.value));
    return [
        { value: '', label: EVERY },
        ...choices.map(({ value, name, note }) => ({ value, label: note ? withNote(name, note) : { en: name } })),
    ];
}
