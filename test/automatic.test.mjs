import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,realpath,symlink,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const entry = fileURLToPath(new URL('../bin/code-doctor.mjs',import.meta.url));
async function fixture(t) {
 const dir = await realpath(await mkdtemp(path.join(tmpdir(),"code-doctor-auto-'-$-")));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const home=path.join(dir,'home'),repo=path.join(dir,'project'),other=path.join(dir,'other');
 for(const file of [home,repo,other])await mkdir(file);
 for(const file of [repo,other])execFileSync('git',['init','-q',file]);
 const env={...process.env,HOME:home,XDG_CONFIG_HOME:path.join(home,'.config'),CODEX_HOME:path.join(home,'.codex'),CLAUDE_CONFIG_DIR:path.join(home,'.claude')};
 const cli=(...args)=>JSON.parse(execFileSync(process.execPath,[entry,...args],{env,encoding:'utf8',stdio:'pipe'}));
 const hook=(cwd=repo,session='session-a',extra={})=>execFileSync(process.execPath,[entry,'hook'],{env,encoding:'utf8',input:JSON.stringify({hook_event_name:'UserPromptSubmit',cwd,session_id:session,prompt:'Fix the total calculation',...extra}),stdio:'pipe'});
 return {dir,home,repo,other,env,cli,hook};
}
test('one installation preserves settings and its actual commands guide ordinary prompts in both hosts',async t=>{
 const f=await fixture(t);
 await mkdir(path.join(f.home,'.codex'));await mkdir(path.join(f.home,'.claude'));
 const unrelated={hooks:[{type:'command',command:'echo unrelated'}]};
 for(const file of ['.codex/hooks.json','.claude/settings.json'])await writeFile(path.join(f.home,file),JSON.stringify({custom:'preserve',hooks:{Stop:[unrelated],UserPromptSubmit:[unrelated]}}),{mode:0o640});
 f.cli('install');
 for(const file of ['.codex/hooks.json','.claude/settings.json']){
  const full=path.join(f.home,file),text=await readFile(full,'utf8'),config=JSON.parse(text);
  assert.equal(config.custom,'preserve');assert.deepEqual(config.hooks.Stop,[unrelated]);assert.deepEqual(config.hooks.UserPromptSubmit[0],unrelated);assert.equal(config.hooks.UserPromptSubmit.length,2);
  assert.equal((await stat(full)).mode & 0o777,0o640);
  const output=execFileSync('/bin/sh',['-c',config.hooks.UserPromptSubmit[1].hooks[0].command],{env:f.env,encoding:'utf8',input:JSON.stringify({hook_event_name:'UserPromptSubmit',cwd:f.repo,session_id:'abc',prompt:'Fix the total calculation'})});
  const context=JSON.parse(output).hookSpecificOutput;assert.equal(context.hookEventName,'UserPromptSubmit');assert.match(context.additionalContext,/automatically/);assert.ok(context.additionalContext.includes(f.repo));assert.match(context.additionalContext,/otherwise offer the local viewer/);
  f.cli('install');assert.equal(await readFile(full,'utf8'),text);
 }
 for(const host of ['.agents','.claude'])assert.match(await readFile(path.join(f.home,host,'skills/code-doctor/SKILL.md'),'utf8'),/Do not resolve a sibling launcher/);
 assert.equal(execFileSync('git',['-C',f.repo,'status','--porcelain'],{encoding:'utf8'}),'');
 assert.match(f.hook(f.dir),/discover the development repository/);assert.equal(f.hook(f.repo,'abc',{hook_event_name:'Stop'}),'');
});
test('Codex user installation adds an idempotent MCP entry without overwriting other config',async t=>{
 const f=await fixture(t); await mkdir(path.join(f.home,'.codex'));
 const file=path.join(f.home,'.codex/config.toml');
 await writeFile(file,'model = "example"\n\n[mcp_servers.other]\ncommand = "other"\n');
 f.cli('install','--host','codex'); const installed=await readFile(file,'utf8');
 assert.match(installed,/model = "example"/); assert.match(installed,/\[mcp_servers\.other\]/);
 assert.match(installed,/\[mcp_servers\.code-doctor\]/); assert.match(installed,/tool_timeout_sec = 900/);
 f.cli('install','--host','codex'); assert.equal(await readFile(file,'utf8'),installed);
 await writeFile(file,installed.replace('tool_timeout_sec = 900','tool_timeout_sec = 100'));
 const hooks=await readFile(path.join(f.home,'.codex/hooks.json'),'utf8');
 assert.throws(()=>f.cli('install','--host','codex'),/differs or was edited/);
 assert.equal(await readFile(path.join(f.home,'.codex/hooks.json'),'utf8'),hooks);
});
test('explicit Git ignore setup preserves user entries and enables capture in new repositories',async t=>{
 const f=await fixture(t), ignore=path.join(f.env.XDG_CONFIG_HOME,'git','ignore');
 await mkdir(path.dirname(ignore),{recursive:true}); await writeFile(ignore,'existing-rule');
 const git=(root,...args)=>execFileSync('git',['-C',root,...args],{env:f.env,stdio:'pipe'});
 for(const root of [f.repo,f.other]){
  git(root,'config','user.name','Test');git(root,'config','user.email','test@example.invalid');
  await writeFile(path.join(root,'file.js'),'export const value = 1;\n');
  git(root,'add','file.js');git(root,'commit','-qm','base');
  await writeFile(path.join(root,'file.js'),'export const value = 2;\n');
 }
 assert.throws(()=>git(f.repo,'check-ignore','-q','.code-doctor/review.json'));
 f.cli('install','--host','codex','--with-git-ignore');
 assert.equal(await readFile(ignore,'utf8'),'existing-rule\n/.code-doctor/\n');
 for(const root of [f.repo,f.other]){
  git(root,'check-ignore','-q','.code-doctor/review.json');
  assert.deepEqual(f.cli('capture','--repo',root,'--task','fixture').units.map(unit=>unit.file),['file.js']);
  await assert.rejects(readFile(path.join(root,'.gitignore')),/ENOENT/);
 }
 f.cli('install','--host','codex','--with-git-ignore');
 assert.equal(await readFile(ignore,'utf8'),'existing-rule\n/.code-doctor/\n');
});
test('explicit Git ignore setup respects an existing configured path and rejects overlaps',async t=>{
 const f=await fixture(t), ignore=path.join(f.home,'custom ignore');
 const git=(...args)=>execFileSync('git',args,{env:f.env,stdio:'pipe'});
 git('config','--global','core.excludesFile',ignore);
 await writeFile(ignore,'keep\n');
 f.cli('install','--host','codex','--with-git-ignore');
 assert.equal(await readFile(ignore,'utf8'),'keep\n/.code-doctor/\n');
 const config=path.join(f.env.CODEX_HOME,'config.toml');
 git('config','--global','core.excludesFile',config);
 const before=await readFile(config,'utf8');
 assert.throws(()=>f.cli('install','--host','codex','--with-git-ignore'),/overlaps/);
 assert.equal(await readFile(config,'utf8'),before);
});
test('explicit Git ignore setup refuses a symlink without changing installation files',async t=>{
 const f=await fixture(t), ignore=path.join(f.env.XDG_CONFIG_HOME,'git','ignore'), target=path.join(f.home,'other-ignore');
 await mkdir(path.dirname(ignore),{recursive:true});await writeFile(target,'preserve\n');await symlink(target,ignore);
 assert.throws(()=>f.cli('install','--host','codex','--with-git-ignore'),/symlink/);
 assert.equal(await readFile(target,'utf8'),'preserve\n');
 await assert.rejects(readFile(path.join(f.env.CODEX_HOME,'hooks.json')),/ENOENT/);
});
test('Claude user installation preserves other servers and rejects an edited entry',async t=>{
 const f=await fixture(t); await mkdir(f.env.CLAUDE_CONFIG_DIR);
 const file=path.join(f.env.CLAUDE_CONFIG_DIR,'.claude.json');
 await writeFile(file,JSON.stringify({custom:'keep',mcpServers:{other:{command:'other'}}}));
 f.cli('install','--host','claude'); const installed=await readFile(file,'utf8'), config=JSON.parse(installed);
 assert.equal(config.custom,'keep'); assert.deepEqual(config.mcpServers.other,{command:'other'});
 assert.equal(config.mcpServers['code-doctor'].type,'stdio'); assert.equal(config.mcpServers['code-doctor'].command,process.execPath);
 assert.deepEqual(config.mcpServers['code-doctor'].args,[entry,'mcp']);
 f.cli('install','--host','claude'); assert.equal(await readFile(file,'utf8'),installed);
 config.mcpServers['code-doctor'].type='http'; await writeFile(file,JSON.stringify(config));
 const before=await readFile(file,'utf8');
 assert.throws(()=>f.cli('install','--host','claude'),/differs or was edited/);
 assert.equal(await readFile(file,'utf8'),before);
 config.mcpServers['code-doctor'].type='stdio';
 config.mcpServers['code-doctor'].command='changed'; await writeFile(file,JSON.stringify(config));
 const hooks=await readFile(path.join(f.env.CLAUDE_CONFIG_DIR,'settings.json'),'utf8');
 assert.throws(()=>f.cli('install','--host','claude'),/differs or was edited/);
 assert.equal(await readFile(path.join(f.env.CLAUDE_CONFIG_DIR,'settings.json'),'utf8'),hooks);
});
test('Claude user MCP defaults to the home configuration when no override is set',async t=>{
 const f=await fixture(t); delete f.env.CLAUDE_CONFIG_DIR; f.cli('install','--host','claude');
 const config=JSON.parse(await readFile(path.join(f.home,'.claude.json'),'utf8'));
 assert.deepEqual(config.mcpServers['code-doctor'].args,[entry,'mcp']);
});
test('repository, session and global controls persist and installation never resets opt-outs',async t=>{
 const f=await fixture(t);f.cli('install');assert.ok(f.hook());
 f.cli('disable','--repo',f.repo);assert.match(f.hook(),/Code Doctor — controls only/);assert.ok(f.hook(f.other));
 f.cli('install');assert.match(f.hook(),/Code Doctor — controls only/);
 f.cli('enable','--repo',f.repo);assert.ok(f.hook());
 f.cli('disable','--repo',f.repo,'--scope','session','--session','session-a');assert.match(f.hook(),/Code Doctor — controls only/);assert.ok(f.hook(f.repo,'session-b'));assert.ok(f.hook(f.other));
 assert.equal(f.cli('status','--repo',f.repo,'--session','session-a').disabledBy,'session');
 f.cli('enable','--repo',f.repo,'--scope','session','--session','session-a');assert.ok(f.hook());
 f.cli('disable','--scope','global');assert.equal(f.hook(),'');assert.equal(f.hook(f.other),'');
 f.cli('enable','--repo',f.repo);assert.equal(f.cli('status','--repo',f.repo).disabledBy,'global');
 f.cli('enable','--scope','global');assert.ok(f.hook());
 assert.throws(()=>f.cli('disable','--repo',f.repo,'--scope','session'),/Session scope requires/);
});
test('a configured receiver offers an ordinary Codex task a session-bound link without a wait',async t=>{
 const f=await fixture(t), session='01234567-89ab-7abc-8888-123456789abc';
 f.cli('enable','--scope','viewer');
 const config=path.join(f.home,'.config/code-doctor/deferred.json');
 await writeFile(config,JSON.stringify({key:'ab'.repeat(32),port:54321,codex:process.execPath}),{mode:0o600});
 for (const cwd of [f.repo,f.dir]) assert.ok(f.hook(cwd,session).includes('export --codex-session '+session));
 f.cli('disable','--scope','session','--repo',f.repo,'--session',session);
 assert.doesNotMatch(f.hook(f.repo,session),/export --codex-session/);
 f.env.SSH_CONNECTION='remote';
 assert.doesNotMatch(f.hook(f.other,session),/export --codex-session/);
});
test('remote execution hints do not offer an unverified loopback viewer',async t=>{
 const f=await fixture(t);
 f.cli('enable','--scope','viewer');
 f.env.SSH_CONNECTION='192.0.2.1 1234 192.0.2.2 22';
 const context=JSON.parse(f.hook()).hookSpecificOutput.additionalContext;
 assert.match(context,/indicates a remote host/);
 assert.match(context,/Do not automatically open or wait for a loopback viewer/);
 assert.doesNotMatch(context,/192\.0\.2\./,'connection addresses stay out of agent guidance');
});
test('local viewer access is opt-in, preserved on install, and can be disabled alone',async t=>{
 const f=await fixture(t);
 assert.equal(f.cli('status','--repo',f.repo).localViewer,false);
 assert.match(f.hook(),/reachability has not been confirmed/);
 f.cli('install','--host','codex','--local-viewer');
 assert.equal(f.cli('status','--repo',f.repo).localViewer,true);
 const settings=JSON.parse(await readFile(path.join(f.home,'.config/code-doctor/settings.json'),'utf8'));
 assert.deepEqual(Object.keys(settings).sort(),['enabled','managed','repositories','sessions','version']);
 assert.match(f.hook(),/person confirmed this installation’s local viewer/);
 f.cli('disable','--scope','viewer');
 assert.equal(f.cli('status','--repo',f.repo).localViewer,false);
 assert.equal(f.cli('status','--repo',f.repo).enabled,true);
 f.cli('install','--host','codex');
 assert.equal(f.cli('status','--repo',f.repo).localViewer,false);
 f.cli('enable','--scope','viewer');
 assert.equal(f.cli('status','--repo',f.repo).localViewer,true);
});
test('malformed and edited settings fail before any host file is changed',async t=>{
 const f=await fixture(t);await mkdir(path.join(f.home,'.claude'));await writeFile(path.join(f.home,'.claude/settings.json'),'{"n":9007199254740993}');
 assert.throws(()=>f.cli('install'),/cannot be preserved/);await assert.rejects(readFile(path.join(f.home,'.codex/hooks.json')),/ENOENT/);
 await writeFile(path.join(f.home,'.claude/settings.json'),'{}');f.cli('install');
 const codex=path.join(f.home,'.codex/hooks.json'),before=await readFile(codex,'utf8');
 const claude=path.join(f.home,'.claude/settings.json'),config=JSON.parse(await readFile(claude,'utf8'));config.hooks.UserPromptSubmit[0].hooks[0].timeout=99;await writeFile(claude,JSON.stringify(config));
 assert.throws(()=>f.cli('install'),/edited or duplicated/);assert.equal(await readFile(codex,'utf8'),before);
 await writeFile(path.join(f.home,'.config/code-doctor/settings.json'),'not json');assert.equal(f.hook(),'');assert.throws(()=>f.cli('status','--repo',f.repo),/Invalid JSON/);
});
test('symlink targets and existing user skills are not overwritten',async t=>{
 const f=await fixture(t);const target=path.join(f.dir,'target');await mkdir(target);await symlink(target,path.join(f.home,'.codex'));
 assert.throws(()=>f.cli('install'),/symlink/);await assert.rejects(readFile(path.join(target,'hooks.json')),/ENOENT/);
 await rm(path.join(f.home,'.codex'));await mkdir(path.join(f.home,'.agents/skills/code-doctor'),{recursive:true});
 const file=path.join(f.home,'.agents/skills/code-doctor/SKILL.md');await writeFile(file,'custom skill');
 assert.throws(()=>f.cli('install'),/differs or was edited/);assert.equal(await readFile(file,'utf8'),'custom skill');await assert.rejects(readFile(path.join(f.home,'.codex/hooks.json')),/ENOENT/);
});

