import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, mkdir, symlink, realpath, readdir } from 'node:fs/promises';
import { tmpdir, devNull } from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createService } from '../src/service.mjs';
const entry = fileURLToPath(new URL('../bin/code-doctor.mjs', import.meta.url));
const git = (cwd,...args) => execFileSync('git',['-C',cwd,...args],{stdio:'pipe'});
const run = (cwd,...args) => spawnSync(process.execPath,[entry,...args,'--repo',cwd],{encoding:'utf8'});
async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(),'code-doctor-integration-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  git(root,'init','-q'); git(root,'config','user.email','test@example.invalid'); git(root,'config','user.name','Test');
  git(root,'config','core.excludesFile',devNull);
  await writeFile(path.join(root,'.gitignore'),'.code-doctor/\n');
  await writeFile(path.join(root,'a.js'),'export const answer = 1;\n');
  git(root,'add','.'); git(root,'commit','-qm','fixture');
  await writeFile(path.join(root,'a.js'),'export const answer = 2;\n');
  return realpath(root);
}
function data(result) {
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}
test('a review exported through MCP opens after disconnect and keeps its original code and order', {timeout:30000}, async t=>{
  const root = await fixture(t);
  const service = await createService(root);
  await writeFile(path.join(root,'b.js'),'const example = "<img src=x onerror=alert(1)>";\n');
  const captured = await service.capture({task:'Review on return'});
  const [primary,secondary] = ['b.js','a.js'].map(file=>captured.units.find(unit=>unit.file === file));
  const planned = await service.plan({reviewId:captured.id, summary:'Review the added input first.', blocks:[
    {id:'input',title:'Input <example>',comment:'Read the input first.',importance:'high',unitIds:[primary.id],
      focus:[{unitId:primary.id,side:'new',startLine:1,endLine:1}]},
    {id:'constant',title:'Existing constant',comment:'Check the supporting change.',importance:'normal',unitIds:[secondary.id]},
  ]});
  const client = new Client({name:'saved-review-test',version:'1.0.0'});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'mcp','--repo',root],stderr:'pipe'}));
  let exported;
  try {
    exported = data(await client.callTool({name:'export_review',arguments:{reviewId:planned.id,lang:'ko'}}));
  } finally { await client.close(); }
  const {file,reviewId} = exported;
  assert.equal(reviewId,planned.id);
  const openedAfterDisconnect = await readFile(file,'utf8');
  assert.match(openedAfterDisconnect,/<html lang="ko">/);
  assert.doesNotMatch(openedAfterDisconnect,/127\.0\.0\.1:\d+\/r\//);
  assert.match(openedAfterDisconnect,/<details id="block-1" open>/);
  assert.ok(openedAfterDisconnect.indexOf('Input &lt;example&gt;') < openedAfterDisconnect.indexOf('Existing constant'));
  assert.match(openedAfterDisconnect,/&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(openedAfterDisconnect,/<(?:script|img)\b/i);
  assert.match(openedAfterDisconnect,/export const answer = 2;/);
  assert.equal(git(root,'check-ignore','-q',file).length,0);
  await writeFile(path.join(root,'a.js'),'export const answer = 3;\n');
  await service.capture();
  const replay = run(root,'export','--review',planned.id,'--lang','ko');
  assert.equal(replay.status,0,replay.stderr);
  assert.equal(JSON.parse(replay.stdout).file,file);
  assert.equal(await readFile(file,'utf8'),openedAfterDisconnect);
});
test('a new task after commits requires an explicit comparison without losing its prior review', {timeout:30000}, async t=>{
  const root = await fixture(t);
  const service = await createService(root);
  const original = await service.capture({task:'First task'});
  git(root,'add','a.js'); git(root,'commit','-qm','first task');
  await writeFile(path.join(root,'b.js'),'export const answer = 3;\n');
  const cli = run(root,'capture','--task','Second task');
  assert.notEqual(cli.status,0); assert.match(cli.stderr,/new task.*base/i);
  const client = new Client({name:'comparison-boundary-test',version:'1.0.0'});
  t.after(()=>client.close());
  await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'mcp','--repo',root],stderr:'pipe'}));
  const rejected = await client.callTool({name:'capture_review',arguments:{task:'Second task'}});
  assert.equal(rejected.isError,true); assert.match(rejected.content[0].text,/new task.*base/i);
  assert.equal((await service.read()).id,original.id);
  const correction = data(await client.callTool({name:'capture_review',arguments:{}}));
  assert.equal(correction.baseCommit,original.baseCommit); assert.equal(correction.task.text,'First task');
  await assert.rejects(()=>service.capture({task:'Second task'}),/new task.*base/i);
  git(root,'add','b.js'); git(root,'commit','-qm','second task');
  await writeFile(path.join(root,'c.js'),'export const answer = 4;\n');
  const next = data(await client.callTool({name:'capture_review',arguments:{task:'Second task',base:'HEAD~1'}}));
  assert.deepEqual([...new Set(next.units.map(unit=>unit.file))].sort(),['b.js','c.js']);
  const fresh = run(root,'capture','--task','Third task','--base','HEAD');
  assert.equal(fresh.status,0,fresh.stderr);
  assert.deepEqual(JSON.parse(fresh.stdout).units.map(unit=>unit.file),['c.js']);
  assert.equal((await service.read({reviewId:original.id})).id,original.id);
});
test('a new explicit task does not inherit unrelated task metadata across CLI and MCP', {timeout:30000}, async t=>{
  const root = await fixture(t);
  await mkdir(path.join(root,'.code-doctor'));
  const contextFile = path.join(root,'.code-doctor','context.json');
  await writeFile(contextFile,JSON.stringify({requirements:['First task requirement']}));
  const firstResult = run(root,'capture','--task','First task','--kind','fix','--issue','issue:first','--context',contextFile);
  assert.equal(firstResult.status,0,firstResult.stderr);
  const first = JSON.parse(firstResult.stdout);
  const client = new Client({name:'task-context-test',version:'1.0.0'});
  t.after(()=>client.close());
  await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'mcp','--repo',root],stderr:'pipe'}));
  assert.deepEqual(data(await client.callTool({name:'capture_review',arguments:{}})).task,first.task);
  assert.deepEqual(data(await client.callTool({name:'capture_review',arguments:{task:'First task'}})).task,first.task);
  const second = data(await client.callTool({name:'capture_review',arguments:{task:'Second task',kind:'experiment'}}));
  assert.deepEqual(second.task,{text:'Second task',kind:'experiment',issue:''});
  assert.equal(second.baseCommit,first.baseCommit);
  assert.deepEqual(data(await client.callTool({name:'read_review',arguments:{reviewId:first.id}})).task,first.task);
  const thirdResult = run(root,'capture','--task','Third task');
  assert.equal(thirdResult.status,0,thirdResult.stderr);
  assert.deepEqual(JSON.parse(thirdResult.stdout).task,{text:'Third task',kind:'change',issue:''});
  const fourth = data(await client.callTool({name:'capture_review',arguments:{task:'Fourth task',kind:'fix',issue:'issue:fourth',context:{requirements:['Fourth task requirement']}}}));
  assert.deepEqual(fourth.task,{text:'Fourth task',kind:'fix',issue:'issue:fourth',context:{requirements:['Fourth task requirement'],acceptanceCriteria:[],references:[]}});
});
test('CLI and actual stdio MCP share source, exact coverage and stale feedback behavior', {timeout:30000}, async t=>{
  const root = await fixture(t);
  const cli = run(root,'capture','--task','값을 바꿔줘','--issue','https://github.com/example/repo/issues/1');
  assert.equal(cli.status,0,cli.stderr);
  const review = JSON.parse(cli.stdout);
  const client = new Client({name:'integration-test',version:'1.0.0'});
  const transport = new StdioClientTransport({command:process.execPath,args:[entry,'mcp','--repo',root],stderr:'pipe'});
  let errors = ''; transport.stderr?.on('data',chunk=>errors+=chunk);
  t.after(()=>client.close()); await client.connect(transport);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(x=>x.name).sort(),['capture_review','export_review','list_feedback','open_review','plan_review','read_block','read_review','read_submitted_feedback','record_feedback','resolve_feedback','select_repository','wait_for_review']);
  const invalidContext = await client.callTool({name:'capture_review',arguments:{context:{references:[{title:'출처',source:'docs/source.md',unexpected:'거절할 값'}]}}});
  assert.equal(invalidContext.isError,true);
  const saved = data(await client.callTool({name:'read_review',arguments:{}}));
  assert.equal(saved.id,review.id); assert.deepEqual(saved.units,review.units);
  const bad = await client.callTool({name:'plan_review',arguments:{reviewId:review.id,summary:'누락',blocks:[]}});
  assert.equal(bad.isError,true); assert.match(bad.content[0].text,/Uncovered/);
  const planned = data(await client.callTool({name:'plan_review',arguments:{reviewId:review.id,summary:'요청한 값 변경',blocks:[{...review.blocks[0],title:'값이 1에서 2로 바뀝니다',comment:'실제 diff에 근거한 설명',importance:'high'}]}}));
  assert.equal(planned.units[0].patch,review.units[0].patch);
  assert.notEqual(planned.id,review.id);
  const oldContext = await client.callTool({name:'record_feedback',arguments:{reviewId:review.id,blockId:planned.blocks[0].id,text:'이전 설명에 대한 의견'}});
  assert.equal(oldContext.isError,true); assert.match(oldContext.content[0].text,/Review changed/);
  const original = '\n    return 3\n\n';
  const feedback = data(await client.callTool({name:'record_feedback',arguments:{reviewId:planned.id,blockId:planned.blocks[0].id,text:original}}));
  assert.equal(feedback.status,'saved-not-sent');
  assert.equal(feedback.text,original);
  assert.equal(JSON.parse(await readFile(feedback.feedbackFile,'utf8')).text,original);
  assert.equal(data(await client.callTool({name:'list_feedback',arguments:{reviewId:planned.id}}))[0].text,original);
  const cliFeedback = run(root,'feedback','--review',planned.id,'--block',planned.blocks[0].id,'--text',original);
  assert.equal(cliFeedback.status,0,cliFeedback.stderr);
  assert.equal(JSON.parse(cliFeedback.stdout).text,original);
  assert.ok(JSON.parse(run(root,'feedbacks','--review',planned.id).stdout).every(item=>item.text===original));
  await writeFile(path.join(root,'a.js'),'export const answer = 3;\n');
  const stale = await client.callTool({name:'record_feedback',arguments:{reviewId:planned.id,blockId:planned.blocks[0].id,text:'이전 코드 의견'}});
  assert.equal(stale.isError,true); assert.match(stale.content[0].text,/Stale review/);
  const invalid = run(root,'feedback','--review',planned.id,'--block',planned.blocks[0].id,'--text','이전 코드 의견');
  assert.notEqual(invalid.status,0); assert.equal(invalid.stdout,''); assert.match(invalid.stderr,/Stale review/);
  const recaptured = data(await client.callTool({name:'capture_review',arguments:{task:'다음 변경'}}));
  assert.notEqual(recaptured.id,review.id);
  assert.equal(errors,'');
});

