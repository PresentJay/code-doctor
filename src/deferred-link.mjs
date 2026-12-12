import {createCipheriv, createDecipheriv, createHash, randomBytes} from 'node:crypto';
import {lstat, readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';

export const directory = path.join(homedir(), '.config', 'code-doctor');
export const receiptKey = ({repo,session,reviewId}) =>
  createHash('sha256').update(JSON.stringify([repo,session,reviewId])).digest('hex');
export const receiptDirectory = path.join(directory,'receipts');
export const sessionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function receiverConfig() {
  const file = path.join(directory, 'deferred.json');
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('Review receiver config must be private.');
    const value = JSON.parse(await readFile(file,'utf8'));
    if (!/^[0-9a-f]{64}$/.test(value.key) || !Number.isInteger(value.port) || value.port < 1024 || value.port > 65535 || !path.isAbsolute(value.codex)) throw new Error('Invalid review receiver config.');
    return value;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export function reviewUrl(config, ticket) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',Buffer.from(config.key,'hex'),iv);
  const bytes = Buffer.concat([cipher.update(JSON.stringify(ticket),'utf8'),cipher.final()]);
  const token = Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64url');
  return 'http://127.0.0.1:'+config.port+'/r/'+token;
}
export function readTicket(config, token) {
  if (!/^[A-Za-z0-9_-]{45,8192}$/.test(token)) throw new Error('Invalid link.');
  const bytes = Buffer.from(token,'base64url');
  const cipher = createDecipheriv('aes-256-gcm',Buffer.from(config.key,'hex'),bytes.subarray(0,12));
  cipher.setAuthTag(bytes.subarray(12,28));
  const ticket = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)),cipher.final()]).toString());
  if (!path.isAbsolute(ticket.repo) || !sessionPattern.test(ticket.session) || !/^review-[0-9a-f]{24}$/.test(ticket.reviewId)) throw new Error('Invalid review target.');
  return ticket;
}
