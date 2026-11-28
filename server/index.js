/* ============================================================
   Sanitas CAR — server de primire a cererilor

   - servește pagina (rădăcina proiectului)
   - primește POST /api/cerere cu DATELE cererii — nu și cu documentul
   - re-validează tot, recalculează împrumutul, construiește el însuși
     PDF-ul și îl trimite pe e-mail (solicitantului și societății)

   De ce nu primim PDF-ul de la browser: tot ce vine de la client poate
   fi înlocuit. Un PDF primit de-a gata ar putea afișa altă sumă decât
   cea din date sau ar putea fi orice alt fișier, trimis apoi mai departe
   cu numele societății pe el.
   ============================================================ */
"use strict";

const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });

const fs = require("fs/promises");
const crypto = require("crypto");
const express = require("express");
const nodemailer = require("nodemailer");

const CFG = require("../assets/js/config.js");
const V = require("../assets/js/validation.js");
const LM = require("../assets/js/loan-math.js");
const N = require("../assets/js/numbers-ro.js");
const Pdf = require("../assets/js/pdf-doc.js");

const ROOT = path.join(__dirname, "..");
const PORT = Number(process.env.PORT) || 3000;
const DRY_RUN = process.env.DRY_RUN === "1";
const CAR_INBOX = process.env.CAR_INBOX || "";
const MAIL_FROM = process.env.MAIL_FROM ||
  (process.env.SMTP_USER ? `"${CFG.org.shortName}" <${process.env.SMTP_USER}>` : "");

/* Câte cereri acceptăm de la aceeași adresă IP într-un interval. Un om
   depune una, poate două; restul e abuz sau un script. */
const RATE_MAX = Number(process.env.RATE_LIMIT_MAX) || 5;
const RATE_WINDOW_MS = (Number(process.env.RATE_LIMIT_WINDOW_MIN) || 15) * 60 * 1000;
/* Plafon general: oricâte adrese ar folosi cineva, serverul nu trimite mai
   mult de atâtea e-mailuri pe oră în numele societății. */
const GLOBAL_MAX_PER_HOUR = Number(process.env.RATE_LIMIT_GLOBAL) || 120;

/* Dacă pagina e găzduită în altă parte decât serverul (de ex. GitHub Pages),
   originile ei se trec aici, separate prin virgulă. */
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || "")
  .split(",").map((o) => o.trim().replace(/\/$/, "")).filter(Boolean);

const app = express();
app.disable("x-powered-by");
/* În spatele unui proxy (Render, Fly, nginx), IP-ul real vine în
   X-Forwarded-For. Îl credem doar dacă ni s-a spus câte proxy-uri sunt. */
app.set("trust proxy", Number(process.env.TRUST_PROXY) || 0);

/* ------------------------------------------------------------
   Antete de securitate, pe toate răspunsurile
   ------------------------------------------------------------ */
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-src blob:",           // previzualizarea PDF-ului generat în pagină
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"     // pagina nu poate fi încadrată în alt site
].join("; ");

app.use((req, res, next) => {
  res.setHeader("Content-Security-Policy", CSP);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  if (req.secure) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  next();
});

/* Nu expunem niciodată folderul serverului (conține .env), fișiere ascunse
   sau fișierele de lucru ale proiectului. */
const BLOCKED = /^\/(server|\.|node_modules)|\.(md|json|lock)$/i;
app.use((req, res, next) => {
  let pathname;
  try { pathname = decodeURIComponent(req.path); }
  catch (e) { return res.status(400).send("Bad request"); }
  if (BLOCKED.test(pathname)) return res.status(404).send("Not found");
  next();
});
app.use(express.static(ROOT, { extensions: ["html"], dotfiles: "deny" }));

/* ------------------------------------------------------------
   Protecții pentru /api
   ------------------------------------------------------------ */
function originAllowed(req) {
  const origin = req.get("origin");
  if (!origin) return true;   // cereri fără Origin nu vin dintr-un browser pe alt site
  const o = origin.replace(/\/$/, "");
  if (ALLOWED_ORIGINS.includes(o)) return true;
  return o === `${req.protocol}://${req.get("host")}`;
}

app.use("/api", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  if (!originAllowed(req)) {
    return res.status(403).json({ ok: false, error: "Cerere venită dintr-o sursă nepermisă." });
  }
  const origin = req.get("origin");
  if (origin && ALLOWED_ORIGINS.includes(origin.replace(/\/$/, ""))) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Max-Age", "600");
  }
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

