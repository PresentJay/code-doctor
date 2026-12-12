import {constants} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import path from 'node:path';
import {validateReview} from './review.mjs';

// A linked checkout can keep its Git metadata outside the receiver's readable folders.
// Only read private artifacts by exact identity here. All repository writes still go through Git.
async function privateJson(root, parts) {
  let file = root;
  try {
    for (const part of ['.code-doctor',...parts.slice(0,-1)]) {
      file = path.join(file,part);
      const info = await lstat(file);
      if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022)) throw new Error('Invalid review directory.');
    }
    const handle = await open(path.join(file,parts.at(-1)),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('Invalid private review file.');
      return JSON.parse(await handle.readFile('utf8'));
    } finally { await handle.close(); }
  } catch (err) { if (err.code==='ENOENT') return null; throw err; }
}

export async function savedReview(repo,id,latest=false) {
  if (!/^review-[0-9a-f]{24}$/.test(id)) throw new Error('Invalid review ID.');
  const review = await privateJson(repo,latest ? ['review.json'] : ['reviews',id+'.json']);
  if (!review || review.repoRoot!==repo || (!latest && review.id!==id) || !validateReview(review).valid) throw new Error('Invalid saved review.');
  return review;
}

export async function savedOpinion(review,item) {
  if (!/^[0-9a-f-]{36}$/.test(item.id)) throw new Error('Invalid opinion ID.');
  const row = await privateJson(review.repoRoot,['feedback-'+item.id+'.json']);
  if (row && (row.repoRoot!==review.repoRoot || row.id!==item.id || row.reviewId!==review.id || row.fingerprint!==review.fingerprint)) throw new Error('Opinion does not belong to this review.');
  return row;
}

export async function declinedSubmission(root,key) {
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('Invalid receipt ID.');
  return (await privateJson(root,['stale-'+key+'.json']))?.state==='changed';
}
