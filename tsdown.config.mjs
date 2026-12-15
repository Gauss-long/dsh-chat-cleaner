import { defineConfig } from 'tsdown'

const clientBanner = `window.__ModuleLoader__.load({
  id: "dsh-conversation-cleaner",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
`

const clientFooter = `
    return module.exports;
  }
});`

export default defineConfig([
  {
    entry: { index: 'src/index.ts' },
    outDir: 'lib',
    format: ['esm'],
    fixedExtension: false,
    platform: 'node',
    target: 'node20',
    clean: false,
    dts: false,
    sourcemap: false,
    deps: {
      neverBundle: [/^node:/, /^@deepseek-ai\//],
    },
  },
  {
    entry: { client: 'src/client/index.ts' },
    outDir: 'lib',
    format: ['cjs'],
    fixedExtension: false,
    outExtensions: () => ({ js: '.js' }),
    platform: 'neutral',
    inputOptions: {
      platform: 'browser',
    },
    target: 'es2022',
    clean: false,
    dts: false,
    sourcemap: false,
    deps: {
      neverBundle: [
        'react',
        'react-dom',
        'react/jsx-runtime',
        /^@deepseek-ai\//,
      ],
    },
    banner: {
      js: clientBanner,
    },
    footer: {
      js: clientFooter,
    },
  },
])
