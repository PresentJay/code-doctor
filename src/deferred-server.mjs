import http from 'node:http';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {lstat,mkdir,readFile,writeFile,rename,realpath} from 'node:fs/promises';
import {createService} from './service.mjs';
import {automaticStatus,statusAtRoot} from './automatic.mjs';
import {renderReviewPage} from './review-page.mjs';
import {receiptDirectory,receiptKey,readTicket,reviewUrl} from './deferred-link.mjs';
import {declinedSubmission,savedOpinion,savedReview} from './saved-review.mjs';
import {checkRecipient,queueCorrection} from './codex-delivery.mjs';

const error = (status,message) => Object.assign(new Error(message),{status});
const readReceipt = file => readFile(file,'utf8').then(JSON.parse).catch(err=>{
  if (err.code === 'ENOENT') return null;
  throw err;
});
async function saveReceipt(file, receipt) {
  const tmp = file+'.'+randomUUID()+'.tmp';
  await writeFile(tmp,JSON.stringify(receipt),{mode:0o600,flag:'wx'});
  await rename(tmp,file);
}

async function readComments(req, review) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') throw error(415,'Expected a review form.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 512*1024) throw error(413,'Review is too large.');
    chunks.push(chunk);
  }
  const fields = new URLSearchParams(Buffer.concat(chunks).toString());
  const notes = new Map();
  for (const [id,text] of fields) {
    if (!review.blocks.some(b=>b.id===id) || notes.has(id) || text.length>8000 || text.includes('\0')) throw error(400,'Invalid review comment.');
    notes.set(id,text);
  }
  const comments = [...notes].filter(([,text])=>text.trim());
  if (comments.length>100) throw error(400,'Submit at most 100 comments at once.');
  return Object.fromEntries(comments);
}

