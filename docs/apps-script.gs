/**
 * "Your own sparkly Alia" sign-ups -> Google Sheet + emails
 *
 * Paste this into Extensions -> Apps Script of the Google Sheet that should
 * collect sign-ups, fill in CONTACT_* below, then deploy it as a web app
 * (see docs/SETUP.md).
 *
 * What it does:
 *   - Each sign-up from the page adds a row to the "Signups" tab
 *   - Emails the buyer a confirmation: order, total, pickup info, your
 *     contact details, and a Venmo button + QR code ("pay now or when your
 *     Alia is delivered")
 *   - Emails you (the sheet owner) about each sign-up
 *   - Tells the page if an email/phone has already ordered, so it can ask
 *     "did you mean to order again?"
 *   - Sells up to CAP Alias. After that the page says "Sold out, we're
 *     ordering more" and sign-ups go on the "Waitlist" tab instead
 *   - When you tick "Paid?" on a row, emails that buyer a payment
 *     confirmation (once - the time it was sent goes in "Paid email sent")
 */

// ===== FILL THESE IN =====
const CONTACT_NAME = 'John Cohn';
const CONTACT_EMAIL = 'you@example.com';      // Shown in emails; replies go here
const CONTACT_PHONE = '555-555-5555';
const VENMO_USER = 'johncohnvt';
const PAGE_URL = 'https://johncohn.github.io/alia_blinky/';  // Venmo QR image is loaded from here
const PRICE = 30;
const PICKUP_TEXT = 'Pick up at Beta the week of December 14 (or we\'ll mail it to the address you gave us).';
const NOTIFY_OWNER = true;                   // Email you about every sign-up
// This script's own web app address (Deploy -> Manage deployments -> Web app URL), for emailed links
const WEB_APP_URL = 'https://script.google.com/macros/s/AKfycbyxQpMxWPl3k1uMgrpfdXuI3RQ2JaVBlzeGvemjemgUBTGbVx1P4tDox5qe29wr2Hd1Sg/exec';

// How many Alias are for sale. When the Quantity column adds up to this, the page switches
// to "Sold out, join the wait list". Got more? Raise it, save, and redeploy (New version).
const CAP = 65;

// ===== SHEET LAYOUT =====
const SHEET_NAME = 'Signups';
// New columns go at the end so sheets made by older versions keep working.
const HEADERS = ['Timestamp', 'Name', 'Email', 'Phone', 'Quantity', 'Total ($)', 'Message', 'Paid?', 'Paid email sent', 'Diffusers', 'Pays by', 'Venmo $', 'Diffuser asked'];
const WAIT_SHEET = 'Waitlist';
const WAIT_HEADERS = ['Timestamp', 'Name', 'Email', 'Phone', 'How many', 'Message', 'Contacted'];
const COL = { time: 1, name: 2, email: 3, phone: 4, qty: 5, total: 6, paid: 8, paidSent: 9, diff: 10, pays: 11, venmo: 12, asked: 13 };

// ---------------------------------------------------------------------------
// Form submissions from the page
// ---------------------------------------------------------------------------
function doPost(e) {
  const p = (e && e.parameter) || {};
  if (p.website) return reply_();  // Honeypot field filled in -> a bot, ignore
  if (p.waitlist === '1') return addToWaitlist_(p);

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  let row;
  try {
    const sheet = getSheet_();
    const qty = Math.max(0, Math.min(5, parseInt(p.quantity, 10) || 0));
    const diff = Math.max(0, Math.min(qty, parseInt(p.diffusers, 10) || 0));
    const pays = qty === 0 ? '' : p.pay === 'venmo' ? 'Venmo (now)' : 'At pickup';
    row = [new Date(), clean_(p.name), clean_(p.email), clean_(p.phone),
           qty, qty * PRICE, clean_(p.message), false, '', diff, pays, '', ''];
    sheet.appendRow(row);
    const r = sheet.getLastRow();
    if (qty > 0) sheet.getRange(r, COL.paid).insertCheckboxes();
  } finally {
    lock.releaseLock();
  }

  const [, name, email, phone, qty, total, message, , , diff, pays] = row;
  try {
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) sendConfirmation_(name, email, qty, total, diff, pays);
  } catch (err) {
    console.error('Confirmation email failed: ' + err);
  }
  if (NOTIFY_OWNER) {
    const subject = qty > 0 ? `Sparkly Alia: ${qty} for ${name} ($${total})` : `Sparkly Alia question from ${name}`;
    MailApp.sendEmail(Session.getEffectiveUser().getEmail(), subject,
      `Name: ${name}\nEmail: ${email}\nPhone: ${phone}\nQuantity: ${qty}\nWith diffuser: ${diff} of ${qty}\nTotal: $${total}\nPays by: ${pays}\n\nMessage:\n${message || '(none)'}`);
  }
  return reply_();
}