/* Limitare simplă, în memorie: suficientă pentru un singur proces. */
const hits = new Map();          // ip -> [momentele cererilor]
let globalHits = [];
function rateLimit(req, res, next) {
  const now = Date.now();
  const ip = req.ip || "necunoscut";

  globalHits = globalHits.filter((t) => now - t < 3600 * 1000);
  const mine = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);

  if (mine.length >= RATE_MAX || globalHits.length >= GLOBAL_MAX_PER_HOUR) {
    const wait = mine.length ? Math.ceil((RATE_WINDOW_MS - (now - mine[0])) / 1000) : 3600;
    res.setHeader("Retry-After", String(wait));
    return res.status(429).json({
      ok: false,
      error: "Prea multe cereri într-un timp scurt. Încearcă din nou peste " +
             Math.max(1, Math.ceil(wait / 60)) + " minute."
    });
  }
  mine.push(now);
  hits.set(ip, mine);
  globalHits.push(now);
  next();
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of hits) {
    if (!list.some((t) => now - t < RATE_WINDOW_MS)) hits.delete(ip);
  }
}, 10 * 60 * 1000).unref();

/* ------------------------------------------------------------
   Re-validarea datelor primite. Validările din browser sunt
   pentru confortul utilizatorului; acestea sunt cele care contează.
   ------------------------------------------------------------ */
function validatePayload(body) {
  const a = (body && body.applicant) || {};
  const errors = [];
  const clean = {};

  const checks = {
    fullName: V.fullName(a.fullName),
    idSeries: V.idSeries(a.idSeries),
    idNumber: V.idNumber(a.idNumber),
    idExpiry: V.idExpiry(a.idExpiry),
    idIssuedOn: V.idIssuedOn(a.idIssuedOn),
    idIssuedBy: V.required(a.idIssuedBy, "instituția care a eliberat actul", 3),
    cnp: V.cnp(a.cnp),
    birthPlace: V.required(a.birthPlace, "locul nașterii"),
    county: V.required(a.county, "județul"),
    city: V.required(a.city, "localitatea"),
    street: V.required(a.street, "strada"),
    streetNo: V.required(a.streetNo, "numărul", 1),
    iban: V.iban(a.iban),
    email: V.email(a.email),
    phone: V.phone(a.phone),
    employer: V.required(a.employer, "unitatea angajatoare", 3),
    employerAddress: V.required(a.employerAddress, "sediul unității", 5),
    jobTitle: V.required(a.jobTitle, "funcția"),
    department: V.optional(a.department),
    badgeNo: V.optional(a.badgeNo),
    netSalary: V.netSalary(a.netSalary)
  };

  for (const [field, result] of Object.entries(checks)) {
    if (result.ok) {
      clean[field] = result.value;
      if (field === "iban") { clean.ibanFormatted = result.formatted; clean.bank = result.bank; }
    } else errors.push(`${field}: ${result.msg}`);
  }

  if (a.privacyAck !== true) {
    errors.push("privacyAck: confirmarea notei de informare este obligatorie.");
  }

  // Termenii împrumutului se recalculează pe server, nu se preiau de la client.
  const principal = Number(body && body.loan && body.loan.principal);
  const months = Number(body && body.loan && body.loan.months);
  if (!LM.AMOUNTS.includes(principal)) {
    errors.push(`loan.principal: suma trebuie să fie una dintre ${LM.AMOUNTS.join(", ")} lei.`);
  }
  if (!Number.isInteger(months) || months < LM.MIN_MONTHS || months > LM.MAX_MONTHS) {
    errors.push(`loan.months: perioada trebuie să fie între ${LM.MIN_MONTHS} și ${LM.MAX_MONTHS} luni.`);
  }

  // Girantul e opțional: îl validăm doar dacă cererea chiar vine cu unul.
  const g = body && body.guarantor;
  let guarantor = null;
  if (g && typeof g === "object") {
    const gChecks = {
      fullName: V.fullName(g.fullName),
      idSeries: V.idSeries(g.idSeries),
      idNumber: V.idNumber(g.idNumber),
      idIssuedOn: V.idIssuedOn(g.idIssuedOn),
      idExpiry: V.idExpiry(g.idExpiry),
      idIssuedBy: V.required(g.idIssuedBy, "instituția care a eliberat actul", 3),
      cnp: V.cnp(g.cnp),
      birthPlace: V.required(g.birthPlace, "locul nașterii girantului"),
      county: V.required(g.county, "județul girantului"),
      city: V.required(g.city, "localitatea girantului"),
      street: V.required(g.street, "strada girantului"),
      streetNo: V.required(g.streetNo, "numărul", 1),
      phone: V.phone(g.phone),
      email: V.email(g.email),
      employer: V.required(g.employer, "unitatea angajatoare a girantului", 3),
      employerAddress: V.required(g.employerAddress, "sediul unității girantului", 5),
      jobTitle: V.required(g.jobTitle, "funcția girantului"),
      department: V.optional(g.department),
      badgeNo: V.optional(g.badgeNo),
      relation: V.required(g.relation, "calitatea girantului", 3),
      netSalary: V.netSalary(g.netSalary)
    };
    guarantor = {};
    for (const [field, result] of Object.entries(gChecks)) {
      if (result.ok) guarantor[field] = result.value;
      else errors.push(`guarantor.${field}: ${result.msg}`);
    }
    if (guarantor.cnp && guarantor.cnp === clean.cnp) {
      errors.push("guarantor.cnp: girantul nu poate fi aceeași persoană cu solicitantul.");
    }
    // Datele girantului sunt ale altcuiva: solicitantul declară că acesta știe.
    if (body.guarantorInformed !== true) {
      errors.push("guarantorInformed: confirmă că girantul a fost informat și este de acord.");
    }
  }

  if (errors.length) return { ok: false, errors };

  const loan = LM.simulate(principal, months);
  loan.netSalary = clean.netSalary;
  loan.debtRatio = LM.debtRatio(loan.monthlyPayment, clean.netSalary);
  if (guarantor) {
    guarantor.debtRatio = LM.debtRatio(loan.monthlyPayment, guarantor.netSalary);
  }

  return { ok: true, applicant: clean, guarantor, loan };
}