test('global MCP starts outside Git and selects only the actual task repository', {timeout:30000}, async t=>{
  const first = await fixture(t), second = await fixture(t);
  const outside = await mkdtemp(path.join(tmpdir(),'code-doctor-outside-'));
  t.after(()=>rm(outside,{recursive:true,force:true}));
  const client = new Client({name:'global-repository-test',version:'1.0.0'});
  const transport = new StdioClientTransport({command:process.execPath,args:[entry,'mcp'],cwd:outside,stderr:'pipe'});
  t.after(()=>client.close()); await client.connect(transport);
  const missing = await client.callTool({name:'read_review',arguments:{}});
  assert.equal(missing.isError,true); assert.match(missing.content[0].text,/select_repository/);
  assert.equal((await client.callTool({name:'select_repository',arguments:{repo:'relative'}})).isError,true);
  assert.equal(data(await client.callTool({name:'select_repository',arguments:{repo:first}})).repo,first);
  const captured = data(await client.callTool({name:'capture_review',arguments:{task:'first'}}));
  assert.equal(captured.repoRoot,first);
  assert.equal(data(await client.callTool({name:'select_repository',arguments:{repo:second}})).repo,second);
  const next = data(await client.callTool({name:'capture_review',arguments:{task:'second'}}));
  assert.equal(next.repoRoot,second); assert.notEqual(next.id,captured.id);
  assert.equal(data(await client.callTool({name:'select_repository',arguments:{repo:first}})).repo,first);
  assert.equal(data(await client.callTool({name:'read_review',arguments:{}})).id,captured.id);
});