// ---------------------------------------------------------------------------
// Repeat-order check: the page asks "has this email or phone ordered already?"
// Answers only with how many they've ordered, nothing else from the sheet.
// ---------------------------------------------------------------------------
function doGet(e) {
  const p = (e && e.parameter) || {};
  if (p.act === 'diff') return diffuserPage_(p.id, p.t);
  if (p.status === '1') {  // How many are left? (the page asks when it loads)
    const sold = totalSold_();
    return json_({ ok: true, cap: CAP, sold, left: Math.max(0, CAP - sold) });
  }
  if (p.check !== '1') return reply_();
  const email = String(p.email || '').trim().toLowerCase();
  const phone = digits_(p.phone);
  let ordered = 0;
  const sheet = getSheet_();
  const n = sheet.getLastRow() - 1;
  if (n > 0 && (email || phone.length >= 7)) {
    sheet.getRange(2, 1, n, COL.qty).getValues().forEach(v => {
      const sameEmail = email && String(v[COL.email - 1]).trim().toLowerCase() === email;
      const samePhone = phone.length >= 7 && digits_(v[COL.phone - 1]) === phone;
      if (sameEmail || samePhone) ordered += Number(v[COL.qty - 1]) || 0;
    });
  }
  return json_({ ok: true, ordered });
}

// Adds up the Quantity column, counting only real order rows (ones with a Timestamp),
// so a total row or notes at the bottom of the sheet don't count as orders
function totalSold_() {
  const sheet = getSheet_();
  const n = sheet.getLastRow() - 1;
  if (n < 1) return 0;
  return sheet.getRange(2, 1, n, COL.qty).getValues()
    .filter(v => v[COL.time - 1] instanceof Date)
    .reduce((t, v) => t + (Number(v[COL.qty - 1]) || 0), 0);
}

// ---------------------------------------------------------------------------
// Wait list (once sold out). Goes on its own tab so it never counts as an order.
// ---------------------------------------------------------------------------
function addToWaitlist_(p) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  let row;
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(WAIT_SHEET) || ss.insertSheet(WAIT_SHEET);
    if (sheet.getLastRow() === 0) {
      sheet.appendRow(WAIT_HEADERS);
      sheet.setFrozenRows(1);
      sheet.getRange(1, 1, 1, WAIT_HEADERS.length).setFontWeight('bold');
    }
    const qty = Math.max(1, Math.min(5, parseInt(p.quantity, 10) || 1));
    row = [new Date(), clean_(p.name), clean_(p.email), clean_(p.phone), qty, clean_(p.message), false];
    sheet.appendRow(row);
    sheet.getRange(sheet.getLastRow(), WAIT_HEADERS.length).insertCheckboxes();
  } finally {
    lock.releaseLock();
  }
  const [, name, email, phone, qty, message] = row;
  try {
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      const first = esc_(String(name).split(' ')[0] || 'there');
      send_(email, "Sold out, but you're on the wait list! ✨", `
        <p>Hi ${first},</p>
        <p>The first batch of sparkly Alias sold out, but more are on the way! You're on the wait list for
           <b>${qty} sparkly Alia${qty > 1 ? 's' : ''}</b>.</p>
        <p>We'll email you as soon as they arrive. Nothing to pay until then.</p>
        <p>🍎 Every dollar goes to the Feeding Champlain Valley food bank, and it's matched. Thank you!</p>
        ${contactBlock_()}`);
    }
  } catch (err) {
    console.error('Wait list email failed: ' + err);
  }
  if (NOTIFY_OWNER) {
    MailApp.sendEmail(Session.getEffectiveUser().getEmail(), `Sparkly Alia WAIT LIST: ${qty} for ${name}`,
      `Name: ${name}\nEmail: ${email}\nPhone: ${phone}\nWould like: ${qty}\n\nMessage:\n${message || '(none)'}`);
  }
  return reply_();
}