/* Numărul de înregistrare îl dă serverul, nu browserul: data și ora
   României, plus trei caractere la întâmplare, ca două cereri depuse în
   aceeași secundă să nu primească același număr. Fără 0/O și 1/I, care
   se confundă la telefon. */
const REG_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function newRegNo(date) {
  let suffix = "";
  for (let i = 0; i < 3; i++) suffix += REG_ALPHABET[crypto.randomInt(REG_ALPHABET.length)];
  return `${Pdf.registrationNumber(date)}-${suffix}`;
}

function buildPdf(parsed) {
  const built = Pdf.build(
    Object.assign({}, parsed.applicant, { loan: parsed.loan, guarantor: parsed.guarantor }),
    { regNo: parsed.regNo, issuedAt: parsed.issuedAt }
  );
  return {
    filename: Pdf.fileName(parsed.applicant.fullName),
    content: Buffer.from(built.doc.output("arraybuffer")),
    contentType: "application/pdf"
  };
}

/* ------------------------------------------------------------
   Transport SMTP
   ------------------------------------------------------------ */
let transporter = null;
function getTransporter() {
  if (transporter) return transporter;
  if (!process.env.SMTP_HOST) {
    throw new Error("SMTP nu este configurat. Completează server/.env (sau pornește cu DRY_RUN=1).");
  }
  const port = Number(process.env.SMTP_PORT) || 587;
  const secure = process.env.SMTP_SECURE === "true" || port === 465;
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure,
    requireTLS: !secure,   // cererile conțin CNP și IBAN: niciodată în clar
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
      : undefined
  });
  return transporter;
}

/* ------------------------------------------------------------
   Conținutul e-mailurilor
   ------------------------------------------------------------ */
const money = (v) =>
  new Intl.NumberFormat("ro-RO", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v) + " lei";
const pct = (v, d) =>
  v == null ? "—" : new Intl.NumberFormat("ro-RO", { minimumFractionDigits: d, maximumFractionDigits: d }).format(v) + "%";
const dateRo = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
  return m ? `${m[3]}.${m[2]}.${m[1]}` : String(iso || "");
};
/* Momentul depunerii, ca zi de calendar în România (serverul poate fi pe alt fus). */
const dayInRomania = (date) =>
  new Intl.DateTimeFormat("ro-RO", {
    timeZone: "Europe/Bucharest", day: "2-digit", month: "2-digit", year: "numeric"
  }).format(date);