test('outline CLI/MCP reads preserve every unit and original identity without patches or storage writes', {timeout:30000}, async t=>{
  const root = await fixture(t);
  const base = git(root,'rev-parse','HEAD').toString().trim();
  git(root,'mv','a.js','renamed.js');
  await writeFile(path.join(root,'empty.txt'),'');
  await writeFile(path.join(root,'binary.dat'),Buffer.from([0,1,2,3]));
  await writeFile(path.join(root,'long.js'),'export const additional = true;\n'.repeat(120));
  const service = await createService(root);
  const original = await service.capture({base,task:'이름과 값 변경을 검토한다.',kind:'change',context:{requirements:['모든 변경을 읽는다.'],references:[{title:'요구',source:'issue:fixture',revision:'1'}]}});
  const planned = await service.plan({reviewId:original.id,summary:'중요한 변경부터 읽습니다.',blocks:[...original.blocks].reverse().map(block=>({...block,importance:'high',relation:'requested'}))});
  await service.feedback({reviewId:planned.id,blockId:planned.blocks[0].id,text:'검증용 의견'});
  const folder = path.join(root,'.code-doctor');
  const snapshot = async()=>Promise.all((await readdir(folder,{recursive:true})).filter(file=>file.endsWith('.json')).sort().map(async file=>[file,await readFile(path.join(folder,file),'utf8')]));
  const before = await snapshot();
  const client = new Client({name:'outline-test',version:'1.0.0'});
  t.after(()=>client.close());
  await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'mcp','--repo',root],stderr:'pipe'}));
  const outline = data(await client.callTool({name:'read_review',arguments:{view:'outline'}}));
  assert.deepEqual(JSON.parse(run(root,'read','--view','outline').stdout),outline);
  assert.equal(outline.view,'outline'); assert.equal(outline.id,planned.id); assert.equal(outline.latestReviewId,planned.id);
  assert.equal(outline.freshness.state,'current');
  assert.deepEqual(outline.units,planned.units.map(({patch,...unit})=>unit));
  assert.ok(outline.units.some(unit=>unit.binary)); assert.ok(outline.units.some(unit=>unit.file==='empty.txt'));
  assert.ok(outline.units.some(unit=>unit.previousFile==='a.js')); assert.ok(outline.units.some(unit=>unit.stage==='index')); assert.ok(outline.units.some(unit=>unit.stage==='worktree'));
  assert.deepEqual(outline.blocks,planned.blocks); assert.deepEqual(outline.task,planned.task);
  for (const key of ['repoRoot','base','baseCommit','headCommit','fingerprint']) assert.equal(outline[key],planned[key]);
  assert.equal(outline.sourceStats.unitCount,planned.units.length); assert.ok(outline.sourceStats.fullPatchLines>120);
  assert.ok(Buffer.byteLength(JSON.stringify(outline))<Buffer.byteLength(JSON.stringify(planned)));
  assert.deepEqual(data(await client.callTool({name:'read_review',arguments:{}})),planned);
  assert.deepEqual(JSON.parse(run(root,'read').stdout),planned);
  assert.deepEqual(JSON.parse(run(root,'read','--view','full').stdout),planned);
  const fullBlock = data(await client.callTool({name:'read_block',arguments:{blockId:planned.blocks[0].id,view:'full'}}));
  assert.deepEqual(fullBlock.units,planned.blocks[0].unitIds.map(id=>planned.units.find(unit=>unit.id===id)));
  const oldPlan = data(await client.callTool({name:'read_review',arguments:{reviewId:original.id,view:'outline'}}));
  assert.equal(oldPlan.id,original.id); assert.equal(oldPlan.latestReviewId,planned.id); assert.equal(oldPlan.freshness.state,'current');
  assert.deepEqual(oldPlan.blocks,original.blocks);
  assert.deepEqual(await snapshot(),before);
  assert.equal((await client.callTool({name:'read_review',arguments:{view:'focus'}})).isError,true);
  const invalid = run(root,'read','--view','focus'); assert.notEqual(invalid.status,0); assert.match(invalid.stderr,/full or outline/);
  assert.equal((await client.callTool({name:'read_review',arguments:{reviewId:'review-000000000000000000000000',view:'outline'}})).isError,true);
  const raw = await readFile(path.join(folder,'review.json'),'utf8');
  await writeFile(path.join(folder,'review.json'),JSON.stringify({...planned,units:planned.units.map((unit,i)=>i ? unit : {...unit,patch:unit.patch+'tampered'})}));
  assert.equal((await client.callTool({name:'read_review',arguments:{view:'outline'}})).isError,true,'outline must validate original patches before projecting');
  await writeFile(path.join(folder,'review.json'),raw);
  await writeFile(path.join(root,'renamed.js'),'export const answer = 3;\n');
  git(root,'add','.'); git(root,'commit','-qm','next source revision');
  const revised = await service.capture();
  const archived = data(await client.callTool({name:'read_review',arguments:{reviewId:planned.id,view:'outline'}}));
  assert.deepEqual({...archived,latestReviewId:outline.latestReviewId,freshness:outline.freshness},outline);
  assert.equal(archived.latestReviewId,revised.id); assert.equal(archived.freshness.state,'changed');
  assert.deepEqual(JSON.parse(run(root,'read','--review',planned.id,'--view','outline').stdout),archived);
  assert.deepEqual(await service.read({reviewId:planned.id}),planned);
});