test('existing source links to this installation are reused without replacement',async t=>{
 const f=await fixture(t);
 const parent=path.join(f.home,'.agents/skills');await mkdir(parent,{recursive:true});
 const folder=fileURLToPath(new URL('../skills/code-doctor',import.meta.url));
 await symlink(folder,path.join(parent,'code-doctor'));
 f.cli('install');assert.equal(await realpath(path.join(parent,'code-doctor')),await realpath(folder));assert.ok(f.hook());
});

test('custom Claude config directory receives both the hook and discoverable skill',async t=>{
 const f=await fixture(t);f.env.CLAUDE_CONFIG_DIR=path.join(f.home,'custom-claude');f.cli('install','--host','claude');
 assert.ok(JSON.parse(await readFile(path.join(f.env.CLAUDE_CONFIG_DIR,'settings.json'),'utf8')).hooks.UserPromptSubmit.length);
 assert.match(await readFile(path.join(f.env.CLAUDE_CONFIG_DIR,'skills/code-doctor/SKILL.md'),'utf8'),/Automatic guidance/);
 await assert.rejects(readFile(path.join(f.home,'.codex/hooks.json')),/ENOENT/);
});

test('Git roots with trailing spaces are preserved exactly',async t=>{
 const f=await fixture(t),repo=path.join(f.dir,'project with trailing space ');await mkdir(repo);execFileSync('git',['init','-q',repo]);
 f.cli('install');assert.equal(f.cli('status','--repo',repo).repo,repo);assert.ok(f.hook(repo));
 f.cli('disable','--repo',repo);assert.match(f.hook(repo),/Code Doctor — controls only/);
});