const monthsRo = (n) => (n === 1 ? "1 lună" : `${n} luni`);
const overLimit = (x) => x && x.debtRatio != null && x.debtRatio > LM.COMFORT_RATIO * 100;
const address = (x) => `${x.street} nr. ${String(x.streetNo).replace(/^nr\.?\s*/i, "")}, ${x.city}, ${x.county}`;
/* În corpul e-mailului către solicitant arătăm doar capetele contului. */
const maskIban = (iban) => `${iban.slice(0, 4)} •••• •••• ${iban.slice(-4)}`;

function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** Care dintre cele două contracte-cadru se aplică acestei cereri. */
function contractType(d) {
  return d.guarantor ? "CU GIRANT" : "FĂRĂ GIRANT";
}

const NEXT_STEPS = [
  "Sanitas CAR analizează cererea și pregătește contractul din datele trimise.",
  "Primești contractul pe e-mail, îl citești și îl semnezi electronic, după o scurtă identificare video.",
  "După ce semnează și Sanitas CAR, banii sunt virați în contul indicat în cerere."
];

function contactLine() {
  const o = CFG.org;
  return [o.email, o.phone, o.website].filter(Boolean).join(" · ");
}

function applicantMail(d) {
  const { applicant: a, loan: l, regNo } = d;
  const summary = [
    ["Sumă solicitată", money(l.principal)],
    ["Perioadă", monthsRo(l.months)],
    ["Dobândă fixă", `${pct(l.annualRatePct, 0)} pe an (DAE ${pct(l.aprPct, 2)})`],
    ["Rată lunară estimată", money(l.monthlyPayment)],
    ["Total de rambursat", money(l.totalRepayment)],
    ["Cont pentru virament", maskIban(a.iban) + (a.bank ? ` (${a.bank})` : "")]
  ];
  const contact = contactLine();
  return {
    subject: `Cererea ta de împrumut Sanitas CAR — ${regNo}`,
    text: [
      `Bună, ${a.fullName},`,
      ``,
      `Am înregistrat cererea ta de înscriere și acordare împrumut cu numărul ${regNo}.`,
      `Documentul este atașat acestui e-mail, în format PDF. Nu trebuie semnat sau tipărit.`,
      ``,
      `Rezumatul cererii:`,
      ...summary.map(([k, v]) => `  • ${k}: ${v}`),
      ...(d.guarantor ? [``, `Cererea a fost înregistrată cu girant: ${d.guarantor.fullName}.`] : []),
      ``,
      `Ce urmează:`,
      ...NEXT_STEPS.map((s, i) => `  ${i + 1}. ${s}`),
      ``,
      `Dacă nu ai depus tu această cerere, răspunde la acest e-mail ca să o anulăm.`,
      ``,
      `Cu stimă,`,
      CFG.org.shortName,
      ...(contact ? [contact] : [])
    ].join("\n"),
    html: `
      <div style="font-family:Arial,Helvetica,sans-serif;color:#16181d;line-height:1.6;max-width:560px">
        <p>Bună, <strong>${escapeHtml(a.fullName)}</strong>,</p>
        <p>Am înregistrat cererea ta de înscriere și acordare împrumut cu numărul
           <strong>${escapeHtml(regNo)}</strong>. Documentul este atașat în format PDF —
           nu trebuie semnat sau tipărit.</p>
        <table cellpadding="8" style="border-collapse:collapse;font-size:14px;margin:18px 0;width:100%">
          ${summary.map(([k, v], i) => `<tr>
            <td style="border-bottom:1px solid #e4e7ec;color:#6b7280">${escapeHtml(k)}</td>
            <td style="border-bottom:1px solid #e4e7ec;text-align:right${i === 3 ? ";color:#EA1B23;font-weight:bold" : ""}">${escapeHtml(v)}</td>
          </tr>`).join("")}
        </table>
        ${d.guarantor ? `<p>Cererea a fost înregistrată cu girant: <strong>${escapeHtml(d.guarantor.fullName)}</strong>.</p>` : ""}
        <p style="margin-bottom:6px"><strong>Ce urmează</strong></p>
        <ol style="margin-top:0;padding-left:20px">
          ${NEXT_STEPS.map((s) => `<li>${escapeHtml(s)}</li>`).join("")}
        </ol>
        <p style="color:#6b7280;font-size:13px">Dacă nu ai depus tu această cerere, răspunde la acest
           e-mail ca să o anulăm.</p>
        <p style="color:#6b7280;font-size:13px">${escapeHtml(CFG.org.shortName)}${contact ? "<br>" + escapeHtml(contact) : ""}</p>
      </div>`
  };
}

