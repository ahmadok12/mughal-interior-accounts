const test=require('node:test'),assert=require('node:assert/strict');
const {printFixtures}=require('./print-fixtures.cjs');
function setup(t){const h=printFixtures();t.after(h.close);return h;}
function documentFor(h,html){const node=h.w.document.createElement('div');node.innerHTML=html;return node;}
function contact(node){assert.equal(node.querySelectorAll('.business-contact').length,1);assert.match(node.textContent,/Akbar Road Basti Iqbal Nagar,/);assert.match(node.textContent,/Near Potato Society, Okara/);assert.match(node.textContent,/03024441235/);assert.equal(node.querySelector('.business-whatsapp').getAttribute('href'),'https://wa.me/923024441235');assert.equal(node.querySelector('.business-whatsapp img').getAttribute('alt'),'WhatsApp');}
function brandedHeader(node){const header=node.querySelector('.document-header');assert.match(header.textContent,/Mughal Interior and Decor/);assert.match(header.textContent,/Proprietor Ali Raza Mughal/);assert.ok(header.querySelector('.business-contact'));assert.doesNotMatch(header.textContent,/INV-|MII-|MIO-|QTN-/);}
test('order invoice matches project document header and has correctly ordered table/totals',t=>{
  const h=setup(t),node=documentFor(h,h.order());contact(node);
  assert.ok(node.querySelector('.invoice-document .document-header'));assert.ok(node.querySelector('.document-header img[src="assets/mughal-logo.png"]'));brandedHeader(node);
  assert.match(node.querySelector('.document-meta').textContent,/Sample Customer.*ORD-0001/s);
  assert.match(node.querySelector('.document-meta').textContent,/DATE.*INVOICE NO\..*INV-0002/s);
  assert.deepEqual(Array.from(node.querySelectorAll('thead th'),x=>x.textContent),['Item / details','Qty','Rate','Amount']);
  assert.equal(node.querySelectorAll('tbody tr').length,2);assert.match(node.querySelector('tbody tr').textContent,/Wooden door/);
  assert.match(node.querySelector('.invoice-grand-total').textContent,/14,500/);assert.match(node.querySelector('dd.negative').textContent,/500/);
  assert.equal(node.querySelector('.detail-hero'),null);assert.doesNotMatch(node.textContent,/Order details/);
});
test('project quote and invoice keep contact exactly once and keep negative scope deductions',t=>{
  const h=setup(t),quote=documentFor(h,h.quote());contact(quote);brandedHeader(quote);assert.match(quote.querySelector('.document-disclaimer').textContent,/Prices are subject to change until approval and advance payment/);const node=documentFor(h,h.project());contact(node);brandedHeader(node);assert.match(node.querySelector('.document-meta').textContent,/DATE.*INVOICE NO\..*INV-0001/s);assert.match(node.querySelector('.document-table .negative').textContent,/5,000/);assert.ok(node.querySelector('.document-disclaimer .disclaimer-edit'));
});
test('receipts retain contact while purchase preview omits proprietor contact',t=>{
  const h=setup(t);for(const call of ["viewReceipt('receipt-1')","viewOrderReceipt('order-receipt')","viewPurchasePayment('supplier-payment')"]){h.run(call);contact(h.w.document.querySelector('#detailBody .pdf-document'));}
  h.run("viewPurchase('bill-1')");const purchase=h.w.document.querySelector('#detailBody .pdf-document');assert.equal(purchase.querySelector('.business-contact'),null);assert.doesNotMatch(purchase.textContent,/Proprietor Ali Raza Mughal|03024441235/);
});
test('quotes and both invoice types show separate date and number fields',t=>{
  const h=setup(t);
  for(const [html,numberLabel,number] of [[h.quote(),'QUOTE NO.',h.run('state.projects[0].project_number')],[h.project(),'INVOICE NO.','INV-0001'],[h.order(),'INVOICE NO.','INV-0002']]){
    const node=documentFor(h,html),fields=Array.from(node.querySelector('.document-meta').children);
    assert.equal(fields.length,4);
    const dateField=fields.find(field=>field.querySelector('small').textContent==='DATE'),numberField=fields.find(field=>field.querySelector('small').textContent===numberLabel);
    assert.ok(dateField);assert.ok(numberField);assert.notEqual(dateField,numberField);
    assert.ok(dateField.querySelector('b').textContent);assert.equal(numberField.querySelector('b').textContent,number);
    assert.equal(node.querySelector('.document-brand>span'),null);assert.doesNotMatch(node.textContent,/DATE \/ (INVOICE|QUOTE) NO/);
  }
});
test('all report screens omit business contact while PDFs retain it once outside financial tables',async t=>{
  const h=setup(t),d=h.w.document;let exported;
  h.w.html2pdf=()=>({set(){return this;},from(node){this.node=node;return this;},async save(){exported=this.node;}});
  async function checkScreenAndPdf(){
    const screen=d.querySelector('#reportContent');
    assert.equal(screen.querySelector('.business-contact'),null);
    assert.doesNotMatch(screen.textContent,/Proprietor Ali Raza Mughal|Akbar Road Basti Iqbal Nagar|Near Potato Society, Okara|03024441235|WhatsApp/);
    exported=null;d.querySelector('#reportPdfBtn').click();await new Promise(resolve=>setImmediate(resolve));
    assert.ok(exported);contact(exported);assert.match(exported.textContent,/Proprietor Ali Raza Mughal/);
    assert.equal(exported.querySelectorAll('table .business-contact').length,0);
    assert.equal(exported.isConnected,false);assert.equal(screen.querySelector('.business-contact'),null);
  }
  for(const button of d.querySelectorAll('[data-open-report]')){button.click();await checkScreenAndPdf();}
  d.querySelector('[data-open-report="receivables"]').click();d.querySelector('[data-report-scope="projects"]').click();d.querySelector('#reportProject').value='project-1';d.querySelector('#reportProject').dispatchEvent(new h.w.Event('change'));assert.ok(d.querySelector('.project-statement'));await checkScreenAndPdf();
});
test('order invoice handles blank fields, fractional quantity and escaped details',t=>{
  const h=setup(t);h.run("state.walkInOrders[0].customer_phone='';state.orderInvoiceItems[0].details='<script>unsafe</script>';state.orderInvoiceItems[0].item_name='A & B';");
  const node=documentFor(h,h.order());assert.equal(node.querySelector('script'),null);assert.match(node.textContent,/A & B/);assert.match(node.textContent,/2.5/);assert.doesNotMatch(node.textContent,/undefined|null|Not entered/);
});
test('the downloadable order invoice contains the same complete branded preview',async t=>{
  const h=setup(t);let exported;
  h.w.html2pdf=()=>({set(options){this.options=options;return this;},from(node){this.node=node;return this;},async save(){this.hadExporting=this.node.classList.contains('pdf-exporting');exported=this;}});
  h.run("viewOrderInvoice('order-1')");await h.run("downloadCurrent(document.querySelector('[data-detail-download]'))");
  contact(exported.node);assert.equal(exported.hadExporting,true);assert.equal(exported.options.jsPDF.orientation,'portrait');assert.equal(exported.node,h.w.document.querySelector('#detailBody .pdf-document'));assert.match(exported.options.filename,/INV-0002|inv-0002/);
});
test('project and order invoices show what is still owed, matching the app balances',t=>{
  const h=setup(t);h.run("state.walkInEntries=[{id:'we-1',walk_in_order_id:'order-1',entry_type:'receipt',amount:1000},{id:'we-2',walk_in_order_id:'order-1',entry_type:'expense',amount:700},{id:'we-3',walk_in_order_id:'other',entry_type:'receipt',amount:9000}];state.payments=state.payments.filter(p=>p.id!=='receipt-3')");
  const order=documentFor(h,h.order()).querySelector('.document-balance'),project=documentFor(h,h.project()).querySelector('.document-balance');
  assert.match(order.textContent,/Outstanding payment.*As of/s);assert.match(order.querySelector('dd').textContent,/13,500/);
  assert.match(project.textContent,/Outstanding payment.*As of/s);assert.match(project.querySelector('strong').textContent,/45,000/);
  const lines=html=>Array.from(documentFor(h,html).querySelectorAll('.document-paid,.document-balance'),x=>x.textContent.replace(/As of.*2026|As of [^R]*/,'').trim());
  assert.deepEqual(lines(h.order()),['Total paid− Rs. 1,000','Outstanding paymentRs. 13,500']);
  assert.deepEqual(lines(h.project()),['Total paid− Rs. 60,000','Outstanding paymentRs. 45,000']);
  h.run("Object.assign(state.projects[0],{opening_invoice_amount:50000,opening_received_amount:20000,opening_balance_receivable:30000})");
  assert.deepEqual(lines(h.project()),['Previous balanceRs. 30,000','Total paid− Rs. 60,000','Outstanding paymentRs. 75,000']);
  h.run("Object.assign(state.projects[0],{opening_invoice_amount:0,opening_received_amount:0,opening_balance_receivable:0,original_contract_amount:50000})");
  assert.deepEqual(lines(h.project()),['Total paid− Rs. 60,000','Customer creditRs. 5,000']);
  assert.equal(documentFor(h,h.quote()).querySelector('.document-balance'),null);
});
test('saved PDFs are named after the customer',async t=>{
  const h=setup(t),d=h.w.document,name=code=>h.run(`${code};detailPdfName()`);
  assert.equal(name("viewOrderInvoice('order-1')"),'sample-customer-order-invoice-inv-0002.pdf');
  assert.equal(name("viewInvoice('invoice-1')"),'sample-customer-invoice-inv-0001.pdf');
  assert.equal(name("viewQuote('project-1')"),'sample-customer-quote-prj-0001.pdf');
  assert.equal(name("viewReceipt('receipt-1')"),'sample-customer-payment-rcp-0001.pdf');
  assert.equal(name("viewOrderReceipt('order-receipt')"),'sample-customer-order-receipt-rcp-0004.pdf');
  h.run("state.walkInOrders[0].customer_name='عمر وٹو'");assert.equal(name("viewOrderInvoice('order-1')"),'عمر-وٹو-order-invoice-inv-0002.pdf');
  let file;h.w.html2pdf=()=>({set(o){file=o.filename;return this;},from(){return this;},async save(){}});
  const save=async()=>{d.querySelector('#reportPdfBtn').click();await new Promise(r=>setImmediate(r));return file;};
  d.querySelector('[data-open-report="customerStatement"]').click();assert.match(await save(),/^mughal-customerStatement-/);
  for(const [scope,select,id,expected] of [['orders','#reportOrder','order-1',/^عمر-وٹو-mughal-customerstatement-/],['projects','#reportProject','project-1',/^sample-customer-project-statement-prj-0001-/]]){
    d.querySelector(`[data-report-scope="${scope}"]`).click();const s=d.querySelector(select);s.value=id;s.dispatchEvent(new h.w.Event('change'));assert.match(await save(),expected);
  }
  d.querySelector('[data-open-report="expenses"]').click();assert.match(await save(),/^mughal-expenses-/);
});
test('the PDF maker is given only the document, not every hidden screen',t=>{
  const h=setup(t);
  h.run("viewOrderInvoice('order-1')");
  {
    h.w.document.body.insertAdjacentHTML('beforeend','<div class="html2pdf__overlay"><p id="inside"></p></div>');
    const skip=h.run('detailPdfOptions().html2canvas.ignoreElements');assert.equal(skip(h.w.document.getElementById('app')),true);assert.equal(skip(h.w.document.querySelector('.html2pdf__overlay')),false);assert.equal(skip(h.w.document.getElementById('inside')),false);assert.equal(skip(h.w.document.body),false);assert.equal(skip(h.w.document.head),false);
  }
});
test('single order, project and supplier statements export upright with one heading; other reports stay wide',async t=>{
  const h=setup(t),d=h.w.document;h.run(require('node:fs').readFileSync(require('node:path').join(__dirname,'../i18n-strings.js'),'utf8'));h.run(require('node:fs').readFileSync(require('node:path').join(__dirname,'../i18n.js'),'utf8'));
  let options,node;h.w.html2pdf=()=>({set(o){options=o;return this;},from(n){node=n;return this;},async save(){}});
  const save=async(type,scope,select,id)=>{
    d.querySelector(`[data-open-report="${type}"]`).click();if(scope)d.querySelector(`[data-report-scope="${scope}"]`).click();
    if(select){const s=d.querySelector(select);s.value=id;s.dispatchEvent(new h.w.Event('change'));}
    d.querySelector('#reportAllDatesBtn').click();d.querySelector('#reportPdfBtn').click();await new Promise(r=>setImmediate(r));
  };
  for(const args of [['customerStatement','orders','#reportOrder','order-1'],['customerStatement','projects','#reportProject','project-1'],['supplierStatement','','#reportSupplier','s1']]){
    await save(...args);
    assert.equal(options.jsPDF.orientation,'portrait',args.join());assert.ok(node.classList.contains('statement-print'));
    assert.equal(node.querySelector('.report-print-head'),null,'no second heading');assert.equal(node.querySelectorAll('.statement-heading').length,1);
    assert.equal(node.querySelector('.business-whatsapp small').textContent,'WhatsApp');
  }
  await save('customerStatement');assert.equal(options.jsPDF.orientation,'landscape');assert.ok(node.querySelector('.report-print-head'));
});
