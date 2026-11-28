/* ============================================================
   Sanitas CAR — SETĂRILE PLATFORMEI

   Acesta este singurul fișier pe care îl modifică administratorul.
   Tot ce e aici se propagă singur în pagină, în documentul PDF,
   în e-mailuri și în verificările de pe server.

   Reguli de editare:
     · textele stau între ghilimele:  "așa"
     · numerele se scriu fără ghilimele:  12
     · fiecare rând se termină cu virgulă
     · un câmp lăsat gol ("") pur și simplu nu se afișează
   După orice modificare, pagina trebuie republicată.
   ============================================================ */
(function (global) {
  "use strict";

  global.SanitasConfig = {

    /* ---------- 1. Împrumutul ---------- */
    loan: {
      annualRatePct: 12,                         // dobânda fixă, în procente pe an
      amounts: [1000, 2000, 3000, 4000, 5000],   // sumele care pot fi alese, în lei
      defaultAmount: 3000,                       // suma selectată la deschiderea paginii
      minMonths: 1,                              // perioada minimă, în luni
      maxMonths: 24,                             // perioada maximă, în luni
      defaultMonths: 12,                         // perioada selectată la deschidere
      tableTerms: [6, 12, 18, 24],               // coloanele tabelului și reperele glisorului

      /* Alte costuri ale creditului, dacă există (taxă de înscriere, comision
         de analiză etc.), plătite o singură dată, la acordare. Intră în DAE.
         Dacă împrumutul nu are alte costuri, rămâne 0. */
      upfrontFees: 0,

      /* Peste ce parte din salariu sistemul recomandă girant: 3 = o treime. */
      comfortDivisor: 3
    },

    /* ---------- 2. Datele societății ----------
       Apar în antetul PDF-ului, în subsolul paginii, în e-mailuri și în
       nota de informare. Completează-le exact ca în actele societății. */
    org: {
      name: "CASA DE AJUTOR RECIPROC SANITAS BUCUREȘTI",
      shortName: "Sanitas CAR București",
      subtitle: "Fond de întrajutorare al membrilor din sistemul sanitar",

      address: "",        // sediul social: stradă, număr, sector, localitate
      cif: "",            // codul de identificare fiscală
      registryNo: "",     // nr. din Registrul de evidență al BNR (pentru C.A.R.)
      email: "",          // adresa publică de contact
      phone: "",          // telefonul public
      website: "",        // fără https://, de exemplu: sanitas.husanudaniel.ro

      /* Cui scrie un membru pentru datele lui personale (acces, rectificare,
         ștergere). Dacă societatea nu are un responsabil dedicat, pune aici
         aceeași adresă ca la „email". */
      privacyEmail: ""
    },

    /* ---------- 3. Protecția datelor ----------
       Folosite în nota de informare (confidentialitate.html). */
    privacy: {
      /* Cât se păstrează datele dacă cererea NU ajunge la contract.
         Exemplu: "6 luni de la depunere". */
      retentionWithoutContract: "",

      /* Furnizorul aplicației de semnare electronică, dacă vrei să fie numit. */
      eSignProvider: ""
    }
  };
})(typeof window !== "undefined" ? window : globalThis);

/* Citit și de server (Node), ca regulile să fie aceleași peste tot. */
if (typeof module !== "undefined" && module.exports) {
  module.exports = (typeof window !== "undefined" ? window : globalThis).SanitasConfig;
}
