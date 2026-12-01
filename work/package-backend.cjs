const fs=require('fs'),path=require('path'),crypto=require('crypto'),{execFileSync}=require('child_process');
const root=path.resolve(__dirname,'..');
const source=path.join(__dirname,'nezuko','backend');
const output=path.join(root,'outputs','祢豆子Agent');
const git=['-c',`safe.directory=${root.replaceAll('\\','/')}`];
const trackedChanges=execFileSync('git',[...git,'status','--porcelain','--untracked-files=no'],{cwd:root,encoding:'utf8'}).trim();
if(trackedChanges)throw new Error('Commit and validate tracked source before packaging a desktop release.');
const untracked=execFileSync('git',[...git,'ls-files','--others','--exclude-standard'],{cwd:root,encoding:'utf8'}).trim();
if(untracked)throw new Error('Untracked source files must be committed (or ignored) before packaging:\n'+untracked);
const commit=execFileSync('git',[...git,'rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
fs.mkdirSync(output,{recursive:true});
const files=['server.mjs','history.mjs','app-history.mjs','application.mjs','search.mjs','uploads.mjs','documents.mjs','settings.mjs','memory.mjs','memory-tidy.mjs','persona.mjs','greeting.mjs','special-days.mjs','diary.mjs','focus.mjs','weather.mjs','goodnight.mjs','reminders.mjs','onboarding.mjs','routing.mjs','recent.mjs','life.mjs','moments.mjs','week.mjs','gifts.mjs','drawing.mjs','models.mjs','usage.mjs','voice.mjs','auth.mjs','auth-invite.mjs','accounts.mjs','migration.mjs','migrate-history.mjs','upgrade.mjs','runtime-lease.mjs','secrets.mjs','pi-session.mjs','config.mjs','launcher.mjs','package.json','package-lock.json','config.env.example','启动祢豆子.cmd','停止祢豆子.cmd','配置接口.cmd'];
for(const file of files){
  if(file.endsWith('.cmd'))fs.writeFileSync(path.join(output,file),fs.readFileSync(path.join(source,file),'utf8').replace(/\r?\n/g,'\r\n'),'utf8');
  else fs.copyFileSync(path.join(source,file),path.join(output,file));
}
fs.cpSync(path.join(source,'backends'),path.join(output,'backends'),{recursive:true});
fs.cpSync(path.join(source,'tools'),path.join(output,'tools'),{recursive:true});
fs.cpSync(path.join(source,'documents'),path.join(output,'documents'),{recursive:true});
if(!fs.existsSync(path.join(output,'config.env')))fs.copyFileSync(path.join(source,'config.env.example'),path.join(output,'config.env'));
for(const file of ['祢豆子Agent.html','使用说明.txt','插画提示词.txt','架构与迁移说明.md','双界面使用与实现说明.md','后台生成与会话切换说明.md','联网搜索使用与实现说明.md'])fs.copyFileSync(path.join(root,'outputs',file),path.join(output,file));
fs.cpSync(path.join(source,'node_modules'),path.join(output,'node_modules'),{recursive:true});
const htmlSha256=crypto.createHash('sha256').update(fs.readFileSync(path.join(output,'祢豆子Agent.html'))).digest('hex');
fs.writeFileSync(path.join(output,'release.json'),JSON.stringify({commit,htmlSha256,source:'local-git-checkout',runtimeData:'preserved-in-desktop'},null,2)+'\n');
console.log(JSON.stringify({output,commit,htmlSha256,backend:'Pi 0.86.1',history:'Application SQLite + Pi native SQLite',protocol:'openai-responses or openai-completions (from API_BASE_URL)',model:'from config.env',configHandling:'Blank template on first package; preserves existing config.env and data.'}));
