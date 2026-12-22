// Bundle ESM, CommonJS and a <script> global. The wasm is embedded in each, so
// consumers need no loader, no extra request and no async setup.
import { build } from 'esbuild';
const shared = {
  entryPoints: ['src/index.ts'], bundle: true, minify: true, target: 'es2022',
  loader: { '.wasm': 'binary' }, platform: 'neutral', logLevel: 'warning',
};
await Promise.all([
  build({ ...shared, format: 'esm', outfile: 'dist/termen.js' }),
  build({ ...shared, format: 'cjs', outfile: 'dist/termen.cjs' }),
  build({ ...shared, format: 'iife', globalName: 'Termen', outfile: 'dist/termen.global.js' }),
]);