export async function startReceiver(config, {storage=receiptDirectory, check=checkRecipient, deliver=queueCorrection, status:checkStatus} = {}) {
  await mkdir(storage,{recursive:true,mode:0o700});
  const locks = new Set();
  const origin = 'http://127.0.0.1:'+config.port;
  const server = http.createServer(async (req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','same-origin');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    try {
      if (req.headers.host !== '127.0.0.1:'+config.port || (req.headers.origin && req.headers.origin!==origin)) throw error(403,'Invalid origin.');
      if (req.method==='GET' && req.url==='/health') {res.end('Code Doctor ready');return;}
      const match = /^\/r\/([A-Za-z0-9_-]+)$/.exec(req.url);
      let ticket;
      try { ticket = readTicket(config,match?.[1] ?? ''); } catch { throw error(404,'Unknown review link.'); }
      if (req.method!=='GET' && req.method!=='POST') throw error(405,'Unsupported method.');
      if (req.method==='POST' && req.headers.origin!==origin) throw error(403,'Invalid form origin.');
      if (await realpath(ticket.repo)!==ticket.repo) throw error(403,'Local reviews are disabled or the repository has moved.');
      const dotGit = await lstat(path.join(ticket.repo,'.git'));
      if (!dotGit.isFile() && !dotGit.isDirectory()) throw error(403,'Invalid review checkout.');
      const status = await (checkStatus ?? (dotGit.isFile() ? statusAtRoot : automaticStatus))(ticket);
      if (!status.enabled || !status.localViewer || status.repo!==ticket.repo) throw error(403,'Local reviews are disabled or the repository has moved.');
      const service = dotGit.isDirectory() ? await createService(ticket.repo) : null;
      const review = service ? await service.read({reviewId:ticket.reviewId}) : await savedReview(ticket.repo,ticket.reviewId);
      const key = receiptKey(ticket);
      const file = path.join(storage,key+'.json');
      let receipt = await readReceipt(file);
      let options = {form:true,message:'Submit feedback here to continue the original Codex chat.'};
      const html = (code=200)=>{
        res.writeHead(code,{'Content-Type':'text/html; charset=utf-8'});
        res.end(renderReviewPage(review,ticket.lang,options));
      };
      if (req.method==='POST') {
        if (locks.has(key)) throw error(409,'A submission is in progress.');
        locks.add(key);
        try {
          // Recheck after taking the lock: another tab may have finished while this request read the receipt.
          receipt = await readReceipt(file);
          if (!receipt) {
            const notes = await readComments(req,review);
            const comments = Object.entries(notes);
            if (!comments.length) await saveReceipt(file,{state:'empty'});
            else {
              const current = service ? await service.read({reviewId:review.id,view:'outline'}) : null;
              const stale = current ? current.latestReviewId!==review.id || current.freshness.state!=='current'
                : (await savedReview(ticket.repo,ticket.reviewId,true)).id!==review.id;
              if (stale) {
                options = {message:'This review changed. Open the latest review in the original chat.',notes,form:true};html(409);return;
              }
              try {
                await check(config,ticket);
                let batch;
                if (service) {
                  const items = [];
                  for (const [blockId,text] of comments) {
                    const opinion = await service.feedback({reviewId:review.id,blockId,text});
                    items.push({id:opinion.id,version:opinion.version});
                  }
                  batch = await service.submit({session:ticket.session,reviewId:review.id,items});
                } else {
                  batch = {id:randomUUID(),deferred:true,items:comments.map(([blockId,text])=>({id:randomUUID(),version:1,blockId,text}))};
                }
                // Persist before queueing. A crash after Codex accepts the request must not enqueue it again.
                receipt = {state:'unconfirmed',items:batch.items,...(batch.deferred ? {batchId:batch.id} : {})};
                await saveReceipt(file,receipt);
                try { await deliver(config,ticket,batch); await saveReceipt(file,{...receipt,state:'queued'}); }
                catch { /* The queue may already contain this batch. Show its original chat. */ }
              } catch {
                options = {form:true,notes,message:'Could not send this review. Your text is below.'};html(503);return;
              }
            }
          }
          res.writeHead(303,{Location:req.url});res.end();return;
        } finally { locks.delete(key); }
      }
      if (receipt?.state==='empty') options = {message:'Review complete. No changes requested. You can close this page.'};
      else if (receipt) {
        const opinions = service ? await service.feedbacks({reviewId:review.id})
          : (await Promise.all(receipt.items.map(item=>savedOpinion(review,item)))).filter(Boolean);
        const resolved = receipt.items.map(item=>opinions.find(row=>row.id===item.id && row.version===item.version+1 && ['addressed','dismissed'].includes(row.state)));
        const revision = resolved[0]?.resolvedReviewId;
        options = {refresh:receipt.state==='queued',message:receipt.state==='queued'
          ? 'Feedback is queued in the original Codex chat. If Codex asks for permission, open that chat. The result will appear here.'
          : 'Feedback was saved. Delivery is unconfirmed. Check the original chat before sending anything else.',
          link:'codex://threads/'+ticket.session,linkLabel:'Open original chat'};
        if (!service && await declinedSubmission(ticket.repo,key)) {
          options = {message:'This review changed. Open the latest review in the original chat.',link:'codex://threads/'+ticket.session,linkLabel:'Open original chat'};
        }
        if (revision && resolved.every(row=>row?.resolvedReviewId===revision)) {
          if (!service) await savedReview(ticket.repo,revision);
          options = revision===review.id ? {message:'Your feedback has been reviewed. See the outcome beside each comment.'}
            : {message:'Your feedback has been reviewed. The revised code is ready.',link:reviewUrl(config,{...ticket,reviewId:revision}),linkLabel:'View revised code'};
          options.outcomes = resolved;
        }
      }
      html();
    } catch (err) {
      if (!res.headersSent) res.writeHead(err.status ?? 400,{'Content-Type':'text/plain; charset=utf-8'});
      res.end(err.status ? err.message : 'Could not open this review.');
    }
  });
  server.requestTimeout=15000;
  server.headersTimeout=10000;
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(config.port,'127.0.0.1',resolve);});
  return server;
}
