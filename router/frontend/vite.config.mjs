import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
export default defineConfig({
  plugins: [vue()],
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    outDir: 'router/generated',
    lib: { entry: 'router/frontend/main.ts', name: 'ModTrace', formats: ['iife'], fileName: () => 'desktop.js', cssFileName: 'desktop' }
  }
})
