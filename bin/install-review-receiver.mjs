// Explicit user installation. Ordinary package installation never starts a service.
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {access,mkdir,readFile,realpath,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {directory,receiverConfig} from '../src/deferred-link.mjs';

const {values} = parseArgs({options:{codex:{type:'string'},node:{type:'string'}}});
if (process.platform!=='darwin' || !values.codex || !path.isAbsolute(values.codex)) throw new Error('Run on macOS with --codex /absolute/path/to/codex.');
const node = values.node ?? process.execPath;
if (await realpath(node)!==await realpath(process.execPath)) throw new Error('Use the current Node runtime or its stable alias.');
await access(values.codex,1);
await mkdir(directory,{recursive:true,mode:0o700});
let config = await receiverConfig();
if (!config) {
  const socket = createServer();
  await new Promise((resolve,reject)=>{socket.on('error',reject);socket.listen(0,'127.0.0.1',resolve);});
  const port = socket.address().port;
  await new Promise(resolve=>socket.close(resolve));
  config = {port,key:randomBytes(32).toString('hex'),codex:values.codex};
  await writeFile(path.join(directory,'deferred.json'),JSON.stringify(config)+'\n',{flag:'wx',mode:0o600});
}
if (values.codex!==config.codex) throw new Error('The existing receiver uses a different Codex executable.');
const label = 'io.github.presentjay.code-doctor.review';
const domain = 'gui/'+process.getuid();
const xml = s => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const script = fileURLToPath(new URL('./review-receiver.mjs',import.meta.url));
const agents = path.join(homedir(),'Library','LaunchAgents');
await mkdir(agents,{recursive:true});
const plist = path.join(agents,label+'.plist');
const content = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(script)}</string></array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path.dirname(node))}:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardErrorPath</key><string>${xml(path.join(directory,'receiver.log'))}</string>
</dict></plist>\n`;
const prev = await readFile(plist,'utf8').catch(e=>{if(e.code!=='ENOENT') throw e;});
if (prev && prev!==content) throw new Error('Existing launch agent differs. Inspect it before changing it.');
if (!prev) await writeFile(plist,content,{flag:'wx',mode:0o600});
const ctl = args => execFileSync('/bin/launchctl',args,{stdio:'pipe'});
let loaded=true;
try {ctl(['print',domain+'/'+label]);} catch {loaded=false;}
if (!loaded) ctl(['bootstrap',domain,plist]);
else ctl(['kickstart','-k',domain+'/'+label]);
for(let attempt=0;attempt<60;attempt++){
  try {const r=await fetch('http://127.0.0.1:'+config.port+'/health',{signal:AbortSignal.timeout(500)});if(await r.text()==='Code Doctor ready'){console.log('Local Code Doctor receiver ready.');process.exit(0);}} catch {}
  await new Promise(resolve=>setTimeout(resolve,200));
}
throw new Error('The receiver did not respond. Check the local Code Doctor receiver log.');