/* Ce trebuie să vadă funcționarul înainte de orice altceva. */
function officeFlags(d) {
  const flags = [];
  if (overLimit(d.loan)) {
    flags.push(`Rata ia ${pct(d.loan.debtRatio, 1)} din salariul de bază al solicitantului — peste pragul orientativ.` +
      (d.guarantor ? "" : " Cererea este FĂRĂ girant."));
  }
  if (overLimit(d.guarantor)) {
    flags.push(`Rata ar lua ${pct(d.guarantor.debtRatio, 1)} din salariul de bază al girantului — peste pragul orientativ.`);
  }
  return flags;
}

function personRows(x, isGuarantor) {
  return [
    ["Nume și prenume", x.fullName],
    ["CNP", x.cnp],
    ["Locul nașterii", x.birthPlace],
    ["Act de identitate", `seria ${x.idSeries} nr. ${x.idNumber}`],
    ["Eliberat", `${dateRo(x.idIssuedOn)}, ${x.idIssuedBy}`],
    ["Valabil până la", dateRo(x.idExpiry)],
    ["Domiciliu", address(x)],
    ["Telefon", x.phone],
    ["E-mail", x.email],
    ...(isGuarantor ? [] : [["IBAN", V.groupIban(x.iban) + (x.bank ? ` (${x.bank})` : "")]]),
    ["Unitatea", x.employer],
    ["Sediul unității", x.employerAddress],
    ["Funcția", x.jobTitle],
    ["Secția", x.department || "—"],
    ["Marca", x.badgeNo || "—"],
    ...(isGuarantor ? [["Calitatea față de solicitant", x.relation]] : []),
    ["Salariu net de bază", `${money(x.netSalary)} (${N.lei(x.netSalary)})`]
  ];
}

function loanRows(d) {
  const l = d.loan;
  return [
    ["Sumă", `${money(l.principal)} (${N.lei(l.principal)})`],
    ["Perioadă", monthsRo(l.months)],
    ["Dobândă", `${pct(l.annualRatePct, 0)} pe an · DAE ${pct(l.aprPct, 2)}`],
    ["Rată lunară", money(l.monthlyPayment)],
    ["Total de rambursat", money(l.totalRepayment)],
    ["Rata în venitul solicitantului", pct(l.debtRatio, 1)],
    ...(d.guarantor ? [["Rata în venitul girantului", pct(d.guarantor.debtRatio, 1)]] : [])
  ];
}

