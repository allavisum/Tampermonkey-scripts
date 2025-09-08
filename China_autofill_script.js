// ==UserScript==
// @name         China Visa Autofill 2.0
// @namespace    http://tampermonkey.net/
// @version      2025.08.13.1
// @description  Autofills Sections 1–9 of the China Visa application from uploaded JSON. Baseline + robust header-level "Not applicable" handling for Family (5.5).
// @author       Alla Visum / ChatGPT
// @match        https://consular.mfa.gov.cn/VISA/*
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  /* ------------------------------ Utils ------------------------------ */

  function normalizeLabel(label) {
    return (label || '')
      .replace(/[\s:：\[\]【】()（）\u00A0、]/g, '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .toLowerCase()
      .trim();
  }
// 1) Visualize which fields are shouting during validation
(function attachValidationHighlighter(){
  const style = document.createElement('style');
  style.textContent = `
    .av-validate-flash { outline: 2px dashed #e74c3c; animation: avFlash .9s ease 2 }
    @keyframes avFlash { 0%{opacity:.6} 100%{opacity:1} }
  `;
  document.head.appendChild(style);

  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason || {};
    Object.keys(r).forEach(k => {
      const lab = document.querySelector(`label[for="${k}"]`);
      const item = lab?.closest('.el-form-item');
      if (item) item.classList.add('av-validate-flash');
      console.debug('[VisaAutoFill][VALIDATE]', k, r[k]);
    });
  });
})();

  function getFieldLabelText(item) {
    // Try field label
    let labelSpan = item.querySelector('.el-form-item__label span') || item.querySelector('.el-form-item__label');
    if (labelSpan && labelSpan.textContent.trim()) return labelSpan.textContent.trim();

    // Fallback: card header title
    let card = item.closest('.el-card');
    if (card) {
      let headerTitle = card.querySelector('.el-card__header .title');
      if (headerTitle && headerTitle.textContent.trim()) return headerTitle.textContent.trim();
    }
    return '';
  }

  function findSectionKey(jsonData, sectionNum) {
    const sectionPat = new RegExp('^' + sectionNum + '\\s*([.,、 ])?\\s*', 'i');
    return Object.keys(jsonData).find(k => sectionPat.test(normalizeLabel(k)));
  }

  function findSectionTab(sectionNum) {
    const paneTitleMap = {
      '1': 'personalinformation',
      '2': 'typeofvisa',
      '3': 'workinformation',
      '4': 'education',
      '5': 'familyinformation'
    };
    const want = paneTitleMap[sectionNum] || '';

    let panes = Array.from(document.querySelectorAll('.el-tab-pane'))
      .filter(pane => pane.offsetParent !== null);

    for (let pane of panes) {
      const title = pane.querySelector('.form-title');
      if (title && normalizeLabel(title.textContent).startsWith(sectionNum + want)) {
        return pane;
      }
    }
    // Fallback scan
    let allSections = Array.from(document.querySelectorAll('.visa-form-content, .form-body'))
      .filter(el => el.offsetParent !== null);
    for (let sec of allSections) {
      const t = sec.querySelector('.form-title');
      if (t && normalizeLabel(t.textContent).startsWith(sectionNum + want)) {
        return sec;
      }
    }
    return allSections[0] || document.body;
  }

  function findAnswerForLabel(answerArray, domLabel) {
    if (!Array.isArray(answerArray)) return '';
    const domNorm = normalizeLabel(domLabel);
    for (const entry of answerArray) {
      const jsonNorm = normalizeLabel(entry.label);
      if (
        jsonNorm === domNorm ||
        domNorm.includes(jsonNorm) ||
        jsonNorm.replace(/notapplicable/g,'na') === domNorm.replace(/notapplicable/g,'na') ||
        jsonNorm.includes(domNorm)
      ) {
        return entry.answer ?? '';
      }
    }
    return '';
  }


  /* ----------------------- Shared Fill Handlers ---------------------- */

  async function setElementUISelectValue(selectEl, valueToSet, { debugLabel = '' } = {}) {
    selectEl.click();
    let dropdownMenu = null, attempts = 0;
    while (!(dropdownMenu = document.querySelector('.el-select-dropdown:not([style*="display: none"])')) && attempts < 30) {
      await new Promise(res => setTimeout(res, 50));
      attempts++;
    }
    if (!dropdownMenu) {
      console.warn(`[VisaAutoFill][${debugLabel}] Dropdown menu did not appear!`);
      return;
    }
    let options = Array.from(dropdownMenu.querySelectorAll('.el-select-dropdown__item:not(.is-disabled)'));
    let match = options.find(opt => normalizeLabel(opt.textContent) === normalizeLabel(valueToSet));
    if (!match) {
      match = options.find(opt => normalizeLabel(opt.textContent).includes(normalizeLabel(valueToSet)));
    }
    if (!match) {
      console.warn(`[VisaAutoFill][${debugLabel}] Option not found for: "${valueToSet}"`);
      return;
    }
    match.click();
    await new Promise(res => setTimeout(res, 200));

    // Force close overlays/dropdowns so we don't leave selects open
    const mask = document.querySelector('.v-modal');
    if (mask) {
      mask.click();
      await new Promise(res => setTimeout(res, 120));
    }
    if (document.activeElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }
    document.querySelectorAll('.el-select-dropdown').forEach(dd => dd.style.display = 'none');

    console.log(`[VisaAutoFill][${debugLabel}] Set select to "${valueToSet}"`);
  }

  async function fillDatePicker(dateCard, value, label) {
    // Accepts: YYYY/MM/DD, YYYY-MM-DD, YYYYMMDD, YYYY/MM, YYYY-MM, YYYYMM
    let y, m, d;
    if (/^\d{4}\/\d{2}\/\d{2}$/.test(value)) {
      [y, m, d] = value.split('/');
    } else if (/^\d{8}$/.test(value)) {
      y = value.substr(0, 4); m = value.substr(4, 2); d = value.substr(6, 2);
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      [y, m, d] = value.split('-');
    } else if (/^\d{4}\/\d{2}$/.test(value)) {
      [y, m] = value.split('/');
    } else if (/^\d{6}$/.test(value)) {
      y = value.substr(0, 4); m = value.substr(4, 2);
    } else if (/^\d{4}-\d{2}$/.test(value)) {
      [y, m] = value.split('-');
    } else {
      console.warn(`[VisaAutoFill] Unrecognized date format for ${label}: ${value}`);
      return;
    }

    const yearInput = dateCard.querySelector('.picker-input input[type="text"]');
    if (yearInput && y) {
      yearInput.value = y;
      yearInput.dispatchEvent(new Event('input', { bubbles: true }));
      yearInput.dispatchEvent(new Event('change', { bubbles: true }));
      yearInput.blur();
      await new Promise(res => setTimeout(res, 120));
      console.log(`[VisaAutoFill] Date ${label}: Set year=${y}`);
    }
    const monthDropdown = dateCard.querySelector('.select-date-picker-two .el-select');
    if (monthDropdown && m) {
      await setElementUISelectValue(monthDropdown, String(Number(m)), { debugLabel: label + ' (month)' });
      await new Promise(res => setTimeout(res, 150));
      console.log(`[VisaAutoFill] Date ${label}: Set month=${m}`);
    }
    const dayDropdown = dateCard.querySelector('.select-date-picker-three .el-select');
    if (dayDropdown && d) {
      await setElementUISelectValue(dayDropdown, String(Number(d)), { debugLabel: label + ' (day)' });
      await new Promise(res => setTimeout(res, 150));
      console.log(`[VisaAutoFill] Date ${label}: Set day=${d}`);
    }
  }

  async function fillOneItem(item, answer, debugPath = '') {
    const normAns = String(answer ?? '').trim();

    // 1) NA inline checkbox on a field row
    const inlineNa = item.querySelector('.el-checkbox__label');
    if (inlineNa && normalizeLabel(inlineNa.textContent).includes('notapplicable')) {
      if (/^(n[\/\-\s]?a|notapplicable|yes|true)$/i.test(normalizeLabel(normAns))) {
        const cb = item.querySelector('input[type="checkbox"]');
        if (cb && !cb.checked) {
          cb.checked = true;
          cb.dispatchEvent(new Event('change', { bubbles: true }));
          cb.dispatchEvent(new Event('input', { bubbles: true }));
          console.log(`[VisaAutoFill][NA] Ticked "Not applicable" at ${debugPath}`);
        }
        return;
      }
    }

    // 2) Date picker
    const dateCard = item.querySelector('.select-date-picker-body');
    if (dateCard && normAns) {
      await fillDatePicker(dateCard, normAns, debugPath);
      return;
    }

    // 3) Text input / email / number
    const textInput = item.querySelector('input.el-input__inner[type="text"]:not([readonly]):not([disabled])') ||
                      item.querySelector('input.el-input__inner[type="email"]:not([readonly]):not([disabled])') ||
                      item.querySelector('input.el-input__inner[type="number"]:not([readonly]):not([disabled])');
    if (textInput && !item.querySelector('.select-date-picker-body')) {
      textInput.value = normAns;
      textInput.dispatchEvent(new Event('input', { bubbles: true }));
      textInput.dispatchEvent(new Event('change', { bubbles: true }));
      textInput.blur();
      console.log(`[VisaAutoFill] Filled input "${debugPath}" with: ${normAns}`);
      return;
    }

    // 4) Textarea
    const textarea = item.querySelector('textarea.el-textarea__inner:not([readonly]):not([disabled])');
    if (textarea) {
      textarea.value = normAns;
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      textarea.dispatchEvent(new Event('change', { bubbles: true }));
      textarea.blur();
      console.log(`[VisaAutoFill] Filled textarea "${debugPath}" with: ${normAns}`);
      return;
    }

    // 5) Select
    const selectEl = item.querySelector('.el-select');
    if (selectEl && normAns) {
      await setElementUISelectValue(selectEl, normAns, { debugLabel: debugPath });
      return;
    }

    // 6) Radios
    const radios = item.querySelectorAll('input[type="radio"]');
    if (radios && radios.length && normAns) {
      let found = false;
      const normAnswer = normalizeLabel(normAns);
      for (const radio of radios) {
        const parentLabel = radio.closest('label');
        const labelTextRadio = parentLabel ? parentLabel.querySelector('.el-radio__label')?.textContent || '' : '';
        const radioValue = radio.value || '';
        const normLabelText = normalizeLabel(labelTextRadio);
        const normRadioValue = normalizeLabel(radioValue);
        if (
          normLabelText === normAnswer ||
          normRadioValue === normAnswer ||
          normLabelText.includes(normAnswer) ||
          normRadioValue.includes(normAnswer)
        ) {
          parentLabel?.click();
          console.log(`[VisaAutoFill] Set radio "${debugPath}" to "${normAns}" (via label click)`);
          found = true;
          break;
        }
      }
      if (!found) {
        console.warn(`[VisaAutoFill][Radio Not Matched] "${debugPath}" (answer: "${normAns}")`, item);
      }
      return;
    }

    console.warn(`[VisaAutoFill][Unhandled] "${debugPath}" (answer: "${normAns}")`, item);
  }

  /* ----------------------- Section 1–4 Generic ----------------------- */

  async function autofillSectionFromJSON(jsonData, sectionNum) {
    const sectionKey = findSectionKey(jsonData, sectionNum);
    if (!sectionKey) {
      alert(`Section ${sectionNum} not found in JSON!`);
      return false;
    }
    const answers = jsonData[sectionKey];

    // Section tab
    let sectionTab;
    if (sectionNum === '1') {
      let panes = Array.from(document.querySelectorAll('.el-tab-pane'))
        .filter(pane => pane.offsetParent !== null);
      sectionTab = panes.find(pane => {
        let title = pane.querySelector('.form-title');
        return title && normalizeLabel(title.textContent).startsWith('1personalinformation');
      }) || findSectionTab('1');
    } else {
      sectionTab = findSectionTab(sectionNum);
    }

    if (!sectionTab) {
      alert(`Section ${sectionNum} DOM block not found!`);
      return false;
    }

    const allCards = sectionTab.querySelectorAll('.el-card.box-card.is-always-shadow, .el-card.box-card.must-header.is-always-shadow');
    let totalFields = 0;

    for (const card of allCards) {
      const formItems = card.querySelectorAll('.el-form-item');
      totalFields += formItems.length;
      for (const item of formItems) {
        const labelText = getFieldLabelText(item);

       const ans = findAnswerForLabel(answers, labelText);

        if (ans !== '') {
          await fillOneItem(item, ans, labelText);
        } else {
          // Allow “Not applicable” (inline) even if no direct label match
          const inlineNa = item.querySelector('.el-checkbox__label');
          if (inlineNa && normalizeLabel(inlineNa.textContent).includes('notapplicable')) {
            const naAns = findAnswerForLabel(answers, inlineNa.textContent);
            if (naAns) await fillOneItem(item, naAns, labelText);
            else console.log(`[VisaAutoFill] No match for "${labelText}"`);
          } else {
            console.log(`[VisaAutoFill] No match for "${labelText}"`);
          }
        }
      }
    }
    console.log(`[VisaAutoFill] Processed ${totalFields} fields across ${allCards.length} cards for section "${sectionKey}"`);
    return true;
  }

  /* --------------------------- Section 5 ----------------------------- */

  // Expectation (flat JSON):
  // "5. Family information": [ {label: "5.1 ...", answer: ...}, ..., {label: "5.5E ...", answer: ...} ]
  // "5.5A Spouse": [ {label: "Family name", ...}, ... ]
  // "5.5B Father": [ ... ]
  // "5.5C Mother": [ ... ]
  // "5.5D Children": [ {label: "【Children】Not applicable", answer: "N/A"} ]  // if N/A
  function extractSection5Data(jsonData) {
    const generalKey = findSectionKey(jsonData, '5'); // "5. Family information"
    const general = generalKey ? jsonData[generalKey] : [];

    const families = {};
    for (const k of Object.keys(jsonData)) {
      const nk = normalizeLabel(k);
      if (/^5\.5(a|b|c|d)/i.test(k) || /^55(a|b|c|d)/i.test(nk)) {
        families[k.trim()] = jsonData[k];
      }
    }
    return { general, families, generalKey };
  }

  function debugSection5Structure(sectionTab) {
    console.log('[VisaAutoFill][DEBUG] All .el-row in Section 5:');
    const rows = Array.from(sectionTab.querySelectorAll('.el-row')).filter(r => r.offsetParent !== null);
    for (const row of rows) {
      const titleEl = row.querySelector('.title');
      if (titleEl) {
        console.log('[VisaAutoFill][DEBUG] .el-row title:', titleEl.textContent.trim());
      } else {
        const onlyText = row.childNodes.length === 1 && row.childNodes[0].nodeType === 3 ? row.textContent.trim() : '';
        if (onlyText) {
          console.log('[VisaAutoFill][DEBUG] .el-row with NO .title. RAW TEXT:', onlyText);
        } else {
          console.log('[VisaAutoFill][DEBUG] .el-row with NO .title. HTML:', row.outerHTML.slice(0, 220));
        }
      }
    }
  }

  // JSON lookup for a header-level NA (e.g. "【Children】Not applicable")
  function matchFamilyHeaderNA(familiesMap, memberKeyLike) {
    const targetKey = Object.keys(familiesMap).find(k => normalizeLabel(k).startsWith(normalizeLabel(memberKeyLike)));
    if (!targetKey) return null;
    const arr = familiesMap[targetKey] || [];

    // Accept labels that contain both the member name and "Not applicable"
    const hit = arr.find(e => {
      const l = normalizeLabel(e.label);
      const hasNA = /notapplicable|^na$/.test(l);
      const hasMember =
        normalizeLabel(memberKeyLike).includes('spouse') ? /spouse/.test(l) :
        normalizeLabel(memberKeyLike).includes('father') ? /father/.test(l) :
        normalizeLabel(memberKeyLike).includes('mother') ? /mother/.test(l) :
        normalizeLabel(memberKeyLike).includes('children') ? /children/.test(l) :
        true;
      return hasNA && hasMember;
    });
    return hit ? (hit.answer ?? '') : null;
  }

  // Find and tick a header-level NA checkbox in the DOM for a member block
  async function tickFamilyHeaderNA(memberContainerOrHeader, answer, memberKey) {
    if (!answer || !/^(n[\/\-\s]?a|notapplicable|yes|true|checked)$/i.test(normalizeLabel(answer))) return false;

    // Choose the most specific header region if present (e.g., .choice-botton-header wrapping the title & NA checkbox)
    const headerRow =
      memberContainerOrHeader.closest('.el-row')?.querySelector('.choice-botton-header') ||
      memberContainerOrHeader.querySelector?.('.choice-botton-header') ||
      (memberContainerOrHeader.classList?.contains('choice-botton-header') ? memberContainerOrHeader : null) ||
      memberContainerOrHeader;

    // Prefer header-level NA that mentions the member (e.g., 【Children】 Not applicable)
    const lbls = Array.from(headerRow.querySelectorAll('label.el-checkbox .el-checkbox__label, .el-checkbox .el-checkbox__label'));
    let headerLabel = lbls.find(l => /not\s*applicable/i.test(l.textContent) && /children|spouse|father|mother/i.test(l.textContent));
    if (!headerLabel) {
      // Fallback: any NA in header
      headerLabel = lbls.find(l => /not\s*applicable/i.test(l.textContent));
    }
    if (!headerLabel) return false;

    const cb = headerLabel.closest('label.el-checkbox')?.querySelector('input[type="checkbox"]');
    if (cb && !cb.checked) {
      cb.checked = true;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
      cb.dispatchEvent(new Event('input', { bubbles: true }));
      console.log(`[VisaAutoFill][SECTION 5][FAMILY][${memberKey}] Header "Not applicable" ticked`);
      return true;
    }
    return false;
  }

  async function fillSection5(jsonData) {
    const sectionTab = findSectionTab('5');
    if (!sectionTab) {
      alert('Section 5 DOM block not found!');
      return false;
    }

    debugSection5Structure(sectionTab);

    const { general, families, generalKey } = extractSection5Data(jsonData);
    if (!generalKey) {
      alert('Section 5 not found in JSON!');
      return false;
    }

    /* 5.1–5.4 (+ possibly 5.5E) */
    const generalItems = Array.from(sectionTab.querySelectorAll('.el-form-item'))
      .filter(el => el.offsetParent !== null)
      .filter(el => {
        const label = getFieldLabelText(el);
        const n = normalizeLabel(label);
        return /^5\.([1-4]|5e)/i.test(n);
      });

    for (const item of generalItems) {
      const domLabel = getFieldLabelText(item);
      const ans = findAnswerForLabel(general, domLabel);
      if (ans !== '') {
        await fillOneItem(item, ans, `SECTION 5 GENERAL → ${domLabel}`);
        console.log(`[VisaAutoFill][SECTION 5][GENERAL] Filled "${domLabel}" with: "${ans}"`);
      } else {
        console.log(`[VisaAutoFill][SECTION 5][GENERAL] No JSON match for "${domLabel}"`);
      }
    }

    /* 5.5 Family members */
    const allRows = Array.from(sectionTab.querySelectorAll('.el-row')).filter(r => r.offsetParent !== null);
    const candidateBlocks = [];
    const seenContainers = new WeakSet();
    const seenKeys = new Set();

    function addBlock(keyText, containerEl) {
      if (!containerEl) return;
      if (seenContainers.has(containerEl)) return;
      const k = (keyText || '').trim();
      const count = containerEl.querySelectorAll('.el-form-item').length;
      const dedupeKey = `${k}@@${count}`;
      if (seenKeys.has(dedupeKey)) return;
      seenContainers.add(containerEl);
      seenKeys.add(dedupeKey);
      candidateBlocks.push({ key: k, container: containerEl });
    }

    for (let i = 0; i < allRows.length; i++) {
      const row = allRows[i];
      const titleEl = row.querySelector('.title');
      const titleText = titleEl?.textContent?.trim() || '';

      // Pattern 1: title element in the same row
      if (/^5\.5[a-d]\s/i.test(titleText)) {
        const hasInputsHere = row.querySelector('.el-form-item');
        if (hasInputsHere) {
          addBlock(titleText, row);
        } else {
          // look ahead (Spouse pattern)
          const nextRow = allRows[i + 1];
          if (nextRow && nextRow.querySelector('.el-form-item')) {
            addBlock(titleText, nextRow);
          } else {
            const near = allRows.slice(i + 1, i + 4).find(r => r.querySelector('.el-form-item'));
            if (near) addBlock(titleText, near);
          }
        }
        continue;
      }

      // Pattern 2: bare text node row "5.5A Spouse"
      const rawText = (row.childNodes.length === 1 && row.childNodes[0].nodeType === 3)
        ? String(row.textContent || '').trim()
        : '';
      if (/^5\.5[a-d]\s/i.test(rawText)) {
        const nextRow = allRows[i + 1];
        if (nextRow && nextRow.querySelector('.el-form-item')) {
          addBlock(rawText, nextRow);
        }
      }
    }

    console.log('[VisaAutoFill][SECTION 5][FAMILY] Candidate blocks found:', candidateBlocks.map(b => b.key));

    for (const { key, container } of candidateBlocks) {
      const memberKey = key.replace(/\s+/g, ' ').trim(); // "5.5A Spouse", "5.5D Children", etc.
      const answers = families[memberKey] || [];
      console.log(`[VisaAutoFill][SECTION 5][FAMILY] Working on "${memberKey}" — items: ${container.querySelectorAll('.el-form-item').length}, answers: ${answers.length}`);

      // Determine the best header row to tick NA on:
      // If the container itself holds a .choice-botton-header (Children case), use that.
      // Else, try previous .el-row (Spouse header/body split), else the container itself.
      let headerRow =
        container.querySelector('.choice-botton-header') ||
        (container.previousElementSibling && container.previousElementSibling.classList.contains('el-row') ? container.previousElementSibling : container);

      // JSON-driven header-level NA (e.g., 【Children】Not applicable : "N/A")
      const naAns = matchFamilyHeaderNA(families, memberKey);
      if (naAns) {
        const ticked = await tickFamilyHeaderNA(headerRow, naAns, memberKey);
        // If NA is set, we can skip subfields (kept as "skip" to match your preference)
        if (ticked) continue;
      }

      const items = Array.from(container.querySelectorAll('.el-form-item')).filter(el => el.offsetParent !== null);
      for (const item of items) {
        const domLabel = getFieldLabelText(item);
        const ans = findAnswerForLabel(answers, domLabel);
        if (ans !== '') {
          await fillOneItem(item, ans, `${memberKey} → ${domLabel}`);
          console.log(`[VisaAutoFill][SECTION 5][FAMILY][${memberKey}] Filled "${domLabel}" with: "${ans}"`);
        } else {
          console.log(`[VisaAutoFill][SECTION 5][FAMILY][${memberKey}] No JSON match for "${domLabel}"`);
        }
      }
    }

    return true;
  }

  /* ----------------------- Navigation / Button ----------------------- */

  async function clickNextButtonAndWait(delayBefore = 2000, delayAfter = 2000) {
    await new Promise(res => setTimeout(res, delayBefore));
    const btn = Array.from(document.querySelectorAll('button.el-button.confirm-button.confirm-next'))
      .find(b => b.offsetParent !== null && /next/i.test(b.textContent));
    if (btn) {
      btn.click();
      console.log(`[VisaAutoFill] Clicked "Next" button!`);
      await new Promise(res => setTimeout(res, delayAfter));
    } else {
      console.warn(`[VisaAutoFill] Next button not found!`);
    }
  }

  function addVisaAutofillButton() {
    if (document.getElementById('visa-autofill-btn')) return;
    const btn = document.createElement('button');
    btn.id = 'visa-autofill-btn';
    btn.textContent = 'Upload JSON to Autofill (Section 1–9)';
    Object.assign(btn.style, {
      position: 'fixed',
      top: '16px',
      right: '16px',
      zIndex: 99999,
      background: '#1b65a7',
      color: 'white',
      fontSize: '16px',
      padding: '10px 18px',
      border: 'none',
      borderRadius: '8px',
      boxShadow: '0 2px 8px rgba(0,0,0,0.2)',
      cursor: 'pointer'
    });

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.json,application/json';
    fileInput.style.display = 'none';

    btn.onclick = () => fileInput.click();
    fileInput.addEventListener('change', function (e) {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async function (evt) {
        try {
          const jsonData = JSON.parse(evt.target.result);
          console.log('[VisaAutoFill] JSON loaded:', jsonData);

          // Section 1
          const ok1 = await autofillSectionFromJSON(jsonData, '1');
          if (ok1) await clickNextButtonAndWait(1200, 1600);

          // Section 2
          const ok2 = await autofillSectionFromJSON(jsonData, '2');
          if (ok2) await clickNextButtonAndWait(1200, 1600);

          // Section 3
          const ok3 = await autofillSectionFromJSON(jsonData, '3');
          if (ok3) await clickNextButtonAndWait(1200, 1600);

          // Section 4
          const ok4 = await autofillSectionFromJSON(jsonData, '4');
          if (ok4) await clickNextButtonAndWait(1200, 1600);

          // Section 5
          await fillSection5(jsonData);
            await clickNextButtonAndWait(1200, 1600);

           // Section 6
          const ok6 = await autofillSectionFromJSON(jsonData, '6');
          if (ok6) await clickNextButtonAndWait(1200, 1600);

           // Section 7
          const ok7 = await autofillSectionFromJSON(jsonData, '7');
          if (ok7) await clickNextButtonAndWait(1200, 1600);

           // Section 8
          const ok8 = await autofillSectionFromJSON(jsonData, '8');
          if (ok8) await clickNextButtonAndWait(1200, 1600);

        } catch (ex) {
          alert('Invalid JSON file: ' + ex.message);
        }
      };
      reader.readAsText(file);
    });

    document.body.appendChild(btn);
    document.body.appendChild(fileInput);
  }

  function injectWhenReady() {
    addVisaAutofillButton();
    const observer = new MutationObserver(() => {
      addVisaAutofillButton();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(injectWhenReady, 500);
  } else {
    document.addEventListener('DOMContentLoaded', injectWhenReady);
  }
})();
