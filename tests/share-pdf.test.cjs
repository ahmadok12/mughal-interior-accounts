// Sharing a PDF must survive the phone's "share only right after a tap" rule.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { JSDOM } = require('jsdom');
const root = path.join(__dirname, '..');
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

function setup(t, { active, share, files = true } = {}) {
  const dom = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), { url: 'https://test.invalid', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const w = dom.window, d = w.document, ctx = dom.getInternalVMContext(), run = (code) => vm.runInContext(code, ctx);
  const h = { w, d, shares: [], opened: [], made: 0, activation: { isActive: active } };
  w.scrollTo = () => {};
  w.open = (url) => h.opened.push(url);
  w.URL.createObjectURL = () => 'blob:test';
  w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = () => {};
  w.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  w.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new w.Event('close')); };
  if (active !== undefined) Object.defineProperty(w.navigator, 'userActivation', { value: h.activation });
  w.navigator.canShare = () => files;
  w.navigator.share = async (data) => { h.shares.push(data); if (share) await share(h); };
  w.html2pdf = () => ({ set() { return this; }, from() { return this; }, async outputPdf() { h.made++; return new w.Blob(['pdf']); } });
  run(fs.readFileSync(path.join(root, 'app-mobile.js'), 'utf8').replace(/boot\(\);\s*$/, ''));
  w.fixture = structuredClone(require('./project-statement-fixture.cjs'));
  run('Object.assign(state,fixture);');
  run(fs.readFileSync(path.join(root, 'reports-mobile.js'), 'utf8'));
  run('render();');
  d.querySelector('[data-open-report="profit"]').click();
  h.button = d.getElementById('reportWhatsappBtn');
  h.dialog = () => d.getElementById('shareReadyDialog');
  h.toast = () => d.getElementById('toast').textContent;
  h.run = run;
  return h;
}
const notAllowed = (h) => { throw new h.w.DOMException('Must be handling a user gesture to perform a share request.', 'NotAllowedError'); };

test('a quick PDF opens the share menu directly', async (t) => {
  const h = setup(t, { active: true });
  h.button.click();
  await settle();
  assert.equal(h.shares.length, 1);
  assert.equal(h.dialog(), null);
  assert.equal(h.toast(), 'Report shared.');
});

test('a slow PDF asks for one more tap, then shares the same file', async (t) => {
  const h = setup(t, { active: false });
  h.button.click();
  await settle();
  assert.equal(h.shares.length, 0, 'the share menu is not tried without a tap');
  assert.ok(h.dialog().hasAttribute('open'));
  assert.ok(h.d.getElementById('processing').classList.contains('hidden'), 'the waiting screen is gone');
  h.dialog().querySelector('[data-share-ready]').click();
  assert.equal(h.shares.length, 1, 'shared inside the tap itself');
  await settle();
  assert.match(h.shares[0].files[0].name, /\.pdf$/);
  assert.equal(h.made, 1, 'the PDF is not made twice');
  assert.equal(h.dialog(), null);
  assert.equal(h.toast(), 'Report shared.');
});

test('a browser that refuses the first share gets the extra tap, not an error', async (t) => {
  const h = setup(t, { share: (x) => { if (x.shares.length === 1) notAllowed(x); } });
  h.button.click();
  await settle();
  assert.ok(h.dialog());
  assert.doesNotMatch(h.toast(), /gesture/);
  h.dialog().querySelector('[data-share-ready]').click();
  await settle();
  assert.equal(h.shares.length, 2);
  assert.equal(h.toast(), 'Report shared.');
});

test('closing the share menu or the box is not an error', async (t) => {
  const h = setup(t, { active: true, share: (x) => { throw new x.w.DOMException('cancelled', 'AbortError'); } });
  h.button.click();
  await settle();
  assert.equal(h.toast(), '');
  h.activation.isActive = false;
  h.button.click();
  await settle();
  h.dialog().querySelector('[data-share-cancel]').click();
  assert.equal(h.dialog(), null);
  assert.equal(h.shares.length, 1);
});

test('without file sharing, WhatsApp opens inside the extra tap', async (t) => {
  const h = setup(t, { active: false, files: false });
  h.button.click();
  await settle();
  assert.equal(h.opened.length, 0);
  h.dialog().querySelector('[data-share-ready]').click();
  assert.match(h.opened[0], /^https:\/\/wa\.me\//);
});

test('the WhatsApp icon can be tapped and is still there afterwards', async (t) => {
  const h = setup(t, { active: true });
  h.button.querySelector('img').click();
  await settle();
  assert.equal(h.shares.length, 1);
  assert.ok(h.button.querySelector('img'));
  assert.equal(h.button.textContent, 'Share on WhatsApp');
});

test('sharing an opened document uses the same extra tap', async (t) => {
  const h = setup(t, { active: false });
  h.d.getElementById('detailBody').innerHTML = '<div class="pdf-document">Invoice</div><button data-detail-share>Share on WhatsApp</button>';
  h.run('state.detail={documentName:"MIW-2026-0008"}');
  h.d.querySelector('[data-detail-share]').click();
  await settle();
  h.dialog().querySelector('[data-share-ready]').click();
  await settle();
  assert.match(h.shares[0].files[0].name, /MIW-2026-0008/i);
  assert.equal(h.toast(), 'PDF shared.');
});
