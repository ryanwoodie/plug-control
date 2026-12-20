const assert = require('node:assert/strict');
const vm = require('node:vm');
const stub = { addEventListener() {} };
const ctx = { window: stub, document: stub, atob };
vm.runInNewContext(require('fs').readFileSync('docs/history.js','utf8'), ctx);
const b = { p: 'test', q: 1, a: 100, b: 3700, s: [1, 1, 150] };
ctx.histAdd(b);
const render = () => ctx.meterDetails('test', 100, 3700);
assert.equal(render(), '');
const z = Buffer.alloc(8);
z.writeInt16LE(-125, 2);
z.writeInt32LE(3690, 4);
ctx.histAdd({...b, m: [3690, 3931, 0, 0, 1800, 2], z: z.toString('base64')});
assert.match(render(), /241<.*150\.0</);
assert.match(render(), /91\.0</);
assert.match(render(), /-12\.5</);
ctx.histAdd({...b, m: [3690, 0, 0, 0, 100, 6, 1, 2, 3, 1, 4, 5]});
assert.match(render(), /counter drops/);
assert.match(render(), /2 missing W/);
assert.doesNotMatch(render(), /-3690/);

// A negative temperature, two small changes and a dropout with a new baseline.
const tr = Buffer.from([240, 0, 0, 131, 255, 89, 71, 240, 80, 0, 249, 0]).toString('base64');
const temps = ctx.decodeTemps({a: 100, tr});
assert.deepEqual(JSON.parse(JSON.stringify(temps)), [
  { t: 100, c: -12.5 }, { t: 105, c: -12.4 }, { t: 109, c: -12.5 }, { t: 180, c: 24.9 }
]);
assert.equal(ctx.decodeTemps({a: 0}).length, 0);
const tr2 = Buffer.from([240, 0, 0, 131, 255, 70, 129, 201, 241, 248]).toString('base64');
const trace = ctx.decodeTemps({a: 100, tr2});
assert.deepEqual(JSON.parse(JSON.stringify(trace)), [
  {t:100,c:-12.5},{t:102,c:-12.4},{t:104,c:-12.5},{t:106,c:-12.5},
  {t:108,c:-12.5},{t:109,c:-12.4},{t:409,c:-13.2}
]);
assert.equal(ctx.nearestTemp(trace, 110), '-12.4');
assert.equal(ctx.nearestTemp(trace, 120), '–');
assert.equal(ctx.nearestTemp([], 120), '–');