// ---------------------------------------------------------------------------
// Asking earlier buyers "with or without diffuser?"
// Menu: Sparkly Alia -> Ask buyers about diffusers. Each buyer whose Diffusers cell
// is blank gets an email with their own link. The link opens a small page; tapping
// a choice there fills in their Diffusers cell. (Opening the link alone changes
// nothing, so email link scanners can't answer for them.)
// ---------------------------------------------------------------------------
function askBuyersAboutDiffusers() {
  const ui = SpreadsheetApp.getUi();
  if (WEB_APP_URL.indexOf('/exec') < 0) return ui.alert('Set WEB_APP_URL at the top of the script first.');
  const sheet = getSheet_();
  const n = sheet.getLastRow() - 1;
  if (n < 1) return ui.alert('No orders yet.');
  const vals = sheet.getRange(2, 1, n, HEADERS.length).getValues();
  const todo = [];
  vals.forEach((v, i) => {
    const email = String(v[COL.email - 1]).trim(), qty = Number(v[COL.qty - 1]) || 0;
    if (qty > 0 && v[COL.diff - 1] === '' && !v[COL.asked - 1] && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
        && v[COL.time - 1] instanceof Date) todo.push(i + 2);
  });
  if (!todo.length) return ui.alert('Everyone with an order has a Diffusers answer or has already been asked.');
  const room = Math.max(0, MailApp.getRemainingDailyQuota() - 10);  // keep a few for new orders
  const now = Math.min(room, todo.length);
  if (!now) return ui.alert(`${todo.length} buyers still to ask, but today's Gmail sending limit is used up. Try again tomorrow.`);
  const go = ui.alert('Ask buyers about diffusers',
    `${todo.length} buyers have no Diffusers answer yet. Send ${now} of them the question now?` +
    (now < todo.length ? `\n\n(Gmail's daily limit allows ${now} today. Run this again tomorrow for the rest.)` : ''),
    ui.ButtonSet.YES_NO);
  if (go !== ui.Button.YES) return;
  let sent = 0;
  for (const r of todo.slice(0, now)) {
    const v = vals[r - 2];
    try {
      sendDiffuserQuestion_(v[COL.name - 1], String(v[COL.email - 1]).trim(), Number(v[COL.qty - 1]), v[COL.time - 1].getTime());
      sheet.getRange(r, COL.asked).setValue(new Date());
      sent++;
    } catch (err) {
      console.error(`Row ${r}: ${err}`);
    }
  }
  ui.alert(`Sent ${sent}. ${todo.length - sent} still to ask.` + (todo.length > sent ? ' Run this again tomorrow.' : ''));
}

// Sends the question to just the selected row, to try it on yourself first
function askSelectedRow() {
  const ui = SpreadsheetApp.getUi();
  const sheet = SpreadsheetApp.getActiveSheet();
  const r = sheet.getActiveRange().getRow();
  if (sheet.getName() !== SHEET_NAME || r < 2) return ui.alert('Click a cell in an order row on the Signups tab first.');
  const v = sheet.getRange(r, 1, 1, HEADERS.length).getValues()[0];
  const email = String(v[COL.email - 1]).trim(), qty = Number(v[COL.qty - 1]) || 0;
  if (!qty || !email || !(v[COL.time - 1] instanceof Date)) return ui.alert('That row needs a timestamp, an email and a quantity.');
  if (ui.alert(`Send the diffuser question to ${v[COL.name - 1]} (${email})?`, ui.ButtonSet.YES_NO) !== ui.Button.YES) return;
  sendDiffuserQuestion_(v[COL.name - 1], email, qty, v[COL.time - 1].getTime());
  sheet.getRange(r, COL.asked).setValue(new Date());
  ui.alert('Sent.');
}