test('compact MCP planning preserves every unit and full saved code', {timeout:30000}, async t=>{
  const root = await fixture(t);
  await writeFile(path.join(root,'long.js'),'export const additional = true;\n'.repeat(120));
  const service = await createService(root);
  const captured = await service.capture({task:'Review all changes.'});
  const client = new Client({name:'compact-plan-test',version:'1.0.0'});
  t.after(()=>client.close());
  await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'mcp','--repo',root],stderr:'pipe'}));
  const compact = data(await client.callTool({name:'plan_review',arguments:{reviewId:captured.id,summary:'Read the changes.',blocks:captured.blocks,response:'compact'}}));
  const full = await service.read({reviewId:compact.id});
  assert.deepEqual(compact,{...full,units:full.units.map(({patch,...unit})=>unit)});
  assert.ok(Buffer.byteLength(JSON.stringify(compact))<Buffer.byteLength(JSON.stringify(full)));
  assert.deepEqual(data(await client.callTool({name:'read_review',arguments:{reviewId:compact.id}})),full);
});

test('oversized MCP results keep saved source and the same connection usable for outline and focused code', {timeout:30000}, async t=>{
  const root = await fixture(t);
  const line = '// '+ 'x'.repeat(90)+'\n';
  const text = line.repeat(Math.ceil(11 * 1024 * 1024 / line.length));
  await writeFile(path.join(root,'large.js'),text);
  const client = new Client({name:'large-result-test',version:'1.0.0'});
  t.after(()=>client.close());
  const errors = []; client.onerror = error=>errors.push(error.message);
  await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'mcp','--repo',root],stderr:'pipe'}));
  const captured = await client.callTool({name:'capture_review',arguments:{task:'큰 변경도 누락 없이 읽는다.'}});
  assert.equal(captured.isError,true);
  const error = JSON.parse(captured.content[0].text); assert.match(error.error,/operation completed/); assert.match(error.error,/outline/);
  const service = await createService(root);
  const saved = await service.read(); assert.equal(saved.id,error.reviewId);
  const large = saved.units.find(unit=>unit.file==='large.js'); assert.ok(Buffer.byteLength(large.patch)>Buffer.byteLength(text)); assert.ok(large.patch.includes('+'+line));
  const outline = data(await client.callTool({name:'read_review',arguments:{reviewId:error.reviewId,view:'outline'}}));
  assert.deepEqual(outline.units,saved.units.map(({patch,...unit})=>unit));
  assert.equal((await client.callTool({name:'read_review',arguments:{}})).isError,true);
  assert.equal((await client.callTool({name:'read_review',arguments:{view:'guide'}})).isError,true,'guide without focus must keep the full code and the same size limit');
  const blocks = saved.blocks.map(block=>block.unitIds.includes(large.id) ? {...block,focus:[{unitId:large.id,side:'new',startLine:1,endLine:2}]} : block);
  const planned = await client.callTool({name:'plan_review',arguments:{reviewId:saved.id,summary:'큰 파일은 실제 두 줄부터 읽습니다.',blocks}});
  assert.equal(planned.isError,true); const plannedId = JSON.parse(planned.content[0].text).reviewId;
  const compact = data(await client.callTool({name:'plan_review',arguments:{reviewId:plannedId,summary:'큰 파일은 실제 두 줄부터 읽습니다.',blocks,response:'compact'}}));
  assert.equal(compact.id,plannedId);
  assert.deepEqual(compact.units,saved.units.map(({patch,...unit})=>unit));
  const blockId = blocks.find(block=>block.unitIds.includes(large.id)).id;
  const focused = data(await client.callTool({name:'read_block',arguments:{reviewId:plannedId,blockId}}));
  const guide = data(await client.callTool({name:'read_review',arguments:{view:'guide'}}));
  assert.equal(guide.id,plannedId);
  assert.deepEqual(guide.blocks.find(block=>block.id===blockId).excerpts,focused.excerpts);
  assert.equal(focused.view,'focus'); assert.deepEqual(focused.excerpts[0].rows.map(row=>row.text),[line.trimEnd(),line.trimEnd()]);
  assert.equal((await client.callTool({name:'read_block',arguments:{reviewId:plannedId,blockId,view:'full'}})).isError,true);
  assert.ok((await client.listTools()).tools.some(tool=>tool.name==='read_review')); assert.deepEqual(errors,[]);
  assert.equal((await service.read()).id,plannedId); assert.equal((await service.read()).units.find(unit=>unit.id===large.id).patch,large.patch);
});

