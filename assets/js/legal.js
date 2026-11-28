/* ============================================================
   Sanitas CAR — completarea notei de informare din config.js

   Datele operatorului stau într-un singur loc (assets/js/config.js).
   Un câmp obligatoriu lăsat gol NU dispare discret: apare marcat
   „de completat”, iar pagina afișează un avertisment. O notă de
   informare fără operator e mai rea decât una vizibil neterminată.
   ============================================================ */
(function () {
  "use strict";

  var cfg = window.SanitasConfig || {};
  var org = cfg.org || {};
  var privacy = cfg.privacy || {};
  var missing = false;

  function all(selector) {
    return Array.prototype.slice.call(document.querySelectorAll(selector));
  }

  function fillRequired(attribute, source) {
    all("[" + attribute + "]").forEach(function (el) {
      var value = source[el.getAttribute(attribute)];
      if (value) {
        el.textContent = value;
      } else if (!el.textContent.trim()) {
        el.textContent = "[de completat]";
        el.className = "legal-missing";
        missing = true;
      }
    });
  }

  /* Câmpuri facultative: apar cu textul lor de legătură sau nu apar deloc. */
  function fillOptional(attribute, source) {
    all("[" + attribute + "]").forEach(function (el) {
      var value = source[el.getAttribute(attribute)];
      if (!value) { el.hidden = true; return; }
      el.textContent = (el.getAttribute("data-prefix") || "") + value + (el.getAttribute("data-suffix") || "");
    });
  }

  fillRequired("data-org", org);
  fillRequired("data-privacy", privacy);
  fillOptional("data-org-optional", org);
  fillOptional("data-privacy-optional", privacy);

  if (missing) document.getElementById("legalDraft").hidden = false;
})();
