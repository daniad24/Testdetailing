/* ============================================================
   Sanitas CAR — calculul împrumutului
   Dobândă fixă, anuitate bancară cu rate lunare egale.
   Parametrii vin din assets/js/config.js.
   ============================================================ */
/* Pe server (Node), setările trebuie încărcate înainte de a fi citite. */
if (typeof module !== "undefined" && module.exports) require("./config.js");

(function (global) {
  "use strict";

  var cfg = (global.SanitasConfig && global.SanitasConfig.loan) || {};

  var ANNUAL_RATE = (cfg.annualRatePct != null ? cfg.annualRatePct : 12) / 100;
  var MONTHLY_RATE = ANNUAL_RATE / 12;

  var AMOUNTS = cfg.amounts || [1000, 2000, 3000, 4000, 5000];
  var TABLE_TERMS = cfg.tableTerms || [6, 12, 18, 24];
  var MIN_MONTHS = cfg.minMonths || 1;
  var MAX_MONTHS = cfg.maxMonths || 24;
  var UPFRONT_FEES = cfg.upfrontFees || 0;

  /* Pragul orientativ de îndatorare: rata lunară raportată la venitul net.
     Nu blochează cererea — decizia aparține comisiei C.A.R. — dar avertizează
     solicitantul când rata depășește o treime din salariu. */
  var COMFORT_RATIO = 1 / (cfg.comfortDivisor || 3);

  /**
   * Rata lunară pentru o anuitate cu rate egale:
   *   R = P * i / (1 - (1 + i)^-n)
   * Rezultatul e rotunjit la 2 zecimale (bani).
   */
  function monthlyPayment(principal, months) {
    if (!(principal > 0) || !(months > 0)) return 0;
    var i = MONTHLY_RATE;
    var raw = principal * i / (1 - Math.pow(1 + i, -months));
    return Math.round(raw * 100) / 100;
  }

  /**
   * Dobânda anuală efectivă (DAE): rata care egalează suma primită efectiv
   * cu valoarea actualizată a tuturor plăților, exprimată anual. E cifra
   * după care se compară creditele între ele, pentru că include și
   * capitalizarea lunară, și eventualele costuri de la acordare.
   *
   * Fără alte costuri, rata lunară internă este chiar dobânda lunară, deci
   * DAE = (1 + i)^12 - 1 — pentru 12% pe an, 12,68%. Cu taxe la acordare,
   * clientul primește mai puțin decât rambursează, iar rata se caută numeric.
   */
  function apr(principal, months) {
    var payment = monthlyPayment(principal, months);
    var received = principal - UPFRONT_FEES;
    if (!(payment > 0) || !(received > 0)) return null;

    var monthly = MONTHLY_RATE;
    if (UPFRONT_FEES > 0) {
      // Bisecție pe rata lunară: valoarea actualizată a ratelor scade când rata crește.
      var lo = 0, hi = 1;
      for (var k = 0; k < 80; k++) {
        var mid = (lo + hi) / 2;
        var pv = mid === 0 ? payment * months : payment * (1 - Math.pow(1 + mid, -months)) / mid;
        if (pv > received) lo = mid; else hi = mid;
      }
      monthly = (lo + hi) / 2;
    }
    return Math.round((Math.pow(1 + monthly, 12) - 1) * 10000) / 100;
  }

  /** Sumarul complet al simulării, folosit atât în pagină, cât și în PDF. */
  function simulate(principal, months) {
    var rate = monthlyPayment(principal, months);
    var total = Math.round((rate * months + UPFRONT_FEES) * 100) / 100;
    return {
      principal: principal,
      months: months,
      annualRatePct: ANNUAL_RATE * 100,
      aprPct: apr(principal, months),
      upfrontFees: UPFRONT_FEES,
      monthlyPayment: rate,
      totalRepayment: total,
      totalInterest: Math.round((total - principal) * 100) / 100
    };
  }

  /**
   * Ce parte din salariul net de bază ia rata, în procente.
   * Întoarce null când nu avem un venit valid, ca apelantul să nu afișeze nimic.
   */
  function debtRatio(monthlyPayment, netIncome) {
    if (!(netIncome > 0) || !(monthlyPayment > 0)) return null;
    return Math.round(monthlyPayment / netIncome * 1000) / 10;
  }

  function isComfortable(monthlyPayment, netIncome) {
    var ratio = debtRatio(monthlyPayment, netIncome);
    return ratio === null ? null : ratio <= COMFORT_RATIO * 100;
  }

  /* ---------- formatare românească: 3.198,60 lei ---------- */

  var nfMoney = new Intl.NumberFormat("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  var nfInt = new Intl.NumberFormat("ro-RO", { maximumFractionDigits: 0 });

  function money(value) { return nfMoney.format(value) + " lei"; }
  function whole(value) { return nfInt.format(value) + " lei"; }
  function monthsLabel(n) { return n === 1 ? "1 lună" : n + " luni"; }

  global.LoanMath = {
    ANNUAL_RATE: ANNUAL_RATE,
    MONTHLY_RATE: MONTHLY_RATE,
    AMOUNTS: AMOUNTS,
    TABLE_TERMS: TABLE_TERMS,
    MIN_MONTHS: MIN_MONTHS,
    MAX_MONTHS: MAX_MONTHS,
    COMFORT_RATIO: COMFORT_RATIO,
    DEFAULT_AMOUNT: cfg.defaultAmount || AMOUNTS[Math.floor(AMOUNTS.length / 2)],
    DEFAULT_MONTHS: cfg.defaultMonths || 12,
    monthlyPayment: monthlyPayment,
    apr: apr,
    simulate: simulate,
    debtRatio: debtRatio,
    isComfortable: isComfortable,
    money: money,
    whole: whole,
    monthsLabel: monthsLabel
  };
})(typeof window !== "undefined" ? window : globalThis);

/* Reutilizat de server (Node) pentru re-validarea datelor primite. */
if (typeof module !== "undefined" && module.exports) {
  module.exports = (typeof window !== "undefined" ? window : globalThis).LoanMath;
}

