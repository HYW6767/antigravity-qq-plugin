import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

async function build() {
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, 'ui', 'app.js')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    loader: { '.png': 'dataurl' },
    minify: true,
    write: false,
  });

  const jsCode = result.outputFiles[0].text;
  const cssCode = fs.readFileSync(path.join(ROOT, 'ui', 'styles.css'), 'utf8');

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>QQ Bridge Console</title>
  <style>${cssCode}</style>
</head>
<body>
  <div id="app"></div>
  <script type="module">${jsCode}</script>
</body>
</html>
`;

  const outDir = path.join(ROOT, 'dist');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'console.html');
  fs.writeFileSync(outPath, html, 'utf8');
  const sizeKb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
  console.log(`Built ${outPath} (${sizeKb} KB)`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
