import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const controllerExists = existsSync(new URL('./index.html', import.meta.url));

export default defineConfig({
  plugins: [react()],
  server: { host: '127.0.0.1' },
  build: controllerExists ? undefined : {
    lib: {
      entry: fileURLToPath(new URL('./src/contracts/index.ts', import.meta.url)),
      formats: ['es'],
      fileName: 'contracts',
    },
  },
});