function sendDiffuserQuestion_(name, email, qty, id) {
  const first = esc_(String(name).split(' ')[0] || 'there');
  const link = `${WEB_APP_URL}?act=diff&id=${id}&t=${token_(id, email)}`;
  send_(email, 'One quick tap: with or without diffuser? ✨', `
    <p>Hi ${first},</p>
    <p>Thanks so much for ordering ${qty > 1 ? qty + ' sparkly Alias' : 'a sparkly Alia'}! Our order form had a glitch and
       didn't save one choice: would you like ${qty > 1 ? 'them' : 'yours'} <b>with or without a diffuser</b>?
       Same price, just a different look.</p>
    <p><img src="${PAGE_URL}alia-poster.jpg" alt="Two sparkly Alias, with and without diffusers" width="480" style="max-width:100%;border-radius:12px"></p>
    <p><a href="${link}" style="display:inline-block;background:#e8a21a;color:#fff;padding:14px 26px;border-radius:10px;text-decoration:none;font-weight:bold;font-size:17px">Choose my look →</a></p>
    <p style="color:#555">It takes one tap. (Or just reply "with" or "without".)</p>
    <p>🍎 Every dollar goes to the Feeding Champlain Valley food bank, and it's matched. Thank you!</p>
    ${contactBlock_()}`);
}

// The page the email links to
function diffuserPage_(id, t) {
  const row = findOrder_(id, t);
  const style = `<style>body{font-family:-apple-system,system-ui,Arial,sans-serif;background:#1d1230;color:#fff;margin:0;padding:24px 16px;text-align:center}
    .card{max-width:440px;margin:0 auto;background:#2a1a40;border-radius:20px;padding:24px 20px}
    h1{font-size:26px;margin:0 0 6px}p{line-height:1.45}img{width:100%;border-radius:14px;margin:10px 0}
    button{display:block;width:100%;margin:10px 0;padding:15px;font-size:18px;font-weight:700;border:0;border-radius:12px;cursor:pointer}
    .with{background:#f0a400;color:#1d1230}.without{background:#3aa7e8;color:#fff}
    select{font-size:18px;padding:10px;border-radius:10px;width:100%;margin:6px 0 4px}.muted{color:#c9bcd9;font-size:14px}</style>`;
  if (!row) {
    return HtmlService.createHtmlOutput(`${style}<div class="card"><h1>Hmm, that link didn't work</h1>
      <p>Please reply to the email instead, with "with" or "without". Thanks!</p></div>`)
      .setTitle('Sparkly Alia').addMetaTag('viewport', 'width=device-width, initial-scale=1');
  }
  const { name, qty, diff } = row;
  const first = esc_(String(name).split(' ')[0] || 'there');
  const current = diff === '' ? '' : `<p class="muted">Your current answer: ${diffWords_(qty, Number(diff))}. You can change it below.</p>`;
  const choices = qty === 1
    ? `<button class="with" onclick="save(1)">✨ With diffuser</button><button class="without" onclick="save(0)">🌈 Without</button>`
    : `<p>How many of your ${qty} with a diffuser?</p><select id="n">${
        Array.from({ length: qty + 1 }, (_, n) => `<option value="${n}">${n === 0 ? 'None (all without)' : n === qty ? `All ${qty}` : n + ' with, ' + (qty - n) + ' without'}</option>`).join('')}
      </select><button class="with" onclick="save(+document.getElementById('n').value)">Save my choice</button>`;
  const html = `${style}<div class="card" id="card">
    <h1>Hi ${first}! ✨</h1>
    <p>Your order: <b>${qty} sparkly Alia${qty > 1 ? 's' : ''}</b></p>
    <p>Sorry to ask again! Our order form had a glitch and didn’t save your diffuser choice. Which look would you like?</p>
    <img src="${PAGE_URL}alia-poster.jpg" alt="Left: with diffuser (soft glowing dots). Right: without (rainbow rings)">
    <p class="muted">In this photo: <b>with diffuser</b> on the left (soft glowing dots), <b>without</b> on the right (sparkly rainbow rings)</p>
    ${current}${choices}<p class="muted" id="msg"></p></div>
    <script>
      function save(n) {
        document.querySelectorAll('button,select').forEach(b => b.disabled = true);
        document.getElementById('msg').textContent = 'Saving…';
        google.script.run
          .withSuccessHandler(r => { document.getElementById('card').innerHTML = '<h1>Got it! 🎉</h1><p>' + r + '</p><p>Thanks, and happy holidays!</p>'; })
          .withFailureHandler(() => { document.getElementById('msg').textContent = 'Sorry, that didn’t save. Please reply to the email instead.';
                                      document.querySelectorAll('button,select').forEach(b => b.disabled = false); })
          .saveDiffuserChoice(${JSON.stringify(String(id))}, ${JSON.stringify(String(t))}, n);
      }
    </script>`;
  return HtmlService.createHtmlOutput(html).setTitle('Sparkly Alia: pick your look')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// Called from the page when they tap a choice
function saveDiffuserChoice(id, t, n) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const row = findOrder_(id, t);
    if (!row) throw new Error('Order not found');
    const d = Math.max(0, Math.min(row.qty, parseInt(n, 10) || 0));
    getSheet_().getRange(row.r, COL.diff).setValue(d);
    return `Your ${row.qty > 1 ? row.qty + ' sparkly Alias' : 'sparkly Alia'}: ${diffWords_(row.qty, d)}.`;
  } finally {
    lock.releaseLock();
  }
}