function officeMail(d) {
  const { applicant: a, loan: l, guarantor: g, regNo } = d;
  const flags = officeFlags(d);
  const block = (title, rows) => [title, ...rows.map(([k, v]) => `  ${k}: ${v}`), ""];

  const htmlTable = (title, rows) => `
    <h3 style="font-size:14px;margin:22px 0 6px;color:#16181d">${escapeHtml(title)}</h3>
    <table cellpadding="6" style="border-collapse:collapse;font-size:13.5px;width:100%">
      ${rows.map(([k, v]) => `<tr>
        <td style="border-bottom:1px solid #e4e7ec;color:#6b7280;width:38%;vertical-align:top">${escapeHtml(k)}</td>
        <td style="border-bottom:1px solid #e4e7ec">${escapeHtml(v)}</td></tr>`).join("")}
    </table>`;

  return {
    subject: `[Cerere nouă · ${contractType(d)}] ${a.fullName} — ${money(l.principal)} / ${l.months} luni — ${regNo}`,
    text: [
      `Cerere nouă depusă online — ${regNo}`,
      ``,
      `CONTRACT-CADRU DE FOLOSIT: ${contractType(d)}`,
      ...(flags.length ? [``, `ATENȚIE:`, ...flags.map((f) => `  ! ${f}`)] : []),
      ``,
      ...block("SOLICITANT", personRows(a, false)),
      ...block("ÎMPRUMUT", loanRows(d)),
      ...(g ? block("GIRANT (semnează Anexa 1 — angajament fideiusor)", personRows(g, true))
            : ["GIRANT: cererea este depusă fără girant.", ""]),
      `Solicitantul a confirmat că a citit nota de informare privind datele personale` +
        (g ? ` și că girantul a fost informat și este de acord.` : `.`),
      ``,
      `Atașamente: cererea în PDF, datele pentru contract (.json) și un rând pentru registrul Excel (.csv).`,
      `Răspunsul la acest e-mail ajunge direct la solicitant.`
    ].join("\n"),
    html: `
      <div style="font-family:Arial,Helvetica,sans-serif;color:#16181d;line-height:1.5;max-width:640px">
        <p style="margin:0 0 4px;color:#6b7280;font-size:13px">Cerere nouă depusă online · ${escapeHtml(regNo)}</p>
        <h2 style="margin:0 0 12px;font-size:20px">${escapeHtml(a.fullName)} — ${escapeHtml(money(l.principal))} / ${escapeHtml(monthsRo(l.months))}</h2>
        <p style="margin:0 0 14px">
          <span style="display:inline-block;padding:6px 12px;border-radius:6px;font-weight:bold;font-size:13px;color:#fff;background:${g ? "#16181d" : "#EA1B23"}">
            CONTRACT-CADRU: ${contractType(d)}</span>
        </p>
        ${flags.length ? `<div style="border:1px solid #f3c2c4;background:#fef3f3;border-radius:8px;padding:10px 14px;font-size:13.5px;color:#b4232a">
          <strong>De văzut înainte de completare</strong>
          <ul style="margin:6px 0 0;padding-left:18px">${flags.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>
        </div>` : ""}
        <p style="font-size:13.5px;margin:14px 0 0">
          <a href="mailto:${escapeHtml(a.email)}" style="color:#EA1B23">Scrie-i solicitantului</a> ·
          <a href="tel:${escapeHtml(a.phone)}" style="color:#EA1B23">Sună: ${escapeHtml(a.phone)}</a>
          ${g ? ` · <a href="tel:${escapeHtml(g.phone)}" style="color:#EA1B23">Sună girantul: ${escapeHtml(g.phone)}</a>` : ""}
        </p>
        ${htmlTable("Împrumut", loanRows(d))}
        ${htmlTable("Solicitant", personRows(a, false))}
        ${g ? htmlTable("Girant — semnează Anexa 1 (angajament fideiusor)", personRows(g, true))
            : `<p style="font-size:13.5px;margin-top:22px"><strong>Girant:</strong> cererea este depusă fără girant.</p>`}
        <p style="font-size:12.5px;color:#6b7280;margin-top:22px">
          Solicitantul a confirmat că a citit nota de informare privind datele personale${g ? " și că girantul a fost informat și este de acord" : ""}.<br>
          Atașamente: cererea în PDF, datele pentru contract (.json) și un rând pentru registrul Excel (.csv).
          Răspunsul la acest e-mail ajunge direct la solicitant.
        </p>
      </div>`
  };
}

/**
 * Datele cererii în format structurat, atașate e-mailului administrativ.
 * Societatea completează contractul-cadru din ele, fără să retasteze nimic —
 * retastarea unui CNP sau a unui IBAN e exact locul unde apar greșelile.
 */
function contractDataAttachment(parsed) {
  const { applicant: a, loan: l, guarantor: g } = parsed;
  const person = (x) => ({
    numeComplet: x.fullName,
    cnp: x.cnp,
    loculNasterii: x.birthPlace,
    serieCI: x.idSeries,
    numarCI: x.idNumber,
    dataEliberariiCI: x.idIssuedOn,
    eliberatDe: x.idIssuedBy,
    valabilitateCI: x.idExpiry,
    judet: x.county,
    localitate: x.city,
    strada: x.street,
    numarStrada: x.streetNo,
    telefon: x.phone,
    email: x.email,
    unitatea: x.employer,
    sediulUnitatii: x.employerAddress,
    functia: x.jobTitle,
    sectia: x.department || null,
    marca: x.badgeNo || null,
    salariuNetDeBaza: x.netSalary,
    salariuNetDeBazaInLitere: N.lei(x.netSalary)
  });

  const payload = {
    numarInregistrare: parsed.regNo,
    dataDepunerii: parsed.issuedAt.toISOString(),
    contractCadru: contractType(parsed),
    solicitant: Object.assign(person(a), { iban: a.iban, banca: a.bank || null }),
    imprumut: {
      suma: l.principal,
      sumaInLitere: N.lei(l.principal),
      luni: l.months,
      dobandaAnualaPct: l.annualRatePct,
      daePct: l.aprPct,
      rataLunara: l.monthlyPayment,
      totalDeRambursat: l.totalRepayment,
      costTotal: l.totalInterest,
      rataInVenitPct: l.debtRatio
    },
    girant: g ? Object.assign(person(g), {
      calitate: g.relation,
      rataInVenitPct: g.debtRatio,
      // Anexa 1: fideiusorul garantează suma împrumutului, plus accesoriile.
      sumaGarantata: l.principal,
      sumaGarantataInLitere: N.lei(l.principal)
    }) : null,
    confirmari: {
      notaDeInformareCitita: true,
      girantInformat: g ? true : null,
      laData: parsed.issuedAt.toISOString()
    },
    // Cine semnează contractul electronic, cu identificare video.
    semnatari: [
      { rol: "Titular", nume: a.fullName, email: a.email, telefon: a.phone },
      ...(g ? [{ rol: "Girant", nume: g.fullName, email: g.email, telefon: g.phone }] : []),
      { rol: "Sanitas CAR", nume: CFG.org.name, email: CFG.org.email || null, telefon: CFG.org.phone || null }
    ]
  };

  return {
    filename: Pdf.fileName(a.fullName).replace(/^Cerere_/, "Date_").replace(/\.pdf$/, ".json"),
    content: Buffer.from(JSON.stringify(payload, null, 2), "utf8"),
    contentType: "application/json; charset=utf-8"
  };
}

/**
 * Un rând gata de lipit în registrul de cereri ținut în Excel.
 * Separator „;” și BOM, cum așteaptă Excelul românesc. CNP-ul și telefonul
 * sunt marcate ca text: altfel Excel transformă CNP-ul în 1,8E+12 și taie
 * zeroul din fața telefonului.
 */
function registerRowAttachment(parsed) {
  const { applicant: a, loan: l, guarantor: g } = parsed;
  const asText = (v) => `="${String(v).replace(/"/g, "")}"`;
  const num = (v) => (v == null ? "" : String(v).replace(".", ","));
  const columns = [
    ["Nr. înregistrare", parsed.regNo],
    ["Data depunerii", dayInRomania(parsed.issuedAt)],
    ["Contract", contractType(parsed)],
    ["Nume și prenume", a.fullName],
    ["CNP", asText(a.cnp)],
    ["Telefon", asText(a.phone)],
    ["E-mail", a.email],
    ["IBAN", a.iban],
    ["Banca", a.bank || ""],
    ["Unitatea", a.employer],
    ["Funcția", a.jobTitle],
    ["Suma (lei)", num(l.principal)],
    ["Luni", num(l.months)],
    ["Rata lunară (lei)", num(l.monthlyPayment)],
    ["Total de rambursat (lei)", num(l.totalRepayment)],
    ["Salariu net de bază (lei)", num(a.netSalary)],
    ["Rata în venit (%)", num(l.debtRatio)],
    ["Girant", g ? g.fullName : ""],
    ["CNP girant", g ? asText(g.cnp) : ""],
    ["Telefon girant", g ? asText(g.phone) : ""],
    ["E-mail girant", g ? g.email : ""]
  ];
  const cell = (v) => {
    let s = String(v == null ? "" : v);
    // Un text care începe cu = + - @ ar fi executat de Excel ca formulă.
    if (/^[=+\-@\t\r]/.test(s) && !/^="[^"]*"$/.test(s)) s = "'" + s;
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [columns.map((c) => cell(c[0])).join(";"), columns.map((c) => cell(c[1])).join(";")].join("\r\n") + "\r\n";
  return {
    filename: Pdf.fileName(a.fullName).replace(/^Cerere_/, "Registru_").replace(/\.pdf$/, ".csv"),
    content: Buffer.from("﻿" + csv, "utf8"),
    contentType: "text/csv; charset=utf-8"
  };
}

/* ------------------------------------------------------------
   Endpoint
   ------------------------------------------------------------ */
app.post("/api/cerere", rateLimit, express.json({ limit: "64kb" }), async (req, res) => {
  /* Capcană pentru roboți: câmpul „website” e invizibil pentru oameni. Cine îl
     completează primește un răspuns care arată a succes, dar nu pleacă nimic. */
  if (req.body && typeof req.body.website === "string" && req.body.website.trim() !== "") {
    return res.json({ ok: true, regNo: Pdf.registrationNumber(new Date()), issuedAt: new Date().toISOString() });
  }

  const parsed = validatePayload(req.body);
  if (!parsed.ok) {
    return res.status(400).json({ ok: false, error: "Date invalide.", details: parsed.errors });
  }

  parsed.issuedAt = new Date();
  parsed.regNo = newRegNo(parsed.issuedAt);

  try {
    const pdf = buildPdf(parsed);
    const toApplicant = applicantMail(parsed);
    const toOffice = officeMail(parsed);
    const officeAttachments = [pdf, contractDataAttachment(parsed), registerRowAttachment(parsed)];

    if (DRY_RUN) {
      // Datele sunt personale chiar și la probă: folder și fișiere citibile doar de proprietar.
      const dir = path.join(__dirname, "cereri");
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const stamp = parsed.issuedAt.toISOString().replace(/[:.]/g, "-");
      const save = (name, content) =>
        fs.writeFile(path.join(dir, `${stamp}_${name}`), content, { mode: 0o600 });
      for (const file of officeAttachments) await save(file.filename, file.content);
      await save("email-societate.html", toOffice.html);
      await save("email-societate.txt", `Subiect: ${toOffice.subject}\n\n${toOffice.text}`);
      await save("email-solicitant.html", toApplicant.html);
      console.log(`[DRY_RUN] Cerere salvată local: ${parsed.regNo}`);
      return res.json({ ok: true, regNo: parsed.regNo, issuedAt: parsed.issuedAt.toISOString(), dryRun: true });
    }

    const tx = getTransporter();

    /* Întâi societatea: dacă acest e-mail nu pleacă, cererea nu există și
       solicitantul nu trebuie să primească o confirmare. */
    if (CAR_INBOX) {
      await tx.sendMail({
        from: MAIL_FROM, to: CAR_INBOX, replyTo: parsed.applicant.email,
        subject: toOffice.subject, text: toOffice.text, html: toOffice.html,
        attachments: officeAttachments
      });
    }
    await tx.sendMail({
      from: MAIL_FROM, to: parsed.applicant.email, replyTo: CAR_INBOX || undefined,
      subject: toApplicant.subject, text: toApplicant.text, html: toApplicant.html,
      attachments: [pdf]
    });

    // În jurnal intră doar numărul cererii — niciun nume, nicio adresă.
    console.log(`Cerere trimisă: ${parsed.regNo}`);
    res.json({ ok: true, regNo: parsed.regNo, issuedAt: parsed.issuedAt.toISOString() });
  } catch (err) {
    console.error(`Eroare la cererea ${parsed.regNo}:`, err && err.message);
    res.status(502).json({ ok: false, error: "Cererea nu a putut fi trimisă. Încearcă din nou peste câteva minute." });
  }
});

app.get("/api/health", (_req, res) => res.json({ ok: true }));

/* Orice altă eroare: un răspuns scurt, fără detalii despre server. */
app.use((err, _req, res, _next) => {
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({ ok: false, error: "Cererea trimisă este prea mare." });
  }
  if (err && (err.type === "entity.parse.failed" || err.status === 400)) {
    return res.status(400).json({ ok: false, error: "Cerere invalidă." });
  }
  console.error("Eroare neașteptată:", err && err.message);
  res.status(500).json({ ok: false, error: "A apărut o eroare. Încearcă din nou." });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Sanitas CAR pornit pe http://localhost:${PORT}`);
    if (DRY_RUN) {
      console.log("Mod DRY_RUN: cererile se salvează în server/cereri/, fără e-mailuri.");
      return;
    }
    // Lipsurile de configurare se spun la pornire, nu la prima cerere a unui om.
    if (!process.env.SMTP_HOST) console.log("ATENȚIE: SMTP neconfigurat — completează server/.env.");
    if (!CAR_INBOX) console.log("ATENȚIE: CAR_INBOX lipsește — societatea NU va primi cererile.");
    if (!MAIL_FROM) console.log("ATENȚIE: MAIL_FROM lipsește — completează expeditorul în server/.env.");
  });
}

module.exports = app;
