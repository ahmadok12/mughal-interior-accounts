// Editing purchases, supplier payments and bank entries, and attachments on vouchers.
// The database rules themselves (stock, balances) live in the migration; here the app must send the right call.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { JSDOM } = require('jsdom');
const root = path.join(__dirname, '..'), settle = () => new Promise((r) => setTimeout(r, 40)), plain = (x) => JSON.parse(JSON.stringify(x));
function setup(t, { migrated = true, failAttach = false } = {}) {
  const dom = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), { url: 'https://test.invalid', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const w = dom.window, d = w.document, run = (code) => vm.runInContext(code, dom.getInternalVMContext());
  const h = { w, d, run, calls: [], alerts: [], $: (id) => d.getElementById(id) };
  w.scrollTo = () => {}; w.confirm = () => true; w.alert = (m) => h.alerts.push(m);
  w.MUGHAL_CONFIG = { supabaseUrl: 'https://db.invalid', supabasePublishableKey: 'k', attachmentsUrl: 'https://files.invalid' };
  run(fs.readFileSync(path.join(root, 'app-mobile.js'), 'utf8').replace(/boot\(\);\s*$/, ''));
  run(fs.readFileSync(path.join(root, 'entry-steps.js'), 'utf8'));
  w.h = h; w.failAttach = failAttach; w.fixture = structuredClone(require('./project-statement-fixture.cjs'));
  run(`Object.assign(state,fixture,{businessId:'biz',role:'owner'});state.projects[0].closed=false;
    state.suppliers=[{id:'s1',name:'Ali Timber'},{id:'s2',name:'Noor'},{id:'cs',name:'Cash Purchase Supplier'}];
    state.materials=[{id:'m1',name:'Plywood',unit:'sheet',tracking_type:'stock'}];
    state.paymentAccounts=[{id:'bank',name:'Meezan',account_type:'Bank',opening_balance:90000},{id:'cash',name:'Drawer',account_type:'Cash',opening_balance:9000}];
    state.expenseCategories=[{id:'x1',name:'Rent'}];
    state.purchaseBills=[{id:'b1',supplier_id:'s1',bill_number:'PB-1',bill_date:'2026-12-01',subtotal:10000,discount:500,total_amount:9500,status:'Posted',amount_paid:4000,notes:'note'},{id:'b2',supplier_id:'cs',cash_supplier_name:'Bazar',bill_number:'PB-2',bill_date:'2026-12-02',subtotal:3000,discount:0,total_amount:3000,status:'Posted',amount_paid:3000}];
    state.purchaseBillItems=[{id:'i1',purchase_bill_id:'b1',material_id:'m1',quantity:10,unit_cost:1000,details:'18mm'},{id:'i2',purchase_bill_id:'b2',material_id:'gone',quantity:2,unit_cost:1500}];
    state.payments.push({id:'p1',payment_number:'MIT-1',payment_type:'supplier_payment',supplier_id:'s1',from_account_id:'bank',payment_date:'2026-12-05',amount:4000,description:'part'},{id:'p2',payment_number:'MIT-2',payment_type:'supplier_payment',supplier_id:'cs',purchase_bill_id:'b2',from_account_id:'cash',payment_date:'2026-12-02',amount:3000,description:'Cash purchase'},{id:'t1',payment_number:'MIT-3',payment_type:'transfer',from_account_id:'bank',to_account_id:'cash',payment_date:'2026-12-06',amount:5000,description:'petty cash'});
    ${migrated ? "[...state.payments,...state.purchaseBills].forEach(r=>r.attachments=[])" : ''};
    store.load=async()=>{};store.persist=()=>{};
    store.request=async(path,o)=>{const name=path.split('/').pop(),body=JSON.parse(o.body);h.calls.push([name,body]);if(name==='set_voucher_attachments'&&failAttach)throw new Error('offline');return body.p_bill_id||body.p_payment_id||body.p_id||'new-id'};
    store.uploadAttachment=async p=>{h.calls.push(['upload',p]);return 'r2'};
    bankAccounts;ensureCashAccount=async()=>state.paymentAccounts[1];render();`);
  h.edit = async (view, id) => { run(`${view}('${id}')`); h.shown = !h.$('detailEdit').classList.contains('hidden'); h.$('detailEdit').click(); await settle(); };
  h.submit = async (id) => { h.$(id).dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true })); await settle(); };
  h.attach = (kind) => run(`attachmentDrafts['${kind}'].push({path:'biz/new.jpg',name:'bill.jpg',type:'image/jpeg',width:4,height:3,blob:{type:'image/jpeg'},data:'data:image/jpeg;base64,AA=='});renderAttachmentDraft('${kind}')`);
  h.names = () => h.calls.map(([n]) => n);
  h.toast = () => h.$('toast').textContent;
  return h;
}
test('a credit purchase opens filled in, shows the full form, and saves as an edit', async (t) => {
  const h = setup(t);
  await h.edit('viewPurchase', 'b1');
  assert.ok(h.shown);
  assert.equal(h.$('purchaseSheetTitle').textContent, 'Edit purchase');
  assert.ok(!h.$('purchaseForm').classList.contains('es-on'), 'no step-by-step while editing');
  assert.equal(h.run("isSheetDirty($('#purchaseSheet'))"), false, 'opening it is not a change');
  assert.equal(h.$('purchaseSupplier').value, 's1');
  assert.ok(!Array.from(h.$('purchaseSupplier').options).some((o) => /Cash Purchase/.test(o.textContent)));
  assert.equal(h.$('purchaseDiscount').value, '500');
  h.d.querySelector('[data-purchase-line-qty]').value = '8';
  await h.submit('purchaseForm');
  assert.deepEqual(plain(h.calls), [['update_purchase_bill', { p_bill_id: 'b1', p_supplier_id: 's1', p_bill_date: '2026-12-01', p_notes: 'note', p_discount: 500, p_items: [{ material_id: 'm1', quantity: 8, unit_cost: 1000, details: '18mm' }], p_from_account_id: null, p_cash_supplier_name: null }]]);
  assert.equal(h.toast(), 'Purchase updated.');
  h.calls.length = 0;
  h.run("closeSheets(true);openPurchase()");
  assert.equal(h.$('purchaseForm').dataset.editId, '', 'the next new purchase is not an edit');
});
test('a cash purchase edits its account and shop, and its payment leads to the same form', async (t) => {
  const h = setup(t);
  await h.edit('viewPurchasePayment', 'p2');
  assert.equal(h.$('purchaseSheetTitle').textContent, 'Edit cash purchase');
  assert.equal(h.$('cashPurchaseAccount').value, 'cash');
  assert.equal(h.$('cashPurchaseSupplierName').value, 'Bazar');
  h.$('cashPurchaseAccount').value = 'bank';
  await h.submit('purchaseForm');
  const [name, body] = plain(h.calls[0]);
  assert.equal(name, 'update_purchase_bill');
  assert.equal(body.p_from_account_id, 'bank');
  assert.equal(body.p_items[0].material_id, 'gone', 'a removed material is kept');
});
test('supplier payments can be edited, including the money already in them', async (t) => {
  const h = setup(t);
  await h.edit('viewPurchasePayment', 'p1');
  assert.equal(h.$('purchasePaymentAmount').value, '4000');
  assert.equal(h.$('purchasePaymentAmount').max, '9500', '5,500 due + 4,000 in this payment');
  h.$('purchasePaymentAmount').value = '6000';
  await h.submit('purchasePaymentForm');
  assert.deepEqual(plain(h.calls[0]), ['update_supplier_payment', { p_payment_id: 'p1', p_supplier_id: 's1', p_payment_date: '2026-12-05', p_from_account_id: 'bank', p_amount: 6000, p_description: 'part' }]);
});
test('bank entries can be edited', async (t) => {
  const h = setup(t);
  await h.edit('viewBankTransferEntry', 't1');
  assert.equal(h.$('bankTransferSheetTitle').textContent, 'Edit cash withdrawal');
  assert.ok(!h.$('bankTransferForm').classList.contains('es-on'));
  h.$('bankTransferAmount').value = '2500';
  await h.submit('bankTransferForm');
  assert.deepEqual(plain(h.calls[0]), ['update_bank_transfer', { p_payment_id: 't1', p_payment_date: '2026-12-06', p_from_account_id: 'bank', p_to_account_id: 'cash', p_amount: 2500, p_description: 'petty cash' }]);
});
test('a refused edit keeps the form open with the reason', async (t) => {
  const h = setup(t);
  await h.edit('viewPurchase', 'b1');
  h.run("store.request=async()=>{throw new Error('Plywood from this purchase has already been used.')}");
  await h.submit('purchaseForm');
  assert.match(h.toast(), /already been used/);
  assert.ok(!h.$('purchaseSheet').classList.contains('hidden'));
});
test('attachments upload first, then the entry saves, then the files are linked to it', async (t) => {
  const h = setup(t);
  h.run("openReceipt()");
  Object.entries({ receiptProject: 'project-1', receiptAccount: 'bank', receiptAmount: '100', receiptDate: '2026-12-20' }).forEach(([k, v]) => { h.$(k).value = v; });
  h.attach('receiptForm');
  await h.submit('receiptForm');
  assert.deepEqual(h.names(), ['upload', 'record_payment', 'set_voucher_attachments']);
  const link = plain(h.calls[2][1]);
  assert.equal(link.p_kind, 'payment'); assert.equal(link.p_id, 'new-id');
  assert.equal(link.p_attachments[0].store, 'r2'); assert.equal(link.p_attachments[0].data, undefined, 'the photo itself is not put in the database');
});
test('a failed link never makes the entry look unsaved', async (t) => {
  const h = setup(t, { failAttach: true });
  await h.edit('viewPurchase', 'b1');
  h.attach('purchaseForm');
  await h.submit('purchaseForm');
  assert.equal(h.toast(), 'Purchase updated.');
  assert.match(h.alerts[0], /saved, but its attachments are not/);
});
test('every voucher form offers attachments and every voucher shows them', (t) => {
  const h = setup(t), forms = Object.keys(h.run('VOUCHERS'));
  assert.equal(forms.length, 11);
  forms.forEach((id) => assert.equal(h.d.querySelectorAll(`#${id} [data-attachments="${id}"]`).length, 1, id));
  h.run("const a=[{path:'biz/1.jpg',name:'slip.jpg',type:'image/jpeg',width:4,height:3}];attachmentData.set('biz/1.jpg','data:image/jpeg;base64,AA==');[...state.payments,...state.purchaseBills].forEach(r=>r.attachments=a)");
  for (const [view, id] of [['viewReceipt', 'receipt-1'], ['viewPurchase', 'b1'], ['viewPurchasePayment', 'p1'], ['viewBankTransferEntry', 't1']]) {
    h.run(`${view}('${id}')`);
    assert.equal(h.d.querySelectorAll('#detailBody img[data-attachment]').length, 1, view);
  }
});
test('before the database file is run, nothing new is offered and saving works as before', async (t) => {
  const h = setup(t, { migrated: false });
  h.run("viewPurchase('b1')");
  assert.ok(h.$('detailEdit').classList.contains('hidden'));
  h.run('closeSheets(true);openReceipt()');
  assert.ok(h.d.querySelector('[data-attachments="receiptForm"]').classList.contains('hidden'));
  Object.entries({ receiptProject: 'project-1', receiptAccount: 'bank', receiptAmount: '100' }).forEach(([k, v]) => { h.$(k).value = v; });
  await h.submit('receiptForm');
  assert.deepEqual(h.names(), ['record_payment']);
});