function diffWords_(qty, d) {
  if (qty === 1) return d ? 'with diffuser' : 'without diffuser';
  if (d === 0) return 'all without diffusers';
  if (d >= qty) return 'all with diffusers';
  return `${d} with diffuser${d > 1 ? 's' : ''}, ${qty - d} without`;
}

// Finds the order an emailed link points to. id = the order's timestamp; t proves the link was ours.
function findOrder_(id, t) {
  id = Number(id);
  if (!id || !t) return null;
  const sheet = getSheet_();
  const n = sheet.getLastRow() - 1;
  if (n < 1) return null;
  const vals = sheet.getRange(2, 1, n, COL.diff).getValues();
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    if (v[COL.time - 1] instanceof Date && v[COL.time - 1].getTime() === id) {
      const email = String(v[COL.email - 1]).trim();
      if (token_(id, email) !== t) return null;
      return { r: i + 2, name: v[COL.name - 1], qty: Number(v[COL.qty - 1]) || 0, diff: v[COL.diff - 1] };
    }
  }
  return null;
}

// A short code for each order's link, made with a secret only this script knows
function token_(id, email) {
  const props = PropertiesService.getScriptProperties();
  let secret = props.getProperty('LINK_SECRET');
  if (!secret) { secret = Utilities.getUuid() + Utilities.getUuid(); props.setProperty('LINK_SECRET', secret); }
  const sig = Utilities.computeHmacSha256Signature(`${id}|${String(email).toLowerCase()}`, secret);
  return Utilities.base64EncodeWebSafe(sig).replace(/=+$/, '').slice(0, 22);
}

// Last 10 digits of a phone number, so 1-802-555-1234 and (802) 555 1234 match
function digits_(v) {
  return String(v || '').replace(/\D/g, '').slice(-10);
}

// ---------------------------------------------------------------------------
// Emails
// ---------------------------------------------------------------------------
function sendConfirmation_(name, email, qty, total, diff, pays) {
  const first = esc_(String(name).split(' ')[0] || 'there');
  let subject, body;
  if (qty > 0) {
    const venmo = venmoLink_(total);
    subject = `You're on the list for ${qty} sparkly Alia${qty > 1 ? 's' : ''}! ✨`;
    body = `
      <p>Hi ${first},</p>
      <p>Thanks for signing up! Here's your order:</p>
      <p style="font-size:18px"><b>${qty} × sparkly Alia${diffText_(qty, diff)} · $${total}</b></p>
      <p>${esc_(PICKUP_TEXT)}</p>
      <h3 style="margin-bottom:4px">Paying</h3>
      ${pays === 'Venmo (now)'
        ? `<p style="margin-top:0">💙 <b>Thanks for paying with Venmo!</b> We'll send you a note once your payment comes through. If it didn't go through, you can use the button below.</p>`
        : `<p style="margin-top:0">✅ You'll <b>pay at pickup</b>. If you'd rather pay now, you can use Venmo anytime:</p>`}
      <p><a href="${venmo}" style="display:inline-block;background:#3d95ce;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold">Pay $${total} with Venmo</a></p>
      <p>Or scan this with your phone (Venmo @${esc_(VENMO_USER)}):<br>
        <img src="${PAGE_URL}venmo-qr.png" alt="Venmo QR code" width="180" height="180" style="margin-top:8px"></p>
      <p style="font-size:17px">🍎 <b>Every dollar goes to the Feeding Champlain Valley food bank!</b> Every purchase is matched, so your $${total} becomes <b>$${total * 2} to feed local families</b>. Thank you!</p>
      ${contactBlock_()}`;
  } else {
    subject = 'Thanks for your message about the sparkly Alia ✨';
    body = `
      <p>Hi ${first},</p>
      <p>Thanks for your message! We'll get back to you soon.</p>
      ${contactBlock_()}`;
  }
  send_(email, subject, body);
}