test('a non-Git start defers to the actual repository and session controls without scanning or writing projects',async t=>{
 const f=await fixture(t);f.cli('install');
 f.cli('disable','--repo',f.repo,'--scope','session','--session','session-a');
 const context=JSON.parse(f.hook(f.dir)).hookSpecificOutput.additionalContext;
 assert.match(context,/status/);assert.match(context,/--repo ABSOLUTE_TASK_REPO/);assert.match(context,/--session 'session-a'/);
 assert.equal(f.cli('status','--repo',f.repo,'--session','session-a').enabled,false);
 assert.equal(f.cli('status','--repo',f.other,'--session','session-a').enabled,true);
 assert.equal(execFileSync('git',['-C',f.repo,'status','--porcelain'],{encoding:'utf8'}),'');
 f.cli('disable','--scope','global');assert.equal(f.hook(f.dir),'');
 f.cli('enable','--scope','global');assert.ok(f.hook(f.dir));
 assert.equal(f.hook(path.join(f.dir,'missing')),'');
 const file=path.join(f.dir,'file');await writeFile(file,'not a directory');assert.equal(f.hook(file),'');
 assert.equal(f.hook(f.dir,'abc',{hook_event_name:'Stop'}),'');
 await writeFile(path.join(f.home,'.config/code-doctor/settings.json'),'broken');assert.equal(f.hook(f.dir),'');
});


