import { readFileSync } from 'node:fs';
import { build } from 'esbuild';

await build({
  entryPoints: ['plugin/src/main.ts'], outfile: 'main.js', bundle: true, format: 'cjs', platform: 'browser', target: 'es2022',
  external: ['obsidian'], logLevel: 'info',
  define: { 'import.meta.env.VITE_RELEASE_KEY': '""', 'import.meta.env.VITE_APP_VERSION': '""' },
  banner: { js: `/*\nFlint Sync. Source: https://github.com/teimuri/flint-sync\n\n${readFileSync('THIRD-PARTY.md', 'utf8').replaceAll('*/', '* /')}*/` },
});
