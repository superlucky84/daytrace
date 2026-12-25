import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GhError, gitBlobSha, type Transport } from '../../src/sync/gh-api.js';

/**
 * In-memory GitHub with the Contents, Trees and Blobs endpoints. Writes are checked like
 * the real API: 422 when an existing file is sent without its SHA, 409 when the SHA is old.
 */
export function github(repo: string, options: { trees?: boolean } = {}) {
  const files = new Map<string, Buffer>();
  const counts = { get: 0, put: 0 };
  const calls: string[] = [];
  const commits: { file: string; message: string }[] = [];
  const rejected: number[] = [];
  let pending: { file: string; run: () => void } | undefined;
  const treeSha = (dir: string) =>
    createHash('sha1')
      .update(
        [...files.entries()]
          .filter(([f]) => f.startsWith(dir + '/'))
          .map(([f, d]) => f + gitBlobSha(d))
          .sort()
          .join('\n'),
      )
      .digest('hex');
  const entries = (dir: string, recursive: boolean) => {
    const out = new Map<string, { path: string; type: string; sha: string }>();
    for (const [file, data] of files) {
      if (dir && !file.startsWith(dir + '/')) continue;
      const rel = dir ? file.slice(dir.length + 1) : file;
      const [head, ...rest] = rel.split('/');
      if (recursive || !rest.length) out.set(rel, { path: rel, type: 'blob', sha: gitBlobSha(data) });
      else out.set(head!, { path: head!, type: 'tree', sha: treeSha((dir ? dir + '/' : '') + head) });
    }
    return [...out.values()];
  };
  const reject = (status: number) => {
    rejected.push(status);
    throw new GhError(status, 'HTTP ' + status);
  };
  const gh: Transport = (args, input) => {
    const endpoint = args[1]!;
    calls.push(args.join(' '));
    if (endpoint === 'user') return repo.split('/')[0]!;
    if (endpoint === 'repos/' + repo) return JSON.stringify({ private: true, default_branch: 'main' });
    const route = endpoint.slice(('repos/' + repo + '/').length);
    if (route.startsWith('git/trees/')) {
      if (!options.trees) throw new GhError(404, 'Not Found');
      counts.get++;
      const ref = route.slice('git/trees/'.length).split('?')[0]!;
      if (!files.size) throw new GhError(409, 'Git Repository is empty.');
      if (ref === 'main') return JSON.stringify({ tree: entries('', false), truncated: false });
      const dir = [...new Set([...files.keys()].map((f) => f.split('/')[0]!))].find((d) => treeSha(d) === ref);
      if (!dir) throw new GhError(404, 'Not Found');
      return JSON.stringify({ tree: entries(dir, true), truncated: false });
    }
    if (route.startsWith('git/blobs/')) {
      counts.get++;
      const sha = route.slice('git/blobs/'.length);
      const data = [...files.values()].find((d) => gitBlobSha(d) === sha);
      if (!data) throw new GhError(404, 'Not Found');
      return JSON.stringify({ content: data.toString('base64') });
    }
    const file = route.slice('contents/'.length);
    if (input) {
      if (pending?.file === file) {
        const { run } = pending;
        pending = undefined;
        run();
      }
      const body = JSON.parse(input) as { message: string; sha?: string; content: string };
      const old = files.get(file);
      if (old && !body.sha) reject(422);
      if (body.sha && (!old || gitBlobSha(old) !== body.sha)) reject(409);
      counts.put++;
      commits.push({ file, message: body.message });
      files.set(file, Buffer.from(body.content, 'base64'));
      return '{}';
    }
    counts.get++;
    if (file === 'events') {
      const names = new Set([...files.keys()].filter((f) => f.startsWith('events/')).map((f) => f.split('/')[1]));
      return JSON.stringify([...names].map((name) => ({ name, type: 'dir' })));
    }
    const data = files.get(file);
    if (!data) throw new GhError(404, 'Not Found');
    return JSON.stringify({ sha: gitBlobSha(data), content: data.toString('base64') });
  };
  return {
    files,
    counts,
    calls,
    commits,
    /** HTTP status of each refused write. */
    rejected,
    gh,
    /** Run something once, just before the next write of `file` arrives. */
    race: (file: string, run: () => void) => {
      pending = { file, run };
    },
  };
}

/**
 * A `gh` executable for spawned CLIs, backed by the folder TEST_STORE. Tree requests fail,
 * so sync uses its fallback. TEST_GH_LOG receives one JSON line per call.
 */
const FAKE_GH = `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const [, ,cmd,route,flag,method]=process.argv;
const root=process.env.TEST_STORE;
const repo='repos/personal/memory';
const input=method==='PUT'?JSON.parse(fs.readFileSync(0,'utf8')):undefined;
if(process.env.TEST_GH_LOG) fs.appendFileSync(process.env.TEST_GH_LOG,JSON.stringify({args:process.argv.slice(2),put:!!input,message:input&&input.message,key:process.env.DAYTRACE_KEY})+'\\n');
if(process.env.FAIL_GH) process.exit(1);
if(cmd==='auth' && route==='token') console.log('personal-token');
else if(route==='user') console.log(process.env.GH_TOKEN==='personal-token'?'personal':'company');
else if(process.env.GH_TOKEN!=='personal-token') process.exit(1);
else if(route===repo) console.log(JSON.stringify({private:true,size:2048,full_name:'personal/memory',permissions:{push:true}}));
else if(route.startsWith(repo+'/contents/')){
 const file=path.join(root,route.slice((repo+'/contents/').length));
 if(!file.startsWith(root+path.sep)) process.exit(1);
 if(input){
   fs.mkdirSync(path.dirname(file),{recursive:true});
   fs.writeFileSync(file,Buffer.from(input.content,'base64'));
   console.log('{}');
 }else if(!fs.existsSync(file)){console.error('HTTP 404');process.exit(1)}
 else if(fs.statSync(file).isDirectory()) console.log(JSON.stringify(fs.readdirSync(file).map(name=>({name,type:'dir'}))));
 else console.log(JSON.stringify({sha:'fixture',content:fs.readFileSync(file,'base64')}));
}else process.exit(1);
`;

export function installGh(bin: string) {
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gh'), FAKE_GH, { mode: 0o700 });
}
