import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, '..');
const distDir = path.join(webRoot, 'dist');
const staticOutDir = path.join(distDir, 'static');
const entryPoint = path.join(webRoot, 'src', 'main.tsx');
const htmlSrc = path.join(webRoot, 'public', 'index.html');
const htmlDest = path.join(distDir, 'index.html');
const iconSrc = path.join(webRoot, 'public', 'icon.svg');
const iconDest = path.join(staticOutDir, 'icon.svg');

const isWatch = process.argv.includes('--watch');

async function verifyBundledCss(cssPath) {
  let css = '';
  try {
    css = await readFile(cssPath, 'utf8');
  } catch {
    return;
  }
  const externalUrlMatch = css.match(/https?:\/\/[^\s"'()]+/i);
  if (externalUrlMatch) {
    throw new Error(`CSP violation: ${cssPath} contains external URL: ${externalUrlMatch[0]}`);
  }
  if (/@import\b/i.test(css)) {
    throw new Error(`CSP violation: ${cssPath} must not contain @import rules`);
  }
}

async function copyPublicAssets() {
  await mkdir(distDir, { recursive: true });
  await mkdir(staticOutDir, { recursive: true });
  await copyFile(htmlSrc, htmlDest);
  await copyFile(iconSrc, iconDest);
}

async function main() {
  if (!isWatch) {
    await rm(distDir, { recursive: true, force: true });
  }
  await copyPublicAssets();

  const buildOptions = {
    entryPoints: [{ in: entryPoint, out: 'ui' }],
    bundle: true,
    minify: !isWatch,
    sourcemap: isWatch,
    format: 'iife',
    target: ['es2022'],
    outdir: staticOutDir,
    publicPath: '/static/',
    assetNames: 'fonts/[name]',
    loader: {
      '.woff': 'file',
      '.woff2': 'file',
      '.ttf': 'file',
      '.svg': 'file',
    },
    define: {
      'process.env.NODE_ENV': isWatch ? '"development"' : '"production"',
    },
  };

  if (isWatch) {
    const ctx = await esbuild.context(buildOptions);
    await ctx.watch();
    console.log('Watching @w2fu/web bundle...');
    return;
  }

  await esbuild.build(buildOptions);
  await verifyBundledCss(path.join(staticOutDir, 'ui.css'));
  console.log(
    'Built @w2fu/web into apps/web/dist/ (index.html + static/icon.svg + static/ui.js + static/ui.css).',
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
