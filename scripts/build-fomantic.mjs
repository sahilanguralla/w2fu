import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const fomanticRoot = path.join(repoRoot, 'node_modules', 'fomantic-ui-css');
const componentsDir = path.join(fomanticRoot, 'components');
const sourceFontsDir = path.join(fomanticRoot, 'themes', 'default', 'assets', 'fonts');
const outputCssPath = path.join(repoRoot, 'static', 'fomantic.css');
const outputFontsDir = path.join(repoRoot, 'static', 'fonts');

// Curated pure-CSS Fomantic-UI components (no jQuery, no site.min.css global body reset).
const CURATED_COMPONENTS = [
  'reset.min.css',
  'button.min.css',
  'card.min.css',
  'container.min.css',
  'divider.min.css',
  'dropdown.min.css',
  'form.min.css',
  'grid.min.css',
  'header.min.css',
  'icon.min.css',
  'input.min.css',
  'label.min.css',
  'list.min.css',
  'loader.min.css',
  'menu.min.css',
  'message.min.css',
  'modal.min.css',
  'segment.min.css',
  'statistic.min.css',
  'table.min.css',
  'tab.min.css',
];

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function stripExternalImports(css) {
  return css.replace(/@import\s+url\([^)]*https?:\/\/[^)]*\)\s*;?/gi, '');
}

function rewriteFontPaths(css) {
  return css
    .replaceAll('../themes/default/assets/fonts/', '/static/fonts/')
    .replaceAll('themes/default/assets/fonts/', '/static/fonts/');
}

async function extractDropdownDataFont(css) {
  const dataFontRegex = /url\(data:application\/font-woff;base64,([A-Za-z0-9+/=]+)\)/g;
  let match;
  let updated = css;
  let extracted = false;

  while ((match = dataFontRegex.exec(css)) !== null) {
    if (!extracted) {
      const woffBytes = Buffer.from(match[1], 'base64');
      await writeFile(path.join(outputFontsDir, 'dropdown.woff'), woffBytes);
      extracted = true;
    }
    updated = updated.replace(match[0], 'url(/static/fonts/dropdown.woff)');
  }

  return updated;
}

async function extractSelfHostedLatoFontFaces() {
  const siteCssPath = path.join(componentsDir, 'site.min.css');
  const raw = await readFile(siteCssPath, 'utf8');
  const cleaned = rewriteFontPaths(stripExternalImports(stripCssComments(raw)));
  const fontFaces = cleaned.match(/@font-face\{[^}]+\}/g) || [];
  return fontFaces.join('\n');
}

async function copyLocalFonts() {
  await mkdir(outputFontsDir, { recursive: true });
  const entries = await readdir(sourceFontsDir, { withFileTypes: true });
  let copiedCount = 0;

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const lower = entry.name.toLowerCase();
    if (!lower.endsWith('.woff2') && !lower.endsWith('.woff')) {
      continue;
    }
    await copyFile(path.join(sourceFontsDir, entry.name), path.join(outputFontsDir, entry.name));
    copiedCount += 1;
  }

  return copiedCount;
}

async function main() {
  const copiedFonts = await copyLocalFonts();
  const chunks = [
    '/* Self-hosted Fomantic-UI 2.9.4 modular CSS bundle (MIT License, local assets only) */',
  ];

  const latoFontFaces = await extractSelfHostedLatoFontFaces();
  if (latoFontFaces) {
    chunks.push(latoFontFaces);
  }

  for (const filename of CURATED_COMPONENTS) {
    const filePath = path.join(componentsDir, filename);
    const raw = await readFile(filePath, 'utf8');
    let processed = stripCssComments(raw);
    processed = stripExternalImports(processed);
    processed = rewriteFontPaths(processed);
    processed = await extractDropdownDataFont(processed);
    processed = processed.trim();
    if (processed) {
      chunks.push(processed);
    }
  }

  const bundledCss = `${chunks.join('\n')}\n`;

  // Strict CSP & air-gap assertion: zero external URLs or data: fonts may leak into static/fomantic.css.
  const externalUrlMatch = bundledCss.match(/https?:\/\/[^\s"'()]+/i);
  if (externalUrlMatch) {
    throw new Error(
      `CSP violation: static/fomantic.css contains external URL: ${externalUrlMatch[0]}`,
    );
  }
  const importMatch = bundledCss.match(/@import\b/i);
  if (importMatch) {
    throw new Error('CSP violation: static/fomantic.css must not contain @import rules');
  }
  const dataFontMatch = bundledCss.match(/data:application\/font|data:font\//i);
  if (dataFontMatch) {
    throw new Error(
      `CSP violation: static/fomantic.css contains inline data: font URI: ${dataFontMatch[0]}`,
    );
  }

  await mkdir(path.dirname(outputCssPath), { recursive: true });
  await writeFile(outputCssPath, bundledCss, 'utf8');

  console.log(
    `Built static/fomantic.css (${(Buffer.byteLength(bundledCss, 'utf8') / 1024).toFixed(1)} KB) and copied ${copiedFonts} font files to static/fonts/.`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
