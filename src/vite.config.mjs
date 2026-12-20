import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'path'
import { fileURLToPath } from 'url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  base: './', // Use relative paths for file:// protocol in Electron
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "."),
    },
  },
  server: {
    port: 5174,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        // The hidden page that opens the microphone for a call (helpers/callMic.js).
        'call-mic': path.resolve(__dirname, 'call-mic.html'),
      },
      external: [
        'electron',
        'fs',
        'path',
        'child_process',
        'https',
        'http',
        'crypto',
        'os',
        'stream',
        'util',
        'zlib',
        'tar',
        'unzipper',
        '@aws-sdk/client-s3'
      ],
      output: {
        // Keep renderer builds fast + reduce the “>500 kB after minification” warning
        // by splitting large vendor deps into predictable chunks.
        manualChunks(id) {
          if (!id.includes('node_modules')) return

          if (id.includes('/@radix-ui/')) return 'radix'
          if (id.includes('/lucide-react/')) return 'icons'
          if (id.includes('/react-markdown/') || id.includes('/remark-') || id.includes('/rehype-')) {
            return 'markdown'
          }

          return 'vendor'
        }
      }
    }
  }
})
