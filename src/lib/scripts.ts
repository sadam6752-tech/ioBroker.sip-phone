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
    en: 'every script with the trigger',
    de: 'jedes Skript mit dem Trigger',
    ru: 'каждый скрипт с триггером',
    pt: 'todos os scripts com o gatilho',
    nl: 'elk script met de trigger',
    fr: 'chaque script avec le déclencheur',
    it: 'ogni script con il trigger',
    es: 'todos los scripts con el disparador',
    pl: 'każdy skrypt z wyzwalaczem',
    uk: 'кожен скрипт із тригером',
    'zh-cn': '所有带触发器的脚本',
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

/**
 * The list for the column "Script": ID, folder and name of every script, never its source.
 *
 * The scripts that react to call.incoming come first. The others follow, because a script
 * can also build the ID of the state. A script of a saved rule that was deleted stays in the list, so the rule still
 * shows it.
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
    const choices: Array<{ value: string; name: string; answers: boolean; note?: Translated }> = [];
    for (const [id, obj] of Object.entries(scripts)) {
        // global scripts have no triggers of their own: they are put in front of the other scripts
        if (obj?.type === 'script' && (!id.startsWith('script.js.global.') || saved.has(id))) {
            const folder = id.split('.').slice(2, -1);
            const title = obj.common?.name;
            const source = obj.common?.source;
            const name = typeof title === 'string' && title ? title : id.split('.').pop() || id;
            choices.push({
                value: id,
                name: [...folder, name].join(' / '),
                answers: typeof source === 'string' && source.includes('call.incoming'),
                note: obj.common?.enabled ? undefined : STOPPED,
            });
        }
    }
    for (const id of saved) {
        if (!choices.some(choice => choice.value === id)) {
            choices.push({ value: id, name: id, answers: false, note: MISSING });
        }
    }
    choices.sort(
        (a, b) =>
            Number(b.answers) - Number(a.answers) || a.name.localeCompare(b.name) || a.value.localeCompare(b.value),
    );
    return [
        { value: '', label: EVERY },
        ...choices.map(({ value, name, note }) => ({ value, label: note ? withNote(name, note) : { en: name } })),
    ];
}
