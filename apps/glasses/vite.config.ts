import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  build: { outDir: 'dist', target: 'es2020', sourcemap: false },
  server: { port: 5173, host: true },
});