test('CLI setup preserves the existing project and its generated MCP actually reads the repository', async t=>{
  const root = await fixture(t);
  await writeFile(path.join(root,'.mcp.json'),JSON.stringify({mcpServers:{other:{command:'other-mcp'}},note:'keep this'}));
  await mkdir(path.join(root,'.codex'));
  const originalToml = '# existing project setting\nmodel = "keep-model"\n';
  await writeFile(path.join(root,'.codex/config.toml'),originalToml);
  const installed = run(root,'setup','--host','both');
  assert.equal(installed.status,0,installed.stderr);
  const result = JSON.parse(installed.stdout);
  assert.equal(result.status,'configured-not-connected');
  const config = JSON.parse(await readFile(path.join(root,'.mcp.json'),'utf8'));
  assert.equal(config.note,'keep this');
  assert.deepEqual(config.mcpServers.other,{command:'other-mcp'});
  assert.equal(config.mcpServers['code-doctor'].command,process.execPath);
  assert.deepEqual(config.mcpServers['code-doctor'].args,[entry,'mcp','--repo',root]);
  const toml = await readFile(path.join(root,'.codex/config.toml'),'utf8');
  assert.ok(toml.startsWith(originalToml));
  assert.match(toml,/mcp_servers.code-doctor/);
  assert.equal(await readFile(path.join(root,'.agents/skills/code-doctor/SKILL.md'),'utf8'),await readFile(path.join(root,'.claude/skills/code-doctor/SKILL.md'),'utf8'));
  assert.equal(run(root,'setup','--host','both').status,0);
  const {command,args} = config.mcpServers['code-doctor'];
  const client = new Client({name:'installed-project-test',version:'1.0.0'});
  t.after(()=>client.close());
  await client.connect(new StdioClientTransport({command,args,stderr:'pipe'}));
  const review = data(await client.callTool({name:'capture_review',arguments:{task:'설치 후 실제 코드 확인'}}));
  assert.equal(review.repoRoot,root);
  assert.ok(review.units.some(unit=>unit.file==='a.js'));
  const invalidPrivateConfig = '{"private":DO_NOT_LOG_FIXTURE}';
  await writeFile(path.join(root,'.mcp.json'),invalidPrivateConfig);
  const invalid = run(root,'setup','--host','both');
  assert.notEqual(invalid.status,0); assert.equal(invalid.stdout,'');
  assert.match(invalid.stderr,/\.mcp\.json/);
  assert.doesNotMatch(invalid.stderr,/DO_NOT_LOG/);
  assert.equal(await readFile(path.join(root,'.mcp.json'),'utf8'),invalidPrivateConfig);
});

test('local review storage refuses a symlink to another directory', async t=>{
  const root = await fixture(t);
  const outside = await mkdtemp(path.join(tmpdir(),'code-doctor-outside-'));
  t.after(()=>rm(outside,{recursive:true,force:true}));
  await symlink(outside,path.join(root,'.code-doctor'));
  const result = run(root,'capture');
  assert.notEqual(result.status,0); assert.match(result.stderr,/symlink/);
  assert.deepEqual(await readdir(outside),[]);
});

test('one user-linked skill runs the CLI in two projects without project setup or extra inventory', async t=>{
  const skillHome = await mkdtemp(path.join(tmpdir(),'code-doctor-user-skill-'));
  t.after(()=>rm(skillHome,{recursive:true,force:true}));
  const skill = fileURLToPath(new URL('../skills/code-doctor/',import.meta.url));
  for (const host of ['.agents','.claude']) {
    const parent = path.join(skillHome,host,'skills');
    await mkdir(parent,{recursive:true});
    await symlink(skill,path.join(parent,'code-doctor'),'junction');
  }
  for (const host of ['.agents','.claude']) {
    const root = await fixture(t);
    await writeFile(path.join(root,'.gitignore'),'# Keep existing project rules.\n');
    git(root,'add','.gitignore'); git(root,'commit','-qm','No tool-specific tracked ignores');
    git(root,'config','core.excludesFile',devNull);
    const before = git(root,'status','--porcelain=v1').toString();
    const exclude = git(root,'rev-parse','--path-format=absolute','--git-path','info/exclude').toString().replace(/\n$/,'');
    const existing = await readFile(exclude,'utf8');
    await writeFile(exclude,existing+(existing.endsWith('\n') ? '' : '\n')+'/.code-doctor/\n');
    assert.equal((await readFile(exclude,'utf8')).slice(0,existing.length),existing);
    git(root,'check-ignore','-q','.code-doctor/review.json');
    const launcher = path.join(skillHome,host,'skills/code-doctor/scripts/code-doctor.mjs');
    const invoke = (...args)=>JSON.parse(execFileSync(process.execPath,[launcher,...args,'--repo',root],{encoding:'utf8'}));
    assert.equal(invoke('doctor').repo,root);
    const review = invoke('capture','--task','Read the application change');
    assert.equal(review.repoRoot,root);
    assert.deepEqual(review.units.map(unit=>unit.file),['a.js']);
    assert.equal(git(root,'status','--porcelain=v1').toString(),before);
    assert.deepEqual((await readdir(root)).sort(),['.code-doctor','.git','.gitignore','a.js']);
  }
});

test('installed CLI and MCP preserve a repository name ending in whitespace instead of using its sibling', async t=>{
  const parent = await fixture(t);
  const root = path.join(parent,'project ');
  const sibling = path.join(parent,'project');
  for (const directory of [root,sibling]) {
    await mkdir(directory); git(directory,'init','-q');
    git(directory,'config','user.email','test@example.invalid'); git(directory,'config','user.name','Test');
    await writeFile(path.join(directory,'.gitignore'),'.code-doctor/\n.mcp.json\n.claude/\n');
    await writeFile(path.join(directory,'value.js'),'export const value = 1;\n');
    git(directory,'add','.'); git(directory,'commit','-qm','fixture');
  }
  await writeFile(path.join(root,'value.js'),'export const value = 2;\n');
  await writeFile(path.join(sibling,'value.js'),'export const value = 99;\n');
  const installed = run(root,'setup','--host','claude');
  assert.equal(installed.status,0,installed.stderr);
  assert.equal(JSON.parse(installed.stdout).repo,root);
  assert.deepEqual((await readdir(sibling)).sort(),['.git','.gitignore','value.js']);
  const config = JSON.parse(await readFile(path.join(root,'.mcp.json'),'utf8'));
  const client = new Client({name:'whitespace-repository-test',version:'1.0.0'});
  t.after(()=>client.close());
  await client.connect(new StdioClientTransport({...config.mcpServers['code-doctor'],stderr:'pipe'}));
  const review = data(await client.callTool({name:'capture_review',arguments:{task:'지정한 저장소만 읽기'}}));
  assert.equal(review.repoRoot,root);
  assert.equal(review.units.length,1);
  assert.match(review.units[0].patch,/value = 2/);
  assert.doesNotMatch(review.units[0].patch,/value = 99/);
  const read = run(root,'read');
  assert.equal(read.status,0,read.stderr); assert.equal(JSON.parse(read.stdout).id,review.id);
  assert.deepEqual((await readdir(sibling)).sort(),['.git','.gitignore','value.js']);
});

