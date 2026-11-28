import { expect, it } from 'vitest';
import { Readable } from 'node:stream';
import { readUtf8 } from '../sandbox/protocol.mjs';
it('preserves Chinese and emoji split across arbitrary transport chunks',async()=>{
  const value=JSON.stringify({content:'Teamwork🌿'.repeat(12000)}),bytes=Buffer.from(value);
  const chunks=[];for(let i=0;i<bytes.length;i+=1021)chunks.push(bytes.subarray(i,i+1021));
  expect(await readUtf8(Readable.from(chunks),1_000_000)).toBe(value);
});
it('rejects byte-limit overflow and malformed UTF-8',async()=>{
  await expect(readUtf8(Readable.from([Buffer.alloc(200)]),100)).rejects.toThrow(/large|limit/i);
  await expect(readUtf8(Readable.from([Buffer.from([0xff,0xff])]),100)).rejects.toThrow();
});
