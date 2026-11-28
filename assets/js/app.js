/* ============================================================
   Sanitas CAR — logica paginii
   - simulator (sume + glisor perioadă + calcul live)
   - tabel de referință
   - validare la tastare
   - generare PDF + trimitere pe e-mail
   ============================================================ */
(function () {
  "use strict";

  var LM = window.LoanMath;
  var V = window.Validators;

  /* Endpoint-ul care trimite e-mailurile (vezi folderul server/).
     Poate fi suprascris cu <meta name="sanitas-api" content="https://..."> */
  var apiMeta = document.querySelector('meta[name="sanitas-api"]');
  var API_URL = (apiMeta && apiMeta.content) || "api/cerere";

  var state = { principal: LM.DEFAULT_AMOUNT, months: LM.DEFAULT_MONTHS };

  var $ = function (sel) { return document.querySelector(sel); };
  var $$ = function (sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); };

  /* ============================================================
     1. SIMULATOR
     ============================================================ */
  var nfPlain = new Intl.NumberFormat("ro-RO", { maximumFractionDigits: 2 });
  var nfPct = new Intl.NumberFormat("ro-RO", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  var plainLei = function (v) { return LM.whole(v).replace(" lei", ""); };

  /* Sumele, reperele glisorului și toate textele despre dobândă se construiesc
     din assets/js/config.js: administratorul schimbă o cifră într-un singur loc. */
  (function buildFromConfig() {
    var grid = $("#amountGrid");
    LM.AMOUNTS.forEach(function (amount) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "amount-btn";
      btn.dataset.amount = amount;
      btn.appendChild(document.createTextNode(plainLei(amount) + " "));
      var unit = document.createElement("span");
      unit.textContent = "lei";
      btn.appendChild(unit);
      grid.appendChild(btn);
    });

    var ticks = $("#sliderTicks");
    LM.TABLE_TERMS.forEach(function (months) {
      if (months < LM.MIN_MONTHS || months > LM.MAX_MONTHS) return;
      var tick = document.createElement("button");
      tick.type = "button";
      tick.className = "tick";
      tick.dataset.months = months;
      tick.textContent = months;
      tick.setAttribute("aria-label", "Alege " + LM.monthsLabel(months));
      ticks.appendChild(tick);
    });

    var range = $("#months");
    range.min = LM.MIN_MONTHS;
    range.max = LM.MAX_MONTHS;
    range.value = state.months;
    $("#monthsHint").textContent =
      "Glisează pentru a alege între " + LM.MIN_MONTHS + " și " + LM.MAX_MONTHS + " de luni.";

    var sample = LM.simulate(LM.DEFAULT_AMOUNT, LM.DEFAULT_MONTHS);
    var texts = {
      rate: nfPlain.format(LM.ANNUAL_RATE * 100),
      apr: sample.aprPct == null ? "—" : nfPct.format(sample.aprPct),
      amountRange: plainLei(LM.AMOUNTS[0]) + " – " + LM.whole(LM.AMOUNTS[LM.AMOUNTS.length - 1]),
      monthRange: LM.MIN_MONTHS + " – " + LM.MAX_MONTHS + " luni",
      example: "Exemplu: pentru " + LM.whole(sample.principal) + " pe " + LM.monthsLabel(sample.months) +
        " plătești " + sample.months + " rate de " + LM.money(sample.monthlyPayment) +
        ", în total " + LM.money(sample.totalRepayment) + "."
    };
    $$("[data-cfg]").forEach(function (el) {
      if (texts[el.dataset.cfg] != null) el.textContent = texts[el.dataset.cfg];
    });

    // Datele de identificare ale societății, doar cele completate.
    var org = (window.SanitasConfig && window.SanitasConfig.org) || {};
    var legal = [
      org.name && (org.address || org.cif) ? org.name : "",
      org.address,
      org.cif ? "CIF " + org.cif : "",
      org.registryNo ? "Registrul de evidență BNR nr. " + org.registryNo : "",
      org.email, org.phone
    ].filter(Boolean).join(" · ");
    if (legal) {
      $("#footerLegal").textContent = legal;
      $("#footerLegal").hidden = false;
    }
  })();

  var amountButtons = $$(".amount-btn");
  var monthsInput = $("#months");
  var monthsOut = $("#monthsOut");

  function renderSimulation() {
    var sim = LM.simulate(state.principal, state.months);

    $("#rateValue").textContent = new Intl.NumberFormat("ro-RO", {
      minimumFractionDigits: 2, maximumFractionDigits: 2
    }).format(sim.monthlyPayment);

    $("#resAmount").textContent = LM.whole(sim.principal);
    $("#resMonths").textContent = LM.monthsLabel(sim.months);
    $("#resTotal").textContent = LM.money(sim.totalRepayment);
    $("#resInterest").textContent = LM.money(sim.totalInterest);
    $("#resApr").textContent = sim.aprPct == null ? "—" : nfPct.format(sim.aprPct);

    $("#sumAmount").textContent = LM.whole(sim.principal);
    $("#sumMonths").textContent = LM.monthsLabel(sim.months);
    $("#sumRate").textContent = LM.money(sim.monthlyPayment);
    $("#sumTotal").textContent = LM.money(sim.totalRepayment);

    monthsOut.textContent = LM.monthsLabel(sim.months);
    highlightTable();
    renderDebtRatio();
    updateGuarantorState();
  }

  function setAmount(value) {
    state.principal = value;
    amountButtons.forEach(function (btn) {
      var active = Number(btn.dataset.amount) === value;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    renderSimulation();
  }

  function setMonths(value) {
    var n = Math.min(LM.MAX_MONTHS, Math.max(LM.MIN_MONTHS, Math.round(Number(value) || 1)));
    state.months = n;
    if (Number(monthsInput.value) !== n) monthsInput.value = n;
    updateSliderFill();
    $$(".tick").forEach(function (tick) {
      tick.classList.toggle("is-active", Number(tick.dataset.months) === n);
    });
    renderSimulation();
  }

  /**
   * Poziția orizontală a unei valori pe cursa glisorului.
   * Centrul butonului nu ajunge niciodată la marginile barei: pleacă de la
   * jumătate de buton și se oprește cu jumătate de buton înainte de capăt.
   * Aceeași formulă e folosită și pentru umplerea barei, și pentru etichete,
   * ca eticheta „6” să stea fix sub poziția în care glisorul arată 6 luni.
   */
  function positionFor(months) {
    var fraction = (months - LM.MIN_MONTHS) / (LM.MAX_MONTHS - LM.MIN_MONTHS);
    return "calc(var(--thumb) / 2 + " + fraction.toFixed(5) + " * (100% - var(--thumb)))";
  }

  /* Umple bara pe partea deja parcursă (Chrome/Safari). */
  function updateSliderFill() {
    monthsInput.style.setProperty("--fill", positionFor(state.months));
  }

  /* Așază etichetele de sub glisor la poziția reală a lunii pe care o marchează. */
  function placeTicks() {
    $$(".tick").forEach(function (tick) {
      tick.style.setProperty("--pos", positionFor(Number(tick.dataset.months)));
    });
  }

  amountButtons.forEach(function (btn) {
    btn.addEventListener("click", function () { setAmount(Number(btn.dataset.amount)); });
  });
  monthsInput.addEventListener("input", function () { setMonths(monthsInput.value); });
  $$(".tick").forEach(function (tick) {
    tick.addEventListener("click", function () { setMonths(Number(tick.dataset.months)); });
  });

  /* ============================================================
     2. TABEL DE REFERINȚĂ
     ============================================================ */
  function buildTable() {
    var body = $("#refTableBody");
    body.innerHTML = "";
    LM.AMOUNTS.forEach(function (amount) {
      var tr = document.createElement("tr");
      tr.dataset.amount = amount;

      var th = document.createElement("td");
      th.textContent = LM.whole(amount);
      tr.appendChild(th);

      LM.TABLE_TERMS.forEach(function (months) {
        var td = document.createElement("td");
        td.dataset.months = months;
        td.textContent = LM.money(LM.monthlyPayment(amount, months));
        tr.appendChild(td);
      });

      var last = document.createElement("td");
      last.textContent = "Fixă " + nfPlain.format(LM.ANNUAL_RATE * 100) + "%";
      tr.appendChild(last);

      body.appendChild(tr);
    });
  }

  function highlightTable() {
    $$("#refTableBody tr").forEach(function (tr) {
      var isRow = Number(tr.dataset.amount) === state.principal;
      tr.classList.toggle("is-current", isRow);
      $$("td", tr).forEach(function (td) { td.classList.remove("is-current-cell"); });
      if (isRow) {
        var cell = tr.querySelector('td[data-months="' + state.months + '"]');
        if (cell) cell.classList.add("is-current-cell");
      }
    });
  }

  /* ============================================================
     3. VALIDARE FORMULAR
     ============================================================ */
  var FIELDS = {
    fullName: function (v) { return V.fullName(v); },
    idSeries: function (v) { return V.idSeries(v); },
    idNumber: function (v) { return V.idNumber(v); },
    idExpiry: function (v) { return V.idExpiry(v); },
    idIssuedOn: function (v) { return V.idIssuedOn(v); },
    idIssuedBy: function (v) { return V.required(v, "instituția care a eliberat actul", 3); },
    cnp: function (v) { return V.cnp(v); },
    birthPlace: function (v) { return V.required(v, "locul nașterii"); },
    county: function (v) { return V.required(v, "județul"); },
    city: function (v) { return V.required(v, "localitatea"); },
    street: function (v) { return V.required(v, "strada"); },
    streetNo: function (v) { return V.required(v, "numărul", 1); },
    iban: function (v) { return V.iban(v); },
    email: function (v) { return V.email(v); },
    phone: function (v) { return V.phone(v); },
    employer: function (v) { return V.required(v, "unitatea angajatoare", 3); },
    employerAddress: function (v) { return V.required(v, "sediul unității", 5); },
    jobTitle: function (v) { return V.required(v, "funcția"); },
    department: function (v) { return V.optional(v); },
    badgeNo: function (v) { return V.optional(v); },
    netSalary: function (v) { return V.netSalary(v); }
  };

  /* Câmpurile girantului. Se validează doar când secțiunea e deschisă —
     altfel cererea se depune fără girant, iar ce e scris aici se ignoră. */
  var GUARANTOR_FIELDS = {
    gFullName: function (v) { return V.fullName(v); },
    gIdSeries: function (v) { return V.idSeries(v); },
    gIdNumber: function (v) { return V.idNumber(v); },
    gIdIssuedOn: function (v) { return V.idIssuedOn(v); },
    gIdExpiry: function (v) { return V.idExpiry(v); },
    gIdIssuedBy: function (v) { return V.required(v, "instituția care a eliberat actul", 3); },
    gCnp: function (v) { return V.cnp(v); },
    gBirthPlace: function (v) { return V.required(v, "locul nașterii girantului"); },
    gCounty: function (v) { return V.required(v, "județul girantului"); },
    gCity: function (v) { return V.required(v, "localitatea girantului"); },
    gStreet: function (v) { return V.required(v, "strada girantului"); },
    gStreetNo: function (v) { return V.required(v, "numărul", 1); },
    gPhone: function (v) { return V.phone(v); },
    gEmail: function (v) { return V.email(v); },
    gEmployer: function (v) { return V.required(v, "unitatea angajatoare a girantului", 3); },
    gEmployerAddress: function (v) { return V.required(v, "sediul unității girantului", 5); },
    gJobTitle: function (v) { return V.required(v, "funcția girantului"); },
    gDepartment: function (v) { return V.optional(v); },
    gBadgeNo: function (v) { return V.optional(v); },
    gRelation: function (v) { return V.required(v, "calitatea față de solicitant", 3); },
    gNetSalary: function (v) { return V.netSalary(v); }
  };

  var ALL_FIELDS = {};
  Object.keys(FIELDS).forEach(function (k) { ALL_FIELDS[k] = FIELDS[k]; });
  Object.keys(GUARANTOR_FIELDS).forEach(function (k) { ALL_FIELDS[k] = GUARANTOR_FIELDS[k]; });

  var DEFAULT_HINTS = {};
  Object.keys(ALL_FIELDS).forEach(function (name) {
    var msg = document.querySelector('[data-msg-for="' + name + '"]');
    DEFAULT_HINTS[name] = msg ? msg.textContent : "";
  });

  function fieldWrapper(input) { return input.closest(".form-field"); }

  function showResult(name, result, touched) {
    var input = document.getElementById(name);
    if (!input) return;
    var wrapper = fieldWrapper(input);
    var msg = document.querySelector('[data-msg-for="' + name + '"]');
    var empty = !String(input.value).trim();

    wrapper.classList.remove("is-valid", "is-invalid");
    if (empty && !touched) {
      if (msg) msg.textContent = DEFAULT_HINTS[name] || "";
      return;
    }
    if (result.ok) {
      wrapper.classList.add("is-valid");
      if (msg) msg.textContent = result.msg || "Corect.";
    } else if (touched || !empty) {
      wrapper.classList.add("is-invalid");
      if (msg) msg.textContent = result.msg;
    }
  }

  function validateField(name, touched) {
    var input = document.getElementById(name);
    var result = ALL_FIELDS[name](input.value);
    showResult(name, result, touched);
    return result;
  }

  /* Filtre de tastare: doar ce are sens pentru fiecare câmp. */
  function digitsOnly(input, maxLen) {
    input.addEventListener("input", function () {
      var v = input.value.replace(/\D/g, "");
      if (maxLen) v = v.slice(0, maxLen);
      if (v !== input.value) input.value = v;
    });
  }

  digitsOnly($("#idNumber"), 6);
  digitsOnly($("#netSalary"), 6);
  digitsOnly($("#cnp"), 13);
  digitsOnly($("#phone"), 10);
  digitsOnly($("#gIdNumber"), 6);
  digitsOnly($("#gNetSalary"), 6);
  digitsOnly($("#gCnp"), 13);
  digitsOnly($("#gPhone"), 10);

  [$("#idSeries"), $("#gIdSeries")].forEach(function (input) {
    input.addEventListener("input", function () {
      var v = this.value.replace(/[^A-Za-z]/g, "").toUpperCase().slice(0, 2);
      if (v !== this.value) this.value = v;
    });
  });

  $("#iban").addEventListener("input", function () {
    var raw = this.value.replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 24);
    var caretAtEnd = this.selectionStart === this.value.length;
    this.value = V.groupIban(raw);
    if (caretAtEnd) this.setSelectionRange(this.value.length, this.value.length);
  });

  Object.keys(ALL_FIELDS).forEach(function (name) {
    var input = document.getElementById(name);
    if (!input) return;
    var event = input.tagName === "SELECT" ? "change" : "input";
    input.addEventListener(event, function () { validateField(name, false); });
    input.addEventListener("blur", function () { validateField(name, true); });
  });

  $("#netSalary").addEventListener("input", function () {
    renderDebtRatio();
    updateGuarantorState();
  });

  /**
   * Arată ce parte din salariul net de bază ia rata lunară.
   * Este o informație orientativă: nu blochează depunerea cererii, pentru că
   * decizia de acordare aparține comisiei C.A.R.
   */
  function renderDebtRatio() {
    var tile = $("#ratioTile");
    var note = $("#ratioNote");
    var salary = V.netSalary($("#netSalary").value);
    var payment = LM.simulate(state.principal, state.months).monthlyPayment;

    if (!salary.ok) {
      $("#sumRatio").textContent = "—";
      $("#ratioFill").style.width = "0";
      tile.classList.remove("is-over");
      note.hidden = true;
      return;
    }

    var ratio = LM.debtRatio(payment, salary.value);
    var over = ratio > LM.COMFORT_RATIO * 100;

    $("#sumRatio").textContent = ratio.toFixed(1).replace(".", ",") + "%";
    $("#ratioFill").style.width = Math.min(ratio, 100) + "%";
    tile.classList.toggle("is-over", over);

    note.hidden = false;
    note.classList.toggle("is-over", over);
    note.textContent = over
      ? "Rata depășește o treime din salariul tău net de bază. Poți depune cererea, dar ia în calcul " +
        "o sumă mai mică sau o perioadă mai lungă — comisia C.A.R. analizează și acest raport."
      : "Rata se încadrează confortabil în salariul tău net de bază, sub o treime din el.";
  }

  var gdpr = $("#gdpr");
  var gInformed = $("#gInformed");
  gInformed.addEventListener("change", function () {
    gInformed.closest(".consent").classList.toggle("is-invalid", !gInformed.checked);
    document.querySelector('[data-msg-for="gInformed"]').textContent =
      gInformed.checked ? "" : "Confirmă că girantul a fost informat și este de acord.";
  });
  gdpr.addEventListener("change", function () {
    var wrapper = gdpr.closest(".consent");
    wrapper.classList.toggle("is-invalid", !gdpr.checked);
    document.querySelector('[data-msg-for="gdpr"]').textContent =
      gdpr.checked ? "" : "Confirmarea este obligatorie pentru depunerea cererii.";
  });

  /* ============================================================
     4. ATENȚIONAREA DE LA ÎNCEPUTUL COMPLETĂRII
     ============================================================ */
  /* O fereastră modală ține tastatura înăuntrul ei cât e deschisă și, la
     închidere, pune focusul înapoi de unde a plecat — altfel cine navighează
     cu Tab sau cu cititor de ecran se trezește la începutul paginii. */
  var returnFocusTo = null;
  function showDialog(el, focusTarget) {
    returnFocusTo = document.activeElement;
    el.hidden = false;
    document.body.style.overflow = "hidden";
    var target = focusTarget || el.querySelector(".modal-foot .btn, .modal-close");
    if (target) target.focus();
  }
  function hideDialog(el) {
    el.hidden = true;
    document.body.style.overflow = "";
    if (returnFocusTo && document.contains(returnFocusTo)) {
      try { returnFocusTo.focus({ preventScroll: true }); } catch (e) { returnFocusTo.focus(); }
    }
    returnFocusTo = null;
  }
  function openDialog() {
    return $$(".modal").filter(function (m) { return !m.hidden; })[0] || null;
  }
  document.addEventListener("keydown", function (e) {
    if (e.key !== "Tab") return;
    var dlg = openDialog();
    if (!dlg) return;
    var items = Array.prototype.filter.call(
      dlg.querySelectorAll("a[href], button:not([disabled]), input, select, textarea, iframe"),
      function (n) { return n.offsetParent !== null; }
    );
    if (!items.length) return;
    var first = items[0], last = items[items.length - 1];
    if (!dlg.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });

  var prepModal = $("#prepModal");
  var prepShown = false;

  function openPrep() {
    if (prepShown) return;
    prepShown = true;
    showDialog(prepModal);
  }

  function closePrep() {
    hideDialog(prepModal);
  }

  /* Se deschide o singură dată, când utilizatorul atinge primul câmp din
     actul de identitate — momentul în care chiar are nevoie de acte la îndemână. */
  ["fullName", "idSeries", "idNumber", "idIssuedOn", "idExpiry", "idIssuedBy",
   "cnp", "birthPlace"].forEach(function (name) {
    var input = document.getElementById(name);
    if (input) input.addEventListener("focus", openPrep, { once: true });
  });

  $$("[data-close-prep]").forEach(function (el) {
    el.addEventListener("click", closePrep);
  });

  /* ============================================================
     5. GIRANT
     ============================================================ */
  var gDetails = $("#guarantorDetails");
  var autoOpened = false;

  function guarantorActive() { return gDetails.open; }

  /**
   * Girantul e recomandat când rata depășește pragul de confort din venitul
   * solicitantului — același prag care colorează avertismentul de mai sus.
   * Recomandarea deschide secțiunea o singură dată; dacă utilizatorul o
   * închide la loc, nu i-o mai redeschidem.
   */
  function updateGuarantorState() {
    var salary = V.netSalary($("#netSalary").value);
    var payment = LM.simulate(state.principal, state.months).monthlyPayment;
    var recommended = salary.ok && !LM.isComfortable(payment, salary.value);

    gDetails.classList.toggle("is-recommended", recommended);
    $("#guarantorState").textContent = recommended
      ? "Sistemul recomandă un girant pentru această cerere"
      : salary.ok
        ? "Opțional — rata ta se încadrează în venit"
        : "Opțional — îl poți adăuga dacă vrei";

    if (recommended && !autoOpened && !gDetails.open) {
      gDetails.open = true;
      autoOpened = true;
    }
    renderGuarantorRatio();
  }

  /* Ce parte din venitul girantului ar lua rata, dacă ar trebui să o acopere. */
  function renderGuarantorRatio() {
    var note = $("#gRatioNote");
    var salary = V.netSalary($("#gNetSalary").value);
    if (!guarantorActive() || !salary.ok) { note.hidden = true; return; }

    var payment = LM.simulate(state.principal, state.months).monthlyPayment;
    var ratio = LM.debtRatio(payment, salary.value);
    var over = ratio > LM.COMFORT_RATIO * 100;

    note.hidden = false;
    note.classList.toggle("is-over", over);
    note.textContent = over
      ? "Rata ar lua " + ratio.toFixed(1).replace(".", ",") + "% din venitul girantului. " +
        "Garanția rămâne valabilă, dar comisia C.A.R. va cântări și acest raport."
      : "Rata ar lua " + ratio.toFixed(1).replace(".", ",") + "% din venitul girantului — " +
        "o garanție solidă.";
  }

  $("#gNetSalary").addEventListener("input", renderGuarantorRatio);

  gDetails.addEventListener("toggle", function () {
    if (!gDetails.open) {
      // Secțiunea închisă = cerere fără girant: curățăm stările, ca formularul
      // să nu rămână cu erori dintr-o completare abandonată.
      Object.keys(GUARANTOR_FIELDS).forEach(function (name) { clearFieldState(name); });
      $("#gRatioNote").hidden = true;
    } else {
      autoOpened = true;
      renderGuarantorRatio();
    }
  });

  function clearFieldState(name) {
    var input = document.getElementById(name);
    if (!input) return;
    fieldWrapper(input).classList.remove("is-valid", "is-invalid");
    var msg = document.querySelector('[data-msg-for="' + name + '"]');
    if (msg) msg.textContent = DEFAULT_HINTS[name] || "";
  }

  /** Marchează vizual un câmp ca greșit și întoarce input-ul, pentru derulare. */
  function markInvalid(id, msg) {
    var input = document.getElementById(id);
    if (!input) return null;
    var wrap = fieldWrapper(input);
    wrap.classList.remove("is-valid");
    wrap.classList.add("is-invalid");
    var msgEl = document.querySelector('[data-msg-for="' + id + '"]');
    if (msgEl) msgEl.textContent = msg;
    return input;
  }

  /** Validează tot formularul; întoarce datele curate sau null. */
  function collectData() {
    var values = {};
    var firstInvalid = null;

    Object.keys(FIELDS).forEach(function (name) {
      var result = validateField(name, true);
      if (!result.ok) {
        if (!firstInvalid) firstInvalid = document.getElementById(name);
      } else {
        values[name] = result.value;
        if (name === "iban") values.ibanFormatted = result.formatted;
      }
    });

    if (guarantorActive()) {
      var g = {};
      Object.keys(GUARANTOR_FIELDS).forEach(function (name) {
        var result = validateField(name, true);
        if (!result.ok) {
          if (!firstInvalid) firstInvalid = document.getElementById(name);
        } else {
          g[name.charAt(1).toLowerCase() + name.slice(2)] = result.value;
        }
      });

      // Nimeni nu poate gira pentru sine.
      if (g.cnp && g.cnp === values.cnp) {
        var cnpInput = markInvalid("gCnp",
          "Girantul nu poate fi aceeași persoană cu solicitantul.");
        if (!firstInvalid) firstInvalid = cnpInput;
      } else {
        values.guarantor = g;
      }
    }

    if (!gdpr.checked) {
      gdpr.closest(".consent").classList.add("is-invalid");
      document.querySelector('[data-msg-for="gdpr"]').textContent =
        "Confirmarea este obligatorie pentru depunerea cererii.";
      if (!firstInvalid) firstInvalid = gdpr;
    }

    // Datele girantului sunt ale altcuiva: solicitantul declară că acesta știe.
    if (guarantorActive() && !gInformed.checked) {
      gInformed.closest(".consent").classList.add("is-invalid");
      document.querySelector('[data-msg-for="gInformed"]').textContent =
        "Confirmă că girantul a fost informat și este de acord.";
      if (!firstInvalid) firstInvalid = gInformed;
    }

    if (firstInvalid) {
      firstInvalid.scrollIntoView({ behavior: "smooth", block: "center" });
      try { firstInvalid.focus({ preventScroll: true }); } catch (e) { firstInvalid.focus(); }
      return null;
    }

    values.loan = LM.simulate(state.principal, state.months);
    values.loan.netSalary = values.netSalary;
    values.loan.debtRatio = LM.debtRatio(values.loan.monthlyPayment, values.netSalary);
    if (values.guarantor) {
      values.guarantor.debtRatio =
        LM.debtRatio(values.loan.monthlyPayment, values.guarantor.netSalary);
    }
    values.privacyAck = true;
    return values;
  }

  /* ============================================================
     6. GENERARE PDF + TRIMITERE
     ============================================================ */
  var statusEl = $("#formStatus");
  var submitBtn = $("#submitBtn");
  var previewBtn = $("#previewBtn");
  var modal = $("#pdfModal");
  var lastBlobUrl = null;

  function setStatus(text, kind) {
    statusEl.textContent = text;
    statusEl.className = "form-status" + (kind ? " is-" + kind : "");
  }

  /* receipt = { regNo, issuedAt } primit de la server. Cu el, copia din
     browser poartă același număr și aceeași dată ca documentul trimis pe e-mail. */
  function generatePdf(data, receipt) {
    var built = window.SanitasPdf.build(data, receipt || undefined);
    return {
      blob: built.doc.output("blob"),
      fileName: built.fileName,
      regNo: built.regNo
    };
  }

  function supportsInlinePdf() {
    var ua = navigator.userAgent || "";
    var isIos = /iPad|iPhone|iPod/.test(ua) ||
      (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    return !isIos && window.innerWidth >= 700;
  }

  function openModal(pdf, message) {
    if (lastBlobUrl) URL.revokeObjectURL(lastBlobUrl);
    lastBlobUrl = URL.createObjectURL(pdf.blob);

    $("#modalMsg").textContent = message;

    var frame = $("#pdfFrame");
    var fallback = $("#pdfFallback");
    if (supportsInlinePdf()) {
      frame.src = lastBlobUrl;
      frame.hidden = false;
      fallback.hidden = true;
    } else {
      frame.removeAttribute("src");
      frame.hidden = true;
      fallback.hidden = false;
      $("#fallbackName").textContent = pdf.fileName;
    }

    var dl = $("#downloadPdf");
    dl.href = lastBlobUrl;
    dl.setAttribute("download", pdf.fileName);
    $("#openPdf").href = lastBlobUrl;
    showDialog(modal, dl);
  }

  function closeModal() {
    hideDialog(modal);
  }

  $$("[data-close-modal]").forEach(function (el) {
    el.addEventListener("click", closeModal);
  });
  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape") return;
    if (!modal.hidden) closeModal();
    else if (!confirmModal.hidden) closeConfirm();
    else if (!prepModal.hidden) closePrep();
  });

  /* --- doar previzualizare, fără trimitere --- */
  previewBtn.addEventListener("click", function () {
    var data = collectData();
    if (!data) { setStatus("Verifică câmpurile marcate în roșu.", "err"); return; }
    try {
      var pdf = generatePdf(data);
      openModal(pdf, "Previzualizare. Cererea NU a fost încă trimisă — folosește butonul de trimitere când ești gata.");
      setStatus("PDF generat pentru verificare. Cererea nu a fost trimisă.", "ok");
    } catch (err) {
      setStatus(err.message, "err");
    }
  });

  /* --- confirmarea dinaintea trimiterii --- */
  var confirmModal = $("#confirmModal");
  var pendingData = null;

  function openConfirm(data) {
    pendingData = data;
    $("#confirmList").innerHTML = "";
    buildConfirmList(data).forEach(function (item) {
      if (item.head) {
        var head = document.createElement("dt");
        head.className = "confirm-head";
        head.textContent = item.head;
        $("#confirmList").appendChild(head);
        return;
      }
      var row = document.createElement("div");
      var dt = document.createElement("dt");
      dt.textContent = item.label;
      var dd = document.createElement("dd");
      dd.textContent = item.value;
      row.appendChild(dt);
      row.appendChild(dd);
      $("#confirmList").appendChild(row);
    });
    // Focusul pe „mai verific”, nu pe „da”: un Enter din reflex nu trimite cererea.
    showDialog(confirmModal, confirmModal.querySelector(".modal-foot .btn-outline"));
  }

  function closeConfirm() {
    hideDialog(confirmModal);
    pendingData = null;
  }

  /* Recapitulare pe care chiar o poate compara cu actele, nu doar „ești sigur?”. */
  function buildConfirmList(data) {
    var items = [
      { head: "Datele tale" },
      { label: "Nume și prenume", value: data.fullName },
      { label: "CNP", value: data.cnp },
      { label: "Carte de identitate", value: "Seria " + data.idSeries + ", nr. " + data.idNumber },
      { label: "Cont bancar (IBAN)", value: data.ibanFormatted || data.iban },
      { label: "E-mail", value: data.email },
      { label: "Telefon", value: data.phone },
      { label: "Loc de muncă", value: data.employer },
      { head: "Împrumutul" },
      { label: "Sumă", value: LM.whole(data.loan.principal) },
      { label: "Perioadă", value: LM.monthsLabel(data.loan.months) },
      { label: "Rată lunară", value: LM.money(data.loan.monthlyPayment) }
    ];
    if (data.guarantor) {
      items.push({ head: "Girant" });
      items.push({ label: "Nume și prenume", value: data.guarantor.fullName });
      items.push({ label: "CNP", value: data.guarantor.cnp });
      items.push({ label: "E-mail", value: data.guarantor.email });
    }
    return items;
  }

  $$("[data-cancel-confirm]").forEach(function (el) {
    el.addEventListener("click", function () {
      closeConfirm();
      setStatus("Nicio problemă — verifică datele și trimite când ești gata.", "");
      var firstField = $("#fullName");
      firstField.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  });

  $("#confirmYes").addEventListener("click", function () {
    var data = pendingData;
    closeConfirm();
    if (data) submitApplication(data);
  });

  /* --- trimitere completă --- */
  $("#loanForm").addEventListener("submit", function (e) {
    e.preventDefault();
    var data = collectData();
    if (!data) { setStatus("Verifică câmpurile marcate în roșu.", "err"); return; }
    openConfirm(data);
  });

  function submitApplication(data) {
    submitBtn.disabled = true;
    setStatus("Se trimite cererea…", "busy");

    sendToServer(data)
      .then(function (receipt) {
        var pdf = generatePdf(data, receipt);
        showDone(data, pdf);
      })
      .catch(function (err) {
        if (err.noBackend) {
          // Pagină statică: documentul se poate genera, dar nu are cine să-l trimită.
          var pdf;
          try { pdf = generatePdf(data); }
          catch (e) { setStatus(e.message, "err"); return; }
          openModal(pdf, "Cererea a fost generată cu numărul " + pdf.regNo + ". Pe această " +
            "găzduire trimiterea automată nu este activă — descarcă documentul și " +
            "trimite-l la sediul Sanitas CAR.");
          setStatus("Cerere generată. Descarcă documentul: trimiterea automată nu este activă aici.", "ok");
          return;
        }
        // Formularul rămâne completat: omul poate încerca din nou fără să retasteze.
        setStatus("Cererea nu a fost trimisă: " + err.message + " Datele tale au rămas completate.", "err");
      })
      .then(function () { submitBtn.disabled = false; });
  }

  /* ---------- după trimitere: ce urmează ---------- */
  var donePanel = $("#donePanel");
  var lastPdf = null;

  function showDone(data, pdf) {
    lastPdf = pdf;
    $("#doneLead").textContent = "Numărul cererii tale este " + pdf.regNo +
      ". Am trimis o copie pe " + data.email + " — dacă nu o vezi în câteva minute, caută și în Spam.";
    clearDraft();
    $("#loanForm").reset();
    resetFieldStates();
    $("#loanForm").hidden = true;
    donePanel.hidden = false;
    setStatus("", "");
    donePanel.scrollIntoView({ behavior: "smooth", block: "start" });
    try { donePanel.focus({ preventScroll: true }); } catch (e) { donePanel.focus(); }
  }

  $("#doneOpenPdf").addEventListener("click", function () {
    if (lastPdf) openModal(lastPdf, "Aceasta este cererea trimisă. Nu trebuie semnată sau tipărită.");
  });
  $("#doneNew").addEventListener("click", function () {
    donePanel.hidden = true;
    $("#loanForm").hidden = false;
    lastPdf = null;
    updateProgress();
    $("#cerere").scrollIntoView({ behavior: "smooth", block: "start" });
  });

  function resetFieldStates() {
    Object.keys(FIELDS).forEach(clearFieldState);
    gdpr.closest(".consent").classList.remove("is-invalid");
    gInformed.closest(".consent").classList.remove("is-invalid");
    Object.keys(GUARANTOR_FIELDS).forEach(clearFieldState);
    gDetails.open = false;
    autoOpened = false;
    $("#gRatioNote").hidden = true;
    setAmount(state.principal);
    renderDebtRatio();
  }

  function noBackendError() {
    var err = new Error("trimiterea automată pe e-mail nu este activă pe această găzduire");
    err.noBackend = true;
    return err;
  }

  /* Trimitem doar datele. Documentul îl construiește serverul, din ce a
     validat el: un PDF venit din browser ar putea fi înlocuit cu orice. */
  function sendToServer(data) {
    if (location.protocol === "file:") {
      return Promise.reject(noBackendError());
    }
    /* Solicitantul se compune din chiar lista de câmpuri validate: dacă
       formularul crește, plicul crește cu el, fără să uităm ceva pe drum. */
    var applicant = { privacyAck: true };
    Object.keys(FIELDS).forEach(function (name) { applicant[name] = data[name]; });

    var payload = {
      applicant: applicant,
      loan: { principal: data.loan.principal, months: data.loan.months },
      guarantor: data.guarantor || null,
      guarantorInformed: data.guarantor ? true : undefined,
      website: $("#website").value
    };

    return fetch(API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (res) {
      if (!res.ok) {
        // 404/405/501 = pagina e servită static, fără serverul de cereri.
        if (res.status === 404 || res.status === 405 || res.status === 501) throw noBackendError();
        return res.json().catch(function () { return {}; }).then(function (body) {
          var detail = body.details && body.details[0] ? " (" + body.details[0] + ")" : "";
          throw new Error((body.error || ("serverul a răspuns cu " + res.status + ".")) + detail);
        });
      }
      return res.json().then(function (body) {
        if (!body || !body.regNo) throw new Error("serverul nu a confirmat înregistrarea.");
        return { regNo: body.regNo, issuedAt: body.issuedAt };
      });
    }, function () {
      throw new Error("nu am putut contacta serverul. Verifică internetul și încearcă din nou.");
    });
  }

  /* ============================================================
     6b. CIORNA DIN ACEASTĂ FILĂ
     Formularul are peste 20 de câmpuri, iar telefonul reîncarcă pagina
     fără să întrebe — de pildă când omul trece în aplicația băncii după
     IBAN. Ținem ce a scris în sessionStorage: rămâne doar în fila asta,
     nu pleacă nicăieri și dispare când fila se închide sau cererea e trimisă.
     ============================================================ */
  var DRAFT_KEY = "sanitas-cerere-ciorna-v1";

  function saveDraft() {
    try {
      var draft = { principal: state.principal, months: state.months,
                    guarantorOpen: gDetails.open, fields: {} };
      var any = false;
      Object.keys(ALL_FIELDS).forEach(function (name) {
        var el = document.getElementById(name);
        if (el && el.value) { draft.fields[name] = el.value; any = true; }
      });
      if (any) sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
      else sessionStorage.removeItem(DRAFT_KEY);
    } catch (e) { /* stocare indisponibilă (mod privat strict): mergem fără ciornă */ }
  }

  function clearDraft() {
    try { sessionStorage.removeItem(DRAFT_KEY); } catch (e) { /* nimic de șters */ }
  }

  function restoreDraft() {
    var draft;
    try { draft = JSON.parse(sessionStorage.getItem(DRAFT_KEY) || "null"); } catch (e) { draft = null; }
    if (!draft || !draft.fields) return false;

    if (LM.AMOUNTS.indexOf(draft.principal) !== -1) state.principal = draft.principal;
    if (draft.months >= LM.MIN_MONTHS && draft.months <= LM.MAX_MONTHS) state.months = draft.months;
    if (draft.guarantorOpen) { gDetails.open = true; autoOpened = true; }

    Object.keys(draft.fields).forEach(function (name) {
      var el = document.getElementById(name);
      if (el && ALL_FIELDS[name]) el.value = String(draft.fields[name]);
    });
    return true;
  }

  var draftTimer = null;
  $("#loanForm").addEventListener("input", function () {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(function () { saveDraft(); updateProgress(); }, 350);
  });
  $("#loanForm").addEventListener("change", function () { saveDraft(); updateProgress(); });

  $("#draftClear").addEventListener("click", function () {
    clearDraft();
    $("#loanForm").reset();
    resetFieldStates();
    $("#draftNote").hidden = true;
    updateProgress();
    $("#fullName").focus();
  });

  /* ============================================================
     6c. PROGRESUL COMPLETĂRII
     ============================================================ */
  var progressNav = $("#formProgress");
  var sections = [];

  (function buildProgress() {
    var blocks = $$("#loanForm > fieldset.form-block").map(function (el) {
      return { el: el, title: el.querySelector("legend").textContent.replace(/\s+/g, " ").trim() };
    });
    blocks.push({ el: gDetails, title: "F Girant", optional: true });

    blocks.forEach(function (block, index) {
      var names = Object.keys(ALL_FIELDS).filter(function (name) {
        var input = document.getElementById(name);
        return input && block.el.contains(input);
      });
      var letter = block.title.charAt(0);
      var label = block.title.slice(1).trim();
      if (!block.el.id) block.el.id = "sectiune-" + letter.toLowerCase();

      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "progress-step";
      var badge = document.createElement("span");
      badge.className = "progress-badge";
      badge.textContent = letter;
      var text = document.createElement("span");
      text.className = "progress-label";
      text.textContent = label;
      btn.appendChild(badge);
      btn.appendChild(text);
      btn.addEventListener("click", function () {
        if (block.optional) gDetails.open = true;
        block.el.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      progressNav.appendChild(btn);
      sections.push({ block: block, names: names, btn: btn, label: label, index: index });
    });
  })();

  function updateProgress() {
    sections.forEach(function (section) {
      if (section.block.optional) section.btn.hidden = !gDetails.open;
      var done = section.names.length > 0 && section.names.every(function (name) {
        var input = document.getElementById(name);
        return ALL_FIELDS[name](input.value).ok;
      });
      section.btn.classList.toggle("is-done", done);
      section.btn.setAttribute("aria-label",
        "Secțiunea " + section.label + (done ? " — completă" : " — de completat"));
    });
  }
  gDetails.addEventListener("toggle", function () { updateProgress(); saveDraft(); });

  /* ============================================================
     7. INIȚIALIZARE
     ============================================================ */
  var restored = restoreDraft();

  buildTable();
  placeTicks();
  setAmount(state.principal);
  setMonths(state.months);

  if (restored) {
    // Câmpurile readuse își arată imediat starea, ca omul să vadă unde a rămas.
    Object.keys(ALL_FIELDS).forEach(function (name) {
      var el = document.getElementById(name);
      if (el && el.value) validateField(name, true);
    });
    $("#draftNote").hidden = false;
  }

  renderDebtRatio();
  updateGuarantorState();
  updateProgress();

  /* Limitele calendarului, din data locală (nu din UTC, care noaptea e încă „ieri”). */
  var now = new Date();
  var pad = function (n) { return String(n).padStart(2, "0"); };
  var todayIso = now.getFullYear() + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate());
  ["idExpiry", "gIdExpiry"].forEach(function (id) { document.getElementById(id).min = todayIso; });
  ["idIssuedOn", "gIdIssuedOn"].forEach(function (id) { document.getElementById(id).max = todayIso; });
})();