function sendPaymentConfirmation_(name, email, qty, total) {
  const first = esc_(String(name).split(' ')[0] || 'there');
  send_(email, 'Payment received, thank you! 🎉', `
    <p>Hi ${first},</p>
    <p>We've received your payment of <b>$${total}</b> for <b>${qty} sparkly Alia${qty > 1 ? 's' : ''}</b>. Thank you!</p>
    <p>${esc_(PICKUP_TEXT)}</p>
    <p>🍎 Your purchase is matched, so <b>$${total * 2}</b> goes to the Feeding Champlain Valley food bank.</p>
    ${contactBlock_()}`);
}

function diffText_(qty, diff) {
  if (!diff) return '';
  if (diff >= qty) return qty === 1 ? ' with diffuser' : ' (all with diffusers)';
  return ` (${diff} with diffuser${diff > 1 ? 's' : ''})`;
}

function contactBlock_() {
  return `<p style="color:#555;border-top:1px solid #ddd;padding-top:10px;margin-top:20px">
    Questions? Contact ${esc_(CONTACT_NAME)}<br>
    ✉️ <a href="mailto:${CONTACT_EMAIL}">${esc_(CONTACT_EMAIL)}</a> · 📞 ${esc_(CONTACT_PHONE)}</p>`;
}

function send_(to, subject, htmlBody) {
  MailApp.sendEmail({
    to: to, subject: subject, name: 'Sparkly Alia', replyTo: CONTACT_EMAIL,
    htmlBody: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#222;max-width:520px">${htmlBody}</div>`,
  });
}

function venmoLink_(amount) {
  // Venmo's payment page with you as the recipient and the amount filled in
  return 'https://account.venmo.com/pay?txn=pay&recipients=' + encodeURIComponent(VENMO_USER) +
         '&amount=' + amount + '&note=' + encodeURIComponent('Sparkly Alia');
}

// ---------------------------------------------------------------------------
// "Paid?" checkbox -> payment confirmation email
// ---------------------------------------------------------------------------
// Adds a "Sparkly Alia" menu to the sheet. Use it once to turn on payment emails.
function onOpen() {
  SpreadsheetApp.getUi().createMenu('Sparkly Alia')
    .addItem('Turn on payment emails', 'installPaidTrigger')
    .addItem('Ask buyers about diffusers', 'askBuyersAboutDiffusers')
    .addItem('Ask just the selected row (test)', 'askSelectedRow')
    .addToUi();
}

// Run once (from the menu). Ticking "Paid?" then sends the payment email.
function installPaidTrigger() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'onPaidEdit')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('onPaidEdit').forSpreadsheet(ss).onEdit().create();
  getSheet_();
  SpreadsheetApp.getUi().alert('Payment emails are on. Tick "Paid?" on a row to email that person a payment confirmation.');
}

function onPaidEdit(e) {
  const range = e.range;
  const sheet = range.getSheet();
  if (sheet.getName() !== SHEET_NAME || range.getColumn() !== COL.paid || range.getRow() < 2) return;
  if (range.getValue() !== true) return;

  const r = range.getRow();
  const vals = sheet.getRange(r, 1, 1, HEADERS.length).getValues()[0];
  if (vals[COL.paidSent - 1]) return;  // Already sent
  const name = vals[COL.name - 1], email = vals[COL.email - 1];
  const qty = vals[COL.qty - 1], total = vals[COL.total - 1];
  if (!email || !qty) return;

  sendPaymentConfirmation_(name, email, qty, total);
  sheet.getRange(r, COL.paidSent).setValue(new Date());
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function getSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
  }
  // Adds any new header (like "Diffusers") to a sheet made by an older version
  if (sheet.getRange(1, HEADERS.length).getValue() !== HEADERS[HEADERS.length - 1]) {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
  }
  sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold');
  return sheet;
}

// Trim, cap the length, and stop text being treated as a spreadsheet formula
function clean_(v) {
  let s = String(v || '').trim().slice(0, 2000);
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return s;
}

function esc_(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function reply_() {
  return json_({ ok: true });
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
