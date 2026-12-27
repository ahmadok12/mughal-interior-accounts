// The project invoice follows the accepted quote price, and can be edited.
const test = require('node:test'), assert = require('node:assert/strict');
const { printFixtures } = require('./print-fixtures.cjs');
const settle = () => new Promise((r) => setTimeout(r, 30));
function setup(t) {
  const h = printFixtures();
  t.after(h.close);
  h.d = h.w.document;
  h.saves = h.w.saves = [];
  h.w.confirm = () => true;
  // Like the server: a PATCH merges into the row that exists.
  h.run(`Object.assign(state.projects[0],{closed:false,contract_type:'with_material',pricing_mode:'both',price_with_material:100000,price_without_material:1950,original_contract_amount:100000});
    state.role='owner';store.persist=()=>{};
    store.save=async(table,row)=>{saves.push([table,row]);const list={projects:state.projects,invoices:state.invoices,project_entries:state.entries}[table];return {...list.find(r=>r.id===row.id),...row}};
    store.remove=async(table,id)=>{saves.push([table,'remove',id])}`);
  h.$ = (id) => h.d.getElementById(id);
  h.submit = async (id) => { h.$(id).dispatchEvent(new h.w.Event('submit', { cancelable: true, bubbles: true })); await settle(); };
  h.job = () => h.run('state.projects[0]');
  h.toast = () => h.$('toast').textContent;
  h.editQuotePrice = async (price) => { h.run("openQuote('project-1')"); h.$('quoteWithMaterial').value = price; await h.submit('quoteForm'); };
  return h;
}
test('changing the accepted price of an approved quote updates its invoice', async (t) => {
  const h = setup(t);
  await h.editQuotePrice('160000');
  assert.equal(h.job().original_contract_amount, 160000);
  assert.equal(h.run("state.invoices.find(r=>r.id==='invoice-1').amount"), 160000);
  assert.match(h.toast(), /invoice amount updated/);
});
test('an invoice amount set separately is never overwritten by a quote edit', async (t) => {
  const h = setup(t);
  h.run('state.projects[0].original_contract_amount=95000');
  await h.editQuotePrice('160000');
  assert.equal(h.job().original_contract_amount, 95000);
  assert.match(h.toast(), /did not change/);
});
test('editing other quote details leaves the invoice alone', async (t) => {
  const h = setup(t);
  await h.editQuotePrice('100000');
  assert.equal(h.toast(), 'Quote saved.');
  assert.ok(!h.saves.some(([table]) => table === 'invoices'));
});
test('the invoice can be edited: quote price, additions, deductions and removal', async (t) => {
  const h = setup(t);
  h.run("Object.assign(state.projects[0],{price_with_material:160000,original_contract_amount:1950});viewInvoice('invoice-1')");
  assert.ok(!h.$('detailEdit').classList.contains('hidden'));
  assert.ok(h.$('dangerZone').classList.contains('hidden'), 'an invoice cannot be deleted here');
  h.$('detailEdit').click();
  await settle();
  assert.equal(h.$('invoiceEditAmount').value, '1950');
  h.d.querySelector('[data-use-price="160000"]').click();
  assert.equal(h.$('invoiceEditTotal').textContent, 'Rs. 165,000');
  h.d.querySelector('[data-change-id="scope-1"] [data-change-amount]').value = '12000';
  h.d.querySelector('[data-change-id="scope-2"] [data-remove-change]').click();
  h.$('invoiceEditDate').value = '2026-12-27';
  await h.submit('invoiceEditForm');
  assert.equal(h.toast(), 'Invoice updated.');
  assert.equal(h.run('projectMetrics(state.projects[0]).revised'), 172000);
  assert.deepEqual(Array.from(h.saves, ([table, row]) => `${table}${row === 'remove' ? ':remove' : ''}`), ['project_entries', 'project_entries:remove', 'projects', 'invoices']);
  assert.match(h.$('detailBody').textContent, /172,000/);
  assert.match(h.$('detailBody').textContent, /27 Dec 2026/);
});
test('an invoice cannot be saved below zero', async (t) => {
  const h = setup(t);
  h.run("openInvoiceEdit('invoice-1')");
  h.d.querySelector('[data-change-id="scope-2"] [data-change-amount]').value = '999999';
  await h.submit('invoiceEditForm');
  assert.equal(h.toast(), 'Invoice total cannot be below zero.');
  assert.equal(h.saves.length, 0);
});