test('disabled targets retain actual session controls and do not suppress a different enabled task',async t=>{
 const f=await fixture(t);f.cli('install');
 const session="conversation-'-$-id";
 f.cli('disable','--repo',f.repo,'--scope','session','--session',session);
 for(const file of ['.codex/hooks.json','.claude/settings.json']){
  const config=JSON.parse(await readFile(path.join(f.home,file),'utf8'));
  const command=config.hooks.UserPromptSubmit[0].hooks[0].command;
  const output=execFileSync('/bin/sh',['-c',command],{env:f.env,encoding:'utf8',input:JSON.stringify({hook_event_name:'UserPromptSubmit',cwd:f.repo,session_id:session,prompt:'Fix the other project'})});
  const context=JSON.parse(output).hookSpecificOutput.additionalContext;
  assert.match(context,/Code Doctor — controls only/);
  assert.ok(context.includes(JSON.stringify(session)));assert.ok(context.includes(JSON.stringify(f.repo)));
  assert.match(context,/'enable'.*'--scope' 'session'/);
  assert.match(context,/status.*--repo ABSOLUTE_TASK_REPO/);
  assert.equal(f.cli('status','--repo',f.repo,'--session',session).disabledBy,'session');
  assert.equal(f.cli('status','--repo',f.other,'--session',session).enabled,true);
 }
 const controls=JSON.parse(f.hook(f.repo,session)).hookSpecificOutput.additionalContext;
 const enable=controls.split('\n').find(line=>line.startsWith('Only when'))?.match(/run (.+?)\. Use the scope/)?.[1];
 assert.ok(enable); execFileSync('/bin/sh',['-c',enable],{env:f.env,stdio:'pipe'});
 assert.match(f.hook(f.repo,session),/automatic development guidance/);
 f.cli('disable','--repo',f.repo);
 assert.match(f.hook(f.repo,session),/'enable'.*'--scope' 'repo'/);
 f.cli('enable','--repo',f.repo,'--scope','session','--session',session);
 assert.equal(f.cli('status','--repo',f.repo,'--session',session).disabledBy,'repo');
 f.cli('disable','--scope','global');assert.equal(f.hook(f.repo,session),'');assert.equal(f.hook(f.dir,session),'');
});
