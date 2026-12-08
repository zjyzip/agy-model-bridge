import {createHash, randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {mkdir,writeFile,rename,unlink} from 'node:fs/promises';
import {dirname} from 'node:path';

export const PLACEHOLDER_SIGNATURE = 'skip_thought_signature_validator';
const entryLimit = 5000;

// Keep the existing on-disk keys stable so upgrades do not invalidate tool loops.
function digestKey(call) {
  const content = JSON.stringify([call.name, call.args ?? {}]);
  return 'call:' + createHash('sha256').update(content).digest('hex');
}
function lookupKey(call) { return call.id ? 'id:' + call.id : digestKey(call); }

export class SignatureStore {
  constructor(file = null) {
    this.file = file;
    this.timer=null;this.pending=Promise.resolve();this.persistenceError='';
    this.entries = new Map();
    if (file) {
      try {
        const saved = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        if (Array.isArray(saved)) {
          for (const pair of saved) {
            if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
              this.entries.set(pair[0], pair[1]);
            }
          }
        }
      } catch { /* Missing or malformed cache is safe to rebuild from new replies. */ }
    }
    this.trim();
  }

  trim() {
    while (this.entries.size > entryLimit) this.entries.delete(this.entries.keys().next().value);
  }

  conceal(parts) {
    let changed = false;
    for (const part of parts || []) {
      const call = part?.functionCall;
      if (!call) continue;
      const signature = part.thoughtSignature;
      if (typeof signature === 'string' && signature && signature !== PLACEHOLDER_SIGNATURE) {
        this.entries.set(digestKey(call), signature);
        if (call.id) this.entries.set('id:' + call.id, signature);
        changed = true;
      }
      part.thoughtSignature = PLACEHOLDER_SIGNATURE;
    }
    this.trim();
    if(changed&&!this.timer&&this.file)this.timer=setTimeout(()=>{this.timer=null;void this.save();},250).unref();
  }

  reveal(contents, {stripUnknown = false} = {}) {
    for (const item of contents || []) {
      for (const part of item.parts || []) {
        if (!part?.functionCall || !part.thoughtSignature) continue;
        const signature = this.entries.get(lookupKey(part.functionCall));
        if (part.thoughtSignature === PLACEHOLDER_SIGNATURE) {
          if (signature !== undefined) part.thoughtSignature = signature;
          else delete part.thoughtSignature;
        } else if (stripUnknown && signature !== part.thoughtSignature) delete part.thoughtSignature;
      }
    }
  }

  save() {
    if(this.timer){clearTimeout(this.timer);this.timer=null;}
    this.trim();if(!this.file)return Promise.resolve();
    const snapshot=JSON.stringify([...this.entries]);
    this.pending=this.pending.then(async()=>{
      const staging=this.file+'.'+randomUUID()+'.tmp';
      try{await mkdir(dirname(this.file),{recursive:true});await writeFile(staging,snapshot,{mode:0o600});await rename(staging,this.file);this.persistenceError='';}
      catch{this.persistenceError='工具签名缓存暂未写入磁盘';await unlink(staging).catch(()=>{});}
    });
    return this.pending;
  }
  flush(){return this.save();}
}