test('review, temporary and feedback destinations must each be ignored and untracked', async t=>{
  for (const exception of ['review.json','*.tmp']) {
    const root = await fixture(t);
    await writeFile(path.join(root,'.gitignore'),`.code-doctor/*\n!.code-doctor/${exception}\n`);
    const result = run(root,'capture');
    assert.notEqual(result.status,0); assert.match(result.stderr,/without exceptions/);
    assert.match(result.stderr,/local info\/exclude/); assert.doesNotMatch(result.stderr,/\.gitignore/);
    assert.deepEqual(await readdir(path.join(root,'.code-doctor')),[]);
  }
  const root = await fixture(t);
  await writeFile(path.join(root,'.gitignore'),'.code-doctor/*\n!.code-doctor/feedback-*.json\n');
  const captured = run(root,'capture'); assert.equal(captured.status,0,captured.stderr);
  const review = JSON.parse(captured.stdout);
  const feedback = run(root,'feedback','--review',review.id,'--block',review.blocks[0].id,'--text','검토 의견');
  assert.notEqual(feedback.status,0); assert.match(feedback.stderr,/without exceptions/);
  assert.equal((await readdir(path.join(root,'.code-doctor'))).filter(name=>name.startsWith('feedback-')).length,0);
  git(root,'add','-f','.code-doctor/review.json');
  const tracked = run(root,'capture');
  assert.notEqual(tracked.status,0); assert.match(tracked.stderr,/must not be tracked/);
  assert.equal(JSON.parse(await readFile(path.join(root,'.code-doctor/review.json'),'utf8')).id,review.id);
});

test('Git bookkeeping alone cannot mark feedback addressed', {timeout:60000}, async t=>{
  for (const scenario of ['empty commit', 'base alias', 'stage move', 'new file staged', 'partial staging', 'split hunk staging']) await t.test(scenario, async t=>{
    const root = await fixture(t);
    if (scenario === 'partial staging' || scenario === 'split hunk staging') {
      const lines = Array.from({length:40},(_,index)=>`line ${index + 1}`);
      await writeFile(path.join(root,'a.js'),lines.join('\n')+'\n');
      git(root,'add','a.js'); git(root,'commit','-qm','long file');
      lines[1]='change one'; lines[scenario === 'partial staging' ? 35 : 5]='change two';
      await writeFile(path.join(root,'a.js'),lines.join('\n')+'\n');
    }
    if (scenario === 'new file staged') await writeFile(path.join(root,'b.js'),'export const value = 2;\n');
    const service = await createService(root);
    const original = await service.capture({task:'Fix the answer'});
    const opinion = await service.feedback({reviewId:original.id,blockId:original.blocks[0].id,text:'Change answer to 3'});
    if (scenario === 'empty commit' || scenario === 'base alias') git(root,'commit','--allow-empty','-qm','bookkeeping');
    if (scenario === 'stage move') git(root,'add','a.js');
    if (scenario === 'new file staged') git(root,'add','b.js');
    if (scenario === 'partial staging') execFileSync('git',['-C',root,'add','-p','a.js'],{input:'y\nn\n',stdio:['pipe','pipe','pipe']});
    if (scenario === 'split hunk staging') execFileSync('git',['-C',root,'add','-p','a.js'],{input:'s\ny\nn\n',stdio:['pipe','pipe','pipe']});
    const revised = await service.capture(scenario === 'base alias' ? {base:'HEAD^'} : {});
    assert.notEqual(revised.fingerprint,original.fingerprint);
    await assert.rejects(()=>service.resolve({feedbackId:opinion.id,expectedVersion:1,reviewId:revised.id,resolution:'addressed',note:'No code correction'}),/Source has not changed/);
    if (scenario === 'empty commit') {
      const cli = run(root,'resolve','--feedback',opinion.id,'--version','1','--review',revised.id,'--resolution','addressed','--note','No code correction');
      assert.notEqual(cli.status,0); assert.match(cli.stderr,/Source has not changed/);
      const client = new Client({name:'unchanged-source-test',version:'1.0.0'});
      t.after(()=>client.close());
      await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'mcp','--repo',root],stderr:'pipe'}));
      const rejected = await client.callTool({name:'resolve_feedback',arguments:{feedbackId:opinion.id,expectedVersion:1,reviewId:revised.id,resolution:'addressed',note:'No code correction'}});
      assert.equal(rejected.isError,true); assert.match(rejected.content[0].text,/Source has not changed/);
    }
    assert.equal((await service.feedbacks({reviewId:original.id}))[0].state,'pending');
    assert.equal((await service.read({reviewId:original.id})).id,original.id);
    await writeFile(path.join(root,'a.js'),'export const answer = 3;\n');
    const corrected = await service.capture();
    assert.equal((await service.resolve({feedbackId:opinion.id,expectedVersion:1,reviewId:corrected.id,resolution:'addressed',note:'Answer changed to 3'})).state,'addressed');
  });
  await t.test('different comparison commit', async t=>{
    const root = await fixture(t), service = await createService(root);
    const original = await service.capture({task:'Fix the answer'});
    const opinion = await service.feedback({reviewId:original.id,blockId:original.blocks[0].id,text:'Change answer to 3'});
    git(root,'add','a.js'); git(root,'commit','-qm','existing change');
    const reset = await service.capture({base:'HEAD'});
    await assert.rejects(()=>service.resolve({feedbackId:opinion.id,expectedVersion:1,reviewId:reset.id,resolution:'addressed',note:'Changed comparison only'}),/different comparison commits/);
    assert.equal((await service.feedbacks({reviewId:original.id}))[0].state,'pending');
  });
  const root = await fixture(t), service = await createService(root);
  const review = await service.capture({task:'Dismiss an opinion'});
  const opinion = await service.feedback({reviewId:review.id,blockId:review.blocks[0].id,text:'Do not apply this'});
  assert.equal((await service.resolve({feedbackId:opinion.id,expectedVersion:1,reviewId:review.id,resolution:'dismissed',note:'Explicitly declined'})).state,'dismissed');
});

