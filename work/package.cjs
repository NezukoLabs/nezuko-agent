const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { buildSync } = require(path.join(__dirname, 'nezuko', 'backend', 'node_modules', 'esbuild'));
const source = path.join(__dirname, 'nezuko', 'dist');
const output = path.resolve(__dirname, '..', 'outputs');
fs.mkdirSync(output, { recursive: true });
buildSync({
  absWorkingDir: __dirname,
  entryPoints: ['nezuko/backend/markdown-renderer.mjs'],
  bundle: true, platform: 'browser', format: 'iife', globalName: 'NezukoMarkdownUI',
  target: ['es2022'], minify: true, legalComments: 'eof', outfile: path.join(source, 'markdown-ui.js'),
});
const css = fs.readFileSync(path.join(source, 'style.css'), 'utf8');
const searchCss=fs.readFileSync(path.join(source,'search-ui.css'),'utf8');
let html = fs.readFileSync(path.join(source, 'index.html'), 'utf8');
html = html.replace('<link rel="stylesheet" href="style.css">', `<style>\n${css}\n</style>`);
html = html.replace('<link rel="stylesheet" href="search-ui.css">', `<style>\n${searchCss}\n</style>`);
html = html.replace(/src="(assets\/[^"\\]+\.png)"/g,(_,file)=>`src="data:image/png;base64,${fs.readFileSync(path.join(source,file)).toString('base64')}"`);
const scripts=[];
html = html.replace(/<script src="([a-z-]+\.js)"><\/script>/g,(_,file)=>{
  const js=fs.readFileSync(path.join(source,file),'utf8');
  new vm.Script(js,{filename:file});scripts.push(file);
  return `<script>\n${js}\n</script>`;
});
if(scripts.join(',')!=='motion-engine.js,character.js,markdown-ui.js,search-ui.js,app.js')throw new Error('Expected five inline scripts, got '+scripts.join(','));
if(/AGENT_VIEW_ASSETS|createAgentView|frontend-shell|switch-agent/.test(html))throw new Error('Agent frontend remnants must not be packaged.');
if (/<(?:script|link|img)\b[^>]*(?:src|href)="(?!data:|#)[^"]+"/.test(html)) throw new Error('External dependency remains.');
const finalPath = path.join(output, '祢豆子Agent.html');
fs.writeFileSync(finalPath, html, 'utf8');
fs.copyFileSync(finalPath, path.join(source, 'standalone.html'));
console.log(JSON.stringify({file:finalPath,bytes:Buffer.byteLength(html),scripts,javascriptSyntax:'passed',selfContained:true}));
