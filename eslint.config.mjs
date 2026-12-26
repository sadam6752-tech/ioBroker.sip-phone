// ioBroker eslint template configuration for TypeScript sources
import config from '@iobroker/eslint-config';

export default [
    ...config,
    {
        languageOptions: {
            parserOptions: {
                projectService: {
                    allowDefaultProject: ['*.mjs'],
                },
                tsconfigRootDir: import.meta.dirname,
            },
        },
    },
    {
        // the types are in TypeScript itself: a JSDoc block only where it explains something
        rules: {
            'jsdoc/require-jsdoc': 'off',
            'jsdoc/require-param': 'off',
            'jsdoc/require-returns': 'off',
        },
    },
    {
        ignores: [
            '.dev-server/',
            '.vscode/',
            'build/',
            'test/**/*.js',
            '*.config.mjs',
            'admin/',
            'docs/',
            '**/adapter-config.d.ts',
        ],
    },
];