test('recapture pins the original comparison commit across commits and only explicit base resets it', {timeout:30000}, async t=>{
  const root = await fixture(t);
  const service = await createService(root);
  const original = await service.capture({task:'값을 3으로 고친다.'});
  const opinion = await service.feedback({reviewId:original.id,blockId:original.blocks[0].id,text:'3으로 고쳐줘.'});
  await writeFile(path.join(root,'a.js'),'export const answer = 3;\n');
  git(root,'add','a.js'); git(root,'commit','-qm','correct answer');
  const captured = run(root,'capture'); assert.equal(captured.status,0,captured.stderr);
  const revised = JSON.parse(captured.stdout);
  assert.equal(revised.base,'HEAD'); assert.equal(revised.baseCommit,original.baseCommit);
  assert.notEqual(revised.headCommit,original.headCommit);
  assert.equal(revised.units.length,1); assert.match(revised.units[0].patch,/\+export const answer = 3/);
  assert.match((await service.read({reviewId:original.id})).units[0].patch,/\+export const answer = 2/);
  const plan = await service.plan({reviewId:revised.id,summary:'커밋한 수정도 읽습니다.',blocks:revised.blocks});
  assert.equal((await service.capture()).id,plan.id);
  assert.equal((await service.block()).freshness.state,'current');
  await service.feedback({reviewId:plan.id,blockId:plan.blocks[0].id,text:'새 코드에 대한 의견'});
  const resolved = await service.resolve({feedbackId:opinion.id,expectedVersion:1,reviewId:plan.id,resolution:'addressed',note:'커밋한 변경의 실제 새 값 3을 확인했다.'});
  assert.equal(resolved.resolvedReviewId,plan.id);
  const reset = await service.capture({base:'HEAD',task:'다음 작업'});
  assert.equal(reset.baseCommit,revised.headCommit); assert.deepEqual(reset.units,[]);
});

test('native CLI/MCP cycle retains context, archived code and exact feedback through correction and re-review', {timeout:30000}, async t=>{
  const root = await fixture(t);
  git(root,'branch','review-base');
  const baseCommit = git(root,'rev-parse','HEAD').toString().trim();
  await mkdir(path.join(root,'.code-doctor'));
  const context = {requirements:['요청한 값만 바꾼다.'],acceptanceCriteria:['새 값이 3이다.'],references:[{title:'작업 요구',source:'issue:fixture/3',revision:'1'}]};
  const contextFile = path.join(root,'.code-doctor/context-input.json');
  await writeFile(contextFile,JSON.stringify(context));
  const capture = run(root,'capture','--base','review-base','--task','검증용: 값을 고친다.','--kind','fix','--context',contextFile);
  assert.equal(capture.status,0,capture.stderr);
  const initial = JSON.parse(capture.stdout);
  const service = await createService(root);
  const planned = await service.plan({reviewId:initial.id,summary:'값 변경을 확인합니다.',blocks:initial.blocks.map(block=>({...block,relation:'requested',comment:'요구한 값 변경입니다.'}))});
  assert.deepEqual(planned.task.context,context);
  assert.equal((await service.capture()).id,planned.id,'unchanged recapture must retain the agent plan');
  const block = JSON.parse(run(root,'block','--review',planned.id,'--block',planned.blocks[0].id).stdout);
  assert.equal(block.position.total,planned.blocks.length); assert.equal(block.freshness.state,'current');
  const originalSource = {repoRoot:root,base:'review-base',baseCommit,headCommit:baseCommit,fingerprint:planned.fingerprint};
  assert.deepEqual(block.source,originalSource);
  assert.match(block.units[0].patch,/answer = 2/);
  const client = new Client({name:'cycle-test',version:'1.0.0'});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'mcp','--repo',root],stderr:'pipe'}));
  t.after(()=>client.close());
  assert.deepEqual(data(await client.callTool({name:'read_block',arguments:{reviewId:planned.id,blockId:block.block.id}})),block);
  const opinion = data(await client.callTool({name:'record_feedback',arguments:{reviewId:planned.id,blockId:block.block.id,text:'[검증용 의견] 값을 3으로 고쳐 주세요.'}}));
  assert.equal(opinion.version,1); assert.equal(opinion.state,'pending');
  const pending = data(await client.callTool({name:'list_feedback',arguments:{}}));
  assert.equal(pending[0].id,opinion.id); assert.equal(pending[0].text,opinion.text);
  await assert.rejects(()=>service.resolve({feedbackId:opinion.id,expectedVersion:1,reviewId:planned.id,resolution:'addressed',note:'수정했습니다.'}),/Source has not changed/);
  await writeFile(path.join(root,'a.js'),'export const answer = 3;\n');
  git(root,'add','a.js'); git(root,'commit','-qm','correct answer');
  assert.equal((await service.state()).freshness.state,'changed');
  const recapture = run(root,'capture'); assert.equal(recapture.status,0,recapture.stderr);
  const revised = JSON.parse(recapture.stdout);
  assert.deepEqual(revised.task,planned.task); assert.equal(revised.base,planned.base);
  assert.notEqual(revised.fingerprint,planned.fingerprint);
  const old = data(await client.callTool({name:'read_review',arguments:{reviewId:planned.id}}));
  assert.match(old.units[0].patch,/answer = 2/); assert.equal(old.id,planned.id);
  const archivedBlock = JSON.parse(run(root,'block','--review',planned.id,'--block',block.block.id).stdout);
  assert.deepEqual(data(await client.callTool({name:'read_block',arguments:{reviewId:planned.id,blockId:block.block.id}})),archivedBlock);
  assert.deepEqual(archivedBlock.source,originalSource);
  assert.equal(archivedBlock.latestReviewId,revised.id); assert.equal(archivedBlock.freshness.state,'changed');
  assert.match(archivedBlock.units[0].patch,/answer = 2/);
  const revisedBlock = JSON.parse(run(root,'block').stdout);
  assert.deepEqual(data(await client.callTool({name:'read_block',arguments:{}})),revisedBlock);
  assert.deepEqual(revisedBlock.source,{...originalSource,headCommit:git(root,'rev-parse','HEAD').toString().trim(),fingerprint:revised.fingerprint});
  assert.notEqual(revisedBlock.source.headCommit,originalSource.headCommit);
  assert.equal(revisedBlock.freshness.state,'current'); assert.match(revisedBlock.units[0].patch,/answer = 3/);
  const resolved = data(await client.callTool({name:'resolve_feedback',arguments:{feedbackId:opinion.id,expectedVersion:1,reviewId:revised.id,resolution:'addressed',note:'실제 fixture의 answer를 3으로 수정했고 새 diff에서 확인했습니다.'}}));
  assert.equal(resolved.state,'addressed'); assert.equal(resolved.version,2); assert.equal(resolved.resolvedReviewId,revised.id);
  assert.deepEqual(data(await client.callTool({name:'list_feedback',arguments:{}})),[]);
  const duplicated = await client.callTool({name:'resolve_feedback',arguments:{feedbackId:opinion.id,expectedVersion:1,reviewId:revised.id,resolution:'dismissed',note:'예전 처리 요청'}});
  assert.equal(duplicated.isError,true); assert.match(duplicated.content[0].text,/Feedback changed/);
  const state = await service.state(); assert.equal(state.previousReviewId,planned.id);
  assert.equal(state.feedbacks[0].reviewId,planned.id);
  const archived = await service.state({reviewId:planned.id}); assert.equal(archived.latestReviewId,revised.id);
});

