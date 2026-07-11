import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

export default defineConfig({
    resolve: {
        conditions: ['browser'],
        alias: [
            {
                find: /^solid-js$/,
                replacement: fileURLToPath(new URL('./node_modules/solid-js/dist/solid.js', import.meta.url)),
            },
            {
                find: /^solid-js\/store$/,
                replacement: fileURLToPath(new URL('./node_modules/solid-js/store/dist/store.js', import.meta.url)),
            },
        ],
    },
    test: {
        include: ['src/**/*.test.ts'],
    },
})
