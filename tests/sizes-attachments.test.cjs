// Sizes and attachments on project quotes and order invoices.
const test = require('node:test'), assert = require('node:assert/strict');
const { printFixtures } = require('./print-fixtures.cjs');
const DOOR = { order_item_id: 'i1', item_name: 'Wooden Door', height: 7, height_unit: 'ft', width: 3.5, width_unit: 'ft', depth: 6, depth_unit: 'inch' };
function setup(t) {
  const h = printFixtures();
  t.after(h.close);
  h.d = h.w.document;
  h.w.door = DOOR;
  h.run("state.orderItems=[{id:'i1',name:'Wooden Door',details:'Ash'},{id:'i2',name:'Wardrobe'}];state.projects[0].closed=false");
  h.json = (code) => JSON.parse(h.run(`JSON.stringify(${code})`));
  return h;
}
test('add size shows the item list and three measurements with the right default units', (t) => {
  const h = setup(t);
  h.run("openQuote('project-1')");
  assert.equal(h.d.querySelectorAll('#quoteSizes .size-line').length, 0, 'optional: nothing until Add size');
  h.d.getElementById('addQuoteSize').click();
  const row = h.d.querySelector('#quoteSizes .size-line');
  assert.deepEqual(Array.from(row.querySelector('[data-size-item]').options, (o) => o.textContent), ['Select item', 'Wooden Door', 'Wardrobe']);
  assert.deepEqual(Array.from(row.querySelectorAll('[data-size-unit]'), (s) => s.value), ['ft', 'ft', 'inch']);
  assert.ok(Array.from(row.querySelectorAll('[data-size]')).every((x) => x.tagName === 'INPUT' && !x.hasAttribute('list') && x.inputMode !== 'none'), 'measurements are typed');
  assert.deepEqual(h.json('readQuoteSizes()'), [], 'an empty row is ignored');
  row.querySelector('[data-size="height"]').value = '7';
  assert.throws(() => h.run('readQuoteSizes()'), /Choose an item/);
  row.querySelector('[data-size-item]').value = 'i1';
  assert.deepEqual(h.json('readQuoteSizes()'), [{ order_item_id: 'i1', item_name: 'Wooden Door', height: 7, height_unit: 'ft' }]);
  row.querySelector('[data-size="width"]').value = 'abc';
  assert.throws(() => h.run('readQuoteSizes()'), /Width must be a number/);
  row.querySelector('[data-remove-size]').click();
  assert.equal(h.d.querySelectorAll('.size-line').length, 0);
});
test('saved sizes come back when editing, even if the item was later removed', (t) => {
  const h = setup(t);
  h.run("state.projects[0].quote_sizes=[door];state.orderItems=[];openQuote('project-1')");
  assert.deepEqual(h.json('readQuoteSizes()'), [DOOR]);
});
test('order lines ask for a size only after an item is chosen, before details', (t) => {
  const h = setup(t);
  h.run('openOrderInvoice()');
  const line = h.d.querySelector('#orderInvoiceLines .invoice-line'), fields = line.querySelector('.size-fields'), item = line.querySelector('[data-order-line-item]');
  assert.ok(fields.classList.contains('hidden'));
  item.value = 'i1';
  item.dispatchEvent(new h.w.Event('change', { bubbles: true }));
  assert.ok(!fields.classList.contains('hidden'));
  assert.ok(fields.compareDocumentPosition(line.querySelector('[data-order-line-details]')) & 4, 'above the details box');
});
test('quote and project invoice show the same sizes and attachments; orders show their own', (t) => {
  const h = setup(t);
  h.run("state.projects[0].quote_sizes=[door];state.projects[0].attachments=[{path:'p/1.jpg',name:'<b>door</b>.jpg',type:'image/jpeg',width:1600,height:1200},{path:'p/2.pdf',name:'drawing.pdf',type:'application/pdf'}];state.orderInvoiceItems[0].size={height:8,height_unit:'ft'};state.walkInOrders[0].attachments=[{path:'o/1.jpg',name:'o.jpg',type:'image/jpeg',width:10,height:10}]");
  const view = (html) => { const n = h.d.createElement('div'); n.innerHTML = html; return n; };
  for (const node of [view(h.quote()), view(h.project())]) {
    assert.match(node.querySelector('.size-table').textContent, /Wooden Door7 ft3\.5 ft6 inch/);
    assert.equal(node.querySelectorAll('img[data-attachment]').length, 1);
    assert.match(node.querySelector('.attachment-file').textContent, /drawing\.pdf/);
    assert.equal(node.querySelector('.document-attachments b:not(.attachment-file b)'), null, 'file names are escaped');
  }
  const order = view(h.order());
  assert.match(order.querySelector('.line-size').textContent, /Height 8 ft/);
  assert.equal(order.querySelectorAll('.line-size').length, 1);
  assert.equal(order.querySelectorAll('img[data-attachment]').length, 1);
});
test('a PDF is not made while an attached photo is missing', async (t) => {
  const h = setup(t);
  let made = 0;
  h.w.html2pdf = () => ({ set() { return this; }, from() { return this; }, async save() { made++; } });
  h.run("state.projects[0].attachments=[{path:'p/1.jpg',name:'d.jpg',type:'image/jpeg',width:4,height:3}];store.downloadAttachment=async()=>{throw new Error('offline')};viewInvoice('invoice-1')");
  await assert.rejects(h.run("downloadCurrent(document.querySelector('[data-detail-download]'))"), /attachment could not be loaded/);
  assert.equal(made, 0);
  h.run("attachmentData.set('p/1.jpg','data:image/jpeg;base64,AA==')");
  await h.run("downloadCurrent(document.querySelector('[data-detail-download]'))");
  assert.equal(made, 1);
  assert.match(h.d.querySelector('#detailBody img[data-attachment]').src, /^data:image/);
});
test('attachments go to R2 when the Worker address is set, and older Supabase files still open', async (t) => {
  const h = setup(t), calls = [];
  h.w.calls = calls;
  h.run("store.send=async(path,o={})=>{calls.push([o.method||'GET',path]);return{blob:async()=>'file'}}");
  const file = "{path:'b/1.jpg'}", blob = "{type:'image/jpeg'}";
  assert.equal(await h.run(`store.uploadAttachment('b/1.jpg',${blob})`), 'supabase');
  h.run("cfg.attachmentsUrl='https://files.example.workers.dev/'");
  assert.equal(await h.run(`store.uploadAttachment('b/1.jpg',${blob})`), 'r2');
  await h.run(`store.downloadAttachment({...${file},store:'r2'})`);
  await h.run(`store.downloadAttachment(${file})`);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['POST', '/storage/v1/object/job-attachments/b/1.jpg'],
    ['PUT', 'https://files.example.workers.dev/b/1.jpg'],
    ['GET', 'https://files.example.workers.dev/b/1.jpg'],
    ['GET', '/storage/v1/object/authenticated/job-attachments/b/1.jpg'],
  ]);
});