test('concurrent writers fail visibly and feedback cannot be resolved under another task', async t=>{
  const root = await fixture(t);
  const a = await createService(root), b = await createService(root);
  const review = await a.capture({task:'원래 작업'});
  const opinion = await a.feedback({reviewId:review.id,blockId:review.blocks[0].id,text:'[검증용] 원래 작업 의견'});
  const results = await Promise.allSettled([a.plan({reviewId:review.id,summary:'계획 A',blocks:review.blocks}),b.plan({reviewId:review.id,summary:'계획 B',blocks:review.blocks})]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.match(results.find(r=>r.status==='rejected').reason.message,/busy|Review changed/);
  const otherTask = await a.capture({task:'다른 목표'});
  await assert.rejects(()=>a.resolve({feedbackId:opinion.id,expectedVersion:1,reviewId:otherTask.id,resolution:'dismissed',note:'다른 작업에서 정리'}),/another task context/);
  assert.equal((await a.feedbacks({state:'pending'})).length,1);
  assert.equal((await a.read()).id,otherTask.id);
});

test('archive paths refuse symlinks and ignore exceptions before writing any private patch', async t=>{
  const root = await fixture(t);
  await writeFile(path.join(root,'.gitignore'),'.code-doctor/*\n!.code-doctor/reviews/\n!.code-doctor/reviews/*.json\n');
  const service = await createService(root);
  await assert.rejects(()=>service.capture(),/without exceptions/);
  assert.deepEqual(await readdir(path.join(root,'.code-doctor/reviews')),[]);
  await assert.rejects(()=>readFile(path.join(root,'.code-doctor/review.json')),/ENOENT/);
  await writeFile(path.join(root,'.gitignore'),'.code-doctor/\n');
  const positive = await service.capture(); assert.ok(positive.id);
  const other = await fixture(t);
  const outside = await mkdtemp(path.join(tmpdir(),'code-doctor-archive-outside-'));
  t.after(()=>rm(outside,{recursive:true,force:true}));
  await mkdir(path.join(other,'.code-doctor'));
  await symlink(outside,path.join(other,'.code-doctor/reviews'));
  await assert.rejects(()=>(async()=> (await createService(other)).capture())(),/symlink/);
  assert.deepEqual(await readdir(outside),[]);
});

test('doctor identifies a retained writer lock and never removes it automatically', async t=>{
  const root = await fixture(t);
  await mkdir(path.join(root,'.code-doctor/write.lock'),{recursive:true});
  await writeFile(path.join(root,'.code-doctor/write.lock/owner.json'),'');
  const starting = run(root,'capture'); assert.match(starting.stderr,/busy/);
  assert.equal(JSON.parse(run(root,'doctor').stdout).storage.lock.pid,null);
  await writeFile(path.join(root,'.code-doctor/write.lock/owner.json'),JSON.stringify({pid:process.pid,createdAt:'2026-10-22T00:00:00.000Z'}));
  const capture = run(root,'capture');
  assert.notEqual(capture.status,0); assert.match(capture.stderr,new RegExp(`owner PID ${process.pid}`));
  const doctor = run(root,'doctor'); assert.equal(doctor.status,0,doctor.stderr);
  assert.equal(JSON.parse(doctor.stdout).storage.lock.pid,process.pid);
  assert.ok(await readFile(path.join(root,'.code-doctor/write.lock/owner.json')));
  await rm(path.join(root,'.code-doctor/write.lock'),{recursive:true});
  const recovered = run(root,'capture'); assert.equal(recovered.status,0,recovered.stderr);
});
