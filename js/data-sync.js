/**
 * Moteur partagé : formatage, navigation, persistance locale des transactions,
 * synchronisation Yahoo Finance (data/market-data.json) et Google Sheets (Apps Script JSON / CSV),
 * avec recalcul intégral aligné entre transactions.html, positions.html et toutes les autres pages.
 */
(function () {
  const STORAGE_KEY = 'portefeuille_pro_sync_settings_v1';
  const TX_STORAGE_KEY = 'portefeuille_pro_transactions_v1';
  const SYMBOLS_STORAGE_KEY = 'portefeuille_pro_custom_symbols_v1';
  const BACKUP_META_KEY = 'portefeuille_pro_last_backup_v1';
  const BACKUP_REMINDER_DAYS = 30;

  const MONTHS_FR = [
    'Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin',
    'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'
  ];

  const DEFAULT_ACCOUNTS = ['CELI', 'REER', 'CELIAPP', 'Non enregistré', 'REEE', 'Autre'];
  const DEFAULT_TX_TYPES = ['Achat', 'Vente', 'Dividende', 'Cotisation', 'Retrait'];
  const DEFAULT_CURRENCIES = ['CAD', 'USD'];
  const DEFAULT_EXCHANGES = ['TSE', 'CVE', 'NEO', 'CBOE', 'NYSEARCA', 'NASDAQ', 'NYSE', 'AMEX'];
  const DEFAULT_SECTORS = [
    'FNB / Indice', 'Énergie & Dividendes', 'Services financiers', 'Technologie',
    'Santé', 'Industrie', 'Immobilier', 'Consommation', 'Services publics', 'Matériaux', 'Autre'
  ];

  // Fréquence de distribution connue pour la ventilation mensuelle projetée
  // (tous les autres titres sont ventilés trimestriellement : mars, juin, sept., déc.)
  const MONTHLY_DIV_SYMBOLS = new Set(['TSE:XEI', 'TSE:CASH']);

  function round2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  }

  function toYahooSymbol(sym) {
    const s = String(sym || '').trim().toUpperCase();
    if (!s) return '';
    if (s.startsWith('TSE:')) return s.slice(4) + '.TO';
    if (s.startsWith('CVE:')) return s.slice(4) + '.V';
    if (s.startsWith('NEO:') || s.startsWith('CBOE:')) return s.split(':').slice(1).join(':') + '.NE';
    if (s.includes(':')) return s.split(':').slice(1).join(':');
    return s;
  }

  function guessCurrencyFromSymbol(sym) {
    const s = String(sym || '').trim().toUpperCase();
    if (s.startsWith('NYSEARCA:') || s.startsWith('NASDAQ:') || s.startsWith('NYSE:') || s.startsWith('AMEX:')) {
      return 'USD';
    }
    return 'CAD';
  }

  // ---------- Formatage Québec / Canada ----------
  function fmtCAD(n, digits = 2) {
    const val = Number.isFinite(Number(n)) ? Number(n) : 0;
    return val.toLocaleString('fr-CA', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits
    }) + ' $';
  }

  function fmtUSD(n, digits = 2) {
    const val = Number.isFinite(Number(n)) ? Number(n) : 0;
    return val.toLocaleString('fr-CA', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits
    }) + ' $ US';
  }

  function fmtPct(n, digits = 2, signed = false) {
    const val = Number.isFinite(Number(n)) ? Number(n) : 0;
    const prefix = signed && val > 0 ? '+' : '';
    return prefix + val.toLocaleString('fr-CA', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits
    }) + ' %';
  }

  function fmtNum(n, digits = 0) {
    const val = Number.isFinite(Number(n)) ? Number(n) : 0;
    return val.toLocaleString('fr-CA', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits
    });
  }

  function fmtRate(n, digits = 4) {
    const val = Number.isFinite(Number(n)) ? Number(n) : 0;
    return val.toLocaleString('fr-CA', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits
    });
  }

  function parseFrNumber(raw) {
    if (raw === null || raw === undefined) return NaN;
    if (typeof raw === 'number') return raw;
    let s = String(raw)
      .replace(/\u00a0/g, ' ')
      .replace(/\$/g, '')
      .replace(/CAD|USD|US/gi, '')
      .replace(/%/g, '')
      .replace(/\s+/g, '')
      .replace(/,/g, '.');
    if (!s || s === '-') return NaN;
    return parseFloat(s);
  }

  // ---------- Parseur CSV robuste (guillemets & sauts de ligne) ----------
  function parseCSV(text) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const next = text[i + 1];
      if (inQuotes) {
        if (ch === '"' && next === '"') {
          field += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          field += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          row.push(field.trim());
          field = '';
        } else if (ch === '\n' || ch === '\r') {
          if (ch === '\r' && next === '\n') i++;
          row.push(field.trim());
          if (row.some(c => c !== '')) rows.push(row);
          row = [];
          field = '';
        } else {
          field += ch;
        }
      }
    }
    row.push(field.trim());
    if (row.some(c => c !== '')) rows.push(row);
    return rows;
  }

  const SERIES_PALETTE = [
    '#3B82F6', '#F97316', '#38BDF8', '#F59E0B', '#A855F7',
    '#10B981', '#EC4899', '#14B8A6', '#EF4444', '#84CC16',
    '#6366F1', '#F43F5E', '#06B6D4', '#EAB308', '#8B5CF6'
  ];
  const US_WITHHOLDING_RATE = 0.15;

  function isUsWithholdingExemptAccount(compte) {
    const c = String(compte || '')
      .toUpperCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    return /\b(REER|RRSP|FERR|RRIF|CRI|LIRA|FRV|LIF)\b/.test(c);
  }

  // ---------- Configuration persistante (config.js + localStorage) ----------
  function getSettings() {
    const base = Object.assign({
      appsScriptJsonUrl: '',
      dividendsCsvUrl: '',
      positionsCsvUrl: '',
      transactionsCsvUrl: '',
      performanceCsvUrl: '',
      ytdCsvUrl: '',
      symbolsCsvUrl: '',
      autoRefreshMinutes: 0,
      applyUsWithholding: true,
      fallbackUsdCadRate: 1.4341
    }, window.PORTFOLIO_CONFIG || {});

    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      Object.keys(saved).forEach(k => {
        if (saved[k] !== undefined && saved[k] !== '') {
          base[k] = saved[k];
        } else if (k === 'autoRefreshMinutes' && saved[k] === 0) {
          base[k] = 0;
        }
      });
    } catch (_) {}
    return base;
  }

  function saveSettings(partial) {
    const current = getSettings();
    const next = Object.assign({}, current, partial);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    return next;
  }

  function resetSettings() {
    localStorage.removeItem(STORAGE_KEY);
    return getSettings();
  }

  // ---------- Persistance locale des transactions modifiées ----------
  function normalizeTransaction(tx, fallbackFx) {
    const type = String(tx.type || 'Achat').trim();
    const typeLow = type.toLowerCase();
    const symbole = String(tx.symbole || '').trim().toUpperCase();
    const devise = String(tx.devise || guessCurrencyFromSymbol(symbole) || 'CAD').trim().toUpperCase();
    const quantite = Number(tx.quantite) || 0;
    const prixUnitaire = Number(tx.prixUnitaire) || 0;
    const frais = Number(tx.frais) || 0;
    let tauxChange = Number(tx.tauxChange);
    if (!Number.isFinite(tauxChange) || tauxChange <= 0) {
      tauxChange = devise === 'USD' ? (Number(fallbackFx) || 1.4341) : 1.0;
    }
    if (devise === 'CAD') {
      tauxChange = 1.0;
    }

    const montantBrut = round2(quantite * prixUnitaire);
    let montantNetDevise;
    if (typeLow.includes('vente')) {
      montantNetDevise = round2(Math.max(0, montantBrut - frais));
    } else if (typeLow.includes('div')) {
      montantNetDevise = round2(montantBrut > 0 ? Math.max(0, montantBrut - frais) : (Number(tx.montantNetDevise) || 0));
    } else if (typeLow.includes('cotis') || typeLow.includes('retrait')) {
      montantNetDevise = round2(montantBrut > 0 ? montantBrut : Math.abs(Number(tx.montantNetDevise) || Number(tx.prixUnitaire) || 0));
    } else {
      montantNetDevise = round2(montantBrut + frais);
    }

    const montantNetCad = round2(montantNetDevise * tauxChange);

    return {
      date: String(tx.date || new Date().toISOString().slice(0, 10)).slice(0, 10),
      compte: String(tx.compte || 'CELI').trim(),
      type,
      symbole,
      titre: String(tx.titre || symbole).trim(),
      secteur: String(tx.secteur || 'FNB / Indice').trim(),
      quantite,
      prixUnitaire,
      frais,
      devise,
      montantBrut,
      montantNetDevise,
      tauxChange: Number(tauxChange.toFixed(4)),
      montantNetCad,
      notes: String(tx.notes || '').trim()
    };
  }

  function getCustomTransactions() {
    try {
      const raw = localStorage.getItem(TX_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function saveCustomTransactions(txs) {
    try {
      localStorage.setItem(TX_STORAGE_KEY, JSON.stringify(txs || []));
      return true;
    } catch (_) {
      return false;
    }
  }

  function resetCustomTransactions() {
    try {
      localStorage.removeItem(TX_STORAGE_KEY);
    } catch (_) {}
  }

  // ---------- Persistance locale des symboles personnalisés ----------
  function getCustomSymbols() {
    try {
      const raw = localStorage.getItem(SYMBOLS_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  function saveCustomSymbols(list) {
    try {
      localStorage.setItem(SYMBOLS_STORAGE_KEY, JSON.stringify(list || []));
      return true;
    } catch (_) {
      return false;
    }
  }

  function resetCustomSymbols() {
    try {
      localStorage.removeItem(SYMBOLS_STORAGE_KEY);
    } catch (_) {}
  }

  function mergeCustomSymbolsIntoData(data) {
    const custom = getCustomSymbols();
    if (!custom.length) return;
    const list = Array.isArray(data.symboles) ? data.symboles.slice() : [];
    const bySym = new Map();
    list.forEach((s, i) => {
      if (s && s.symbole) bySym.set(String(s.symbole).toUpperCase(), i);
    });
    custom.forEach(cs => {
      if (!cs || !cs.symbole) return;
      const sym = String(cs.symbole).trim().toUpperCase();
      const entry = {
        symbole: sym,
        nom: String(cs.nom || sym).trim(),
        devise: String(cs.devise || guessCurrencyFromSymbol(sym)).toUpperCase(),
        secteur: String(cs.secteur || 'FNB / Indice').trim(),
        notes: String(cs.notes || '').trim(),
        isCustom: true
      };
      if (bySym.has(sym)) {
        list[bySym.get(sym)] = Object.assign({}, list[bySym.get(sym)], entry);
      } else {
        bySym.set(sym, list.length);
        list.push(entry);
      }
    });
    data.symboles = list;
  }

  // ---------- Parseurs spécifiques au modèle Pro ----------
  function findHeaderRow(rows, keyword) {
    const kw = keyword.toLowerCase();
    for (let i = 0; i < Math.min(rows.length, 15); i++) {
      if (rows[i].some(cell => cell.toLowerCase().includes(kw))) {
        return i;
      }
    }
    return -1;
  }

  function parseDividendsCsv(csvText, fallbackRate) {
    const rows = parseCSV(csvText);
    const headerIdx = findHeaderRow(rows, 'date de versement');
    if (headerIdx < 0) {
      throw new Error('En-tête « Date de versement » introuvable dans le CSV des dividendes.');
    }
    const header = rows[headerIdx];
    const colStart = header.findIndex(h => h.toLowerCase().includes('date de versement'));
    const monthCol = header.findIndex((h, idx) => idx > colStart + 8 && h.toLowerCase() === 'mois');
    const monthAmtCol = header.findIndex((h, idx) => idx > monthCol && h.toLowerCase().includes('dividendes nets'));

    const dividendes = [];
    const mensuels = [];
    let rateFound = fallbackRate || 1.4341;

    for (let i = headerIdx + 1; i < rows.length; i++) {
      const r = rows[i];
      const dateVal = r[colStart] || '';
      const sym = r[colStart + 2] || '';
      if (dateVal && sym && !sym.toLowerCase().includes('total')) {
        const dev = (r[colStart + 3] || 'CAD').toUpperCase();
        const fx = parseFrNumber(r[colStart + 9]);
        if (dev === 'USD' && Number.isFinite(fx) && fx > 0.5) rateFound = fx;
        dividendes.push({
          date: dateVal.slice(0, 10),
          compte: r[colStart + 1] || '',
          symbole: sym,
          devise: dev,
          nbActions: parseFrNumber(r[colStart + 4]) || 0,
          dividendeAction: parseFrNumber(r[colStart + 5]) || 0,
          montantBrut: parseFrNumber(r[colStart + 6]) || 0,
          impotRetenu: parseFrNumber(r[colStart + 7]) || 0,
          montantNetRecu: parseFrNumber(r[colStart + 8]) || 0,
          tauxChange: Number.isFinite(fx) && fx > 0 ? fx : 1,
          montantNetCad: parseFrNumber(r[colStart + 10]) || 0,
          drip: r[colStart + 11] || 'Non',
          notes: r[colStart + 12] || ''
        });
      }

      if (monthCol >= 0 && monthAmtCol >= 0) {
        const mLabel = (r[monthCol] || '').trim();
        if (MONTHS_FR.includes(mLabel)) {
          mensuels.push({
            mois: mLabel,
            montantCad: parseFrNumber(r[monthAmtCol]) || 0
          });
        }
      }
    }

    if (mensuels.length === 0) {
      const buckets = new Array(12).fill(0);
      dividendes.forEach(d => {
        const dt = new Date(d.date + 'T12:00:00');
        if (!isNaN(dt.getTime())) {
          buckets[dt.getMonth()] += d.montantNetCad || 0;
        }
      });
      MONTHS_FR.forEach((m, idx) => {
        mensuels.push({ mois: m, montantCad: round2(buckets[idx]) });
      });
    }

    return { dividendes, dividendesMensuels: mensuels, usdCadRate: rateFound };
  }

  // ---------- Reconstruction automatique des positions depuis transactions.html ----------
  function buildReferenceMap(data, market) {
    const ref = new Map();

    // 1. Symboles de référence
    (data.symboles || []).forEach(s => {
      if (!s || !s.symbole) return;
      ref.set(s.symbole.toUpperCase(), {
        symbole: s.symbole.toUpperCase(),
        titre: s.nom || s.symbole,
        secteur: (s.symbole === 'TSE:VFV' && s.secteur === 'Services financiers') ? 'FNB / Indice' : (s.secteur || 'FNB / Indice'),
        devise: s.symbole === 'NYSEARCA:SPYM' ? 'USD' : (s.devise || guessCurrencyFromSymbol(s.symbole)),
        coursActuel: 0,
        dividendeAnnuelAction: 0,
        variationJourPct: 0
      });
    });

    // 2. Positions de référence (complètent cours/dividende/secteur hors ligne)
    (data.positions || []).forEach(p => {
      if (!p || !p.symbole) return;
      const sym = p.symbole.toUpperCase();
      const prev = ref.get(sym) || {};
      ref.set(sym, {
        symbole: sym,
        titre: p.titre || prev.titre || sym,
        secteur: p.secteur || prev.secteur || 'FNB / Indice',
        devise: p.devise || prev.devise || guessCurrencyFromSymbol(sym),
        coursActuel: Number(p.coursActuel) || prev.coursActuel || 0,
        dividendeAnnuelAction: Number(p.dividendeAnnuelAction) || prev.dividendeAnnuelAction || 0,
        variationJourPct: Number(p.variationJourPct) || prev.variationJourPct || 0
      });
    });

    // 3. Cours en direct Yahoo Finance (prioritaires si disponibles)
    if (market && market.tickers) {
      ref.forEach((info, sym) => {
        const t = market.tickers[toYahooSymbol(sym)];
        if (!t) return;
        if (t.name && (!info.titre || info.titre === sym)) info.titre = t.name;
        if (t.currency) info.devise = String(t.currency).toUpperCase();
        if (Number.isFinite(Number(t.price)) && Number(t.price) > 0) info.coursActuel = Number(t.price);
        if (Number.isFinite(Number(t.annualDividend)) && Number(t.annualDividend) > 0) info.dividendeAnnuelAction = Number(t.annualDividend);
        if (Array.isArray(t.history) && t.history.length >= 2) {
          const last = Number(t.history[t.history.length - 1].close);
          const prevC = Number(t.history[t.history.length - 2].close);
          if (prevC > 0 && Number.isFinite(last)) info.variationJourPct = round2(((last - prevC) / prevC) * 100);
        }
      });
    }

    return ref;
  }

  function rebuildPositionsFromTransactions(data, market) {
    const fxRate = Number(data.meta && data.meta.usdCadRate) || 1.4341;
    const refMap = buildReferenceMap(data, market);
    const txs = (data.transactions || []).map((tx, idx) => ({
      tx: normalizeTransaction(tx, fxRate),
      idx
    }));

    // Tri chronologique stable pour calculer le coût moyen pondéré exactement comme un courtier
    txs.sort((a, b) => {
      if (a.tx.date !== b.tx.date) return a.tx.date.localeCompare(b.tx.date);
      return a.idx - b.idx;
    });

    const buckets = new Map();
    let realizedGainCad = 0;
    let cashCad = 0;
    let hasCashTx = false;

    txs.forEach(({ tx }) => {
      const tLow = tx.type.toLowerCase();
      if (tLow.includes('cotis')) {
        cashCad += tx.montantNetCad;
        hasCashTx = true;
        return;
      }
      if (tLow.includes('retrait')) {
        cashCad -= tx.montantNetCad;
        hasCashTx = true;
        return;
      }
      if (!tx.symbole) return;

      const key = tx.compte + '|' + tx.symbole;
      if (!buckets.has(key)) {
        const info = refMap.get(tx.symbole) || {};
        buckets.set(key, {
          compte: tx.compte,
          symbole: tx.symbole,
          titre: info.titre || tx.titre || tx.symbole,
          secteur: info.secteur || tx.secteur || 'FNB / Indice',
          devise: tx.devise || info.devise || guessCurrencyFromSymbol(tx.symbole),
          qty: 0,
          costDev: 0,
          costCad: 0,
          divReceivedCad: 0,
          lastBuyPrice: 0,
          buyDate: null,
          notes: tx.notes || ''
        });
      }

      const b = buckets.get(key);
      if (tx.titre && (!b.titre || b.titre === b.symbole)) b.titre = tx.titre;
      if (tx.notes) b.notes = tx.notes;

      if (tLow.includes('achat')) {
        b.qty += tx.quantite;
        b.costDev += tx.montantNetDevise;
        b.costCad += tx.montantNetCad;
        if (tx.prixUnitaire > 0) b.lastBuyPrice = tx.prixUnitaire;
        if (!b.buyDate || tx.date < b.buyDate) b.buyDate = tx.date;
      } else if (tLow.includes('vente')) {
        const soldQty = Math.min(tx.quantite, b.qty);
        if (soldQty > 0 && b.qty > 0) {
          const avgDev = b.costDev / b.qty;
          const avgCad = b.costCad / b.qty;
          realizedGainCad += (tx.montantNetCad * (soldQty / (tx.quantite || soldQty))) - (soldQty * avgCad);
          b.qty -= soldQty;
          b.costDev -= soldQty * avgDev;
          b.costCad -= soldQty * avgCad;
          if (b.qty <= 1e-6) {
            b.qty = 0;
            b.costDev = 0;
            b.costCad = 0;
          }
        }
      } else if (tLow.includes('div')) {
        b.divReceivedCad += tx.montantNetCad;
      }
    });

    const positions = [];
    buckets.forEach(b => {
      if (b.qty <= 1e-6) return;
      const info = refMap.get(b.symbole) || {};
      const yTicker = market && market.tickers ? market.tickers[toYahooSymbol(b.symbole)] : null;
      const coursActuel = (yTicker && Number(yTicker.price) > 0)
        ? Number(yTicker.price)
        : (info.coursActuel > 0 ? info.coursActuel : (b.lastBuyPrice > 0 ? b.lastBuyPrice : round2(b.costDev / b.qty)));
      const divAct = (yTicker && Number(yTicker.annualDividend) > 0)
        ? Number(yTicker.annualDividend)
        : (info.dividendeAnnuelAction || 0);
      const varPct = info.variationJourPct || 0;

      positions.push({
        compte: b.compte,
        symbole: b.symbole,
        titre: b.titre,
        secteur: b.secteur,
        devise: b.devise,
        quantite: round2(b.qty),
        coutMoyen: b.qty > 0 ? round2(b.costDev / b.qty) : 0,
        coutTotalCad: round2(b.costCad),
        coursActuel,
        variationJourPct: varPct,
        valeurDevise: 0,
        valeurCad: 0,
        gainLatentCad: 0,
        gainLatentPct: 0,
        dividendesRecusCad: round2(b.divReceivedCad),
        rendementTotalCad: 0,
        dividendeAnnuelAction: divAct,
        rendementDividendePct: 0,
        revenuAnnuelEstimeCad: 0,
        notes: b.notes,
        poidsPct: 0,
        _buyDate: b.buyDate
      });
    });

    data.positions = positions;
    data.meta.realizedGainCad = round2(realizedGainCad);
    if (hasCashTx) {
      data.meta.cashCad = round2(Math.max(0, cashCad));
    }
  }

  // ---------- Synchronisation symboles / dividendes / graphiques ----------
  function syncSymbolsWithPositions(data) {
    const positions = data.positions || [];
    const posBySym = new Map();
    positions.forEach(p => {
      if (p && p.symbole && !posBySym.has(p.symbole)) {
        posBySym.set(p.symbole, p);
      }
    });

    const list = Array.isArray(data.symboles) ? data.symboles.slice() : [];
    const seen = new Set();

    list.forEach(s => {
      if (!s || !s.symbole) return;
      seen.add(s.symbole);
      const pos = posBySym.get(s.symbole);
      if (pos) {
        if (pos.titre) s.nom = pos.titre;
        if (pos.devise) s.devise = pos.devise;
        if (pos.secteur) s.secteur = pos.secteur;
        s.enPortefeuille = true;
      } else {
        if (s.symbole === 'TSE:VFV' && s.secteur === 'Services financiers') {
          s.secteur = 'FNB / Indice';
        }
        if (s.symbole === 'NYSEARCA:SPYM') {
          s.devise = 'USD';
          s.secteur = 'FNB / Indice';
        }
        if (s.symbole === 'TSE:XEQT') {
          s.secteur = 'FNB / Indice';
        }
        s.enPortefeuille = false;
      }
    });

    posBySym.forEach((pos, sym) => {
      if (!seen.has(sym)) {
        list.push({
          symbole: sym,
          nom: pos.titre || sym,
          devise: pos.devise || guessCurrencyFromSymbol(sym),
          secteur: pos.secteur || 'FNB / Indice',
          notes: pos.notes || 'Ajouté automatiquement depuis les transactions',
          enPortefeuille: true
        });
      }
    });

    data.symboles = list;
  }

  function rebuildProjectedDividends(data, applyUsWithholding) {
    const positions = data.positions || [];
    const fxRate = Number(data.meta && data.meta.usdCadRate) || 1.4341;
    const useWithholding = applyUsWithholding !== false;
    const existingByKey = new Map();
    (data.dividendes || []).forEach(d => {
      existingByKey.set((d.compte || '') + '|' + (d.symbole || ''), d);
    });

    const dividendes = positions.map(p => {
      const key = (p.compte || '') + '|' + (p.symbole || '');
      const prev = existingByKey.get(key) || {};
      const fx = p.devise === 'USD' ? fxRate : 1.0;
      const qty = Number(p.quantite) || 0;
      const divAct = Number(p.dividendeAnnuelAction) || 0;
      const brut = round2(qty * divAct);
      const isUsd = p.devise === 'USD';
      const isExempt = isUsWithholdingExemptAccount(p.compte);

      let impot = 0;
      let autoTaxNote = '';
      if (useWithholding && isUsd) {
        if (isExempt) {
          impot = 0;
          autoTaxNote = ' · US 0 % (compte exempté)';
        } else {
          impot = round2(brut * US_WITHHOLDING_RATE);
          autoTaxNote = ' · Retenue US 15 %';
        }
      } else if (!useWithholding && Number(prev.impotRetenu) > 0 && !String(prev.notes || '').includes('Retenue US 15 %')) {
        impot = Number(prev.impotRetenu) || 0;
      }

      const netDev = round2(Math.max(0, brut - impot));
      const netCad = round2(netDev * fx);
      const impotCad = round2(impot * fx);
      const isMonthly = MONTHLY_DIV_SYMBOLS.has(String(p.symbole || '').toUpperCase());
      const baseNote = isMonthly ? 'Projection annuelle (mensuel)' : 'Projection annuelle (trimestriel)';

      return {
        date: prev.date || (isMonthly ? '2026-01-31' : '2026-03-31'),
        compte: p.compte || '',
        symbole: p.symbole || '',
        devise: p.devise || 'CAD',
        nbActions: qty,
        dividendeAction: divAct,
        montantBrut: brut,
        impotRetenu: impot,
        impotRetenuCad: impotCad,
        tauxRetenuePct: (useWithholding && isUsd && !isExempt) ? 15 : 0,
        exempteRetenueUs: isUsd && isExempt,
        montantNetRecu: netDev,
        tauxChange: fx,
        montantNetCad: netCad,
        drip: prev.drip || 'Non',
        notes: baseNote + autoTaxNote
      };
    });

    const buckets = new Array(12).fill(0);
    dividendes.forEach(d => {
      const isMonthly = MONTHLY_DIV_SYMBOLS.has(String(d.symbole || '').toUpperCase());
      const annual = Number(d.montantNetCad) || 0;
      if (isMonthly) {
        const part = round2(annual / 12);
        for (let m = 0; m < 11; m++) buckets[m] = round2(buckets[m] + part);
        buckets[11] = round2(buckets[11] + (annual - part * 11));
      } else {
        const part = round2(annual / 4);
        [2, 5, 8].forEach(m => { buckets[m] = round2(buckets[m] + part); });
        buckets[11] = round2(buckets[11] + (annual - part * 3));
      }
    });

    data.dividendes = dividendes;
    data.dividendesMensuels = MONTHS_FR.map((mois, idx) => ({
      mois,
      montantCad: round2(buckets[idx])
    }));
  }

  function recalculatePortfolio(data, opts) {
    const options = Object.assign({ syncDividends: false, applyUsWithholding: true }, opts);
    const fxRate = Number(data.meta && data.meta.usdCadRate) || 1.4341;
    const useWithholding = options.applyUsWithholding !== false;
    const positions = data.positions || [];

    positions.forEach(p => {
      const fx = p.devise === 'USD' ? fxRate : 1.0;
      const qty = Number(p.quantite) || 0;
      const coutMoyen = Number(p.coutMoyen) || 0;
      const cours = Number(p.coursActuel) || 0;
      const divAct = Number(p.dividendeAnnuelAction) || 0;
      const isUsd = p.devise === 'USD';
      const isExempt = isUsWithholdingExemptAccount(p.compte);

      if (!Number.isFinite(Number(p.coutTotalCad)) || Number(p.coutTotalCad) <= 0) {
        p.coutTotalCad = round2(qty * coutMoyen * fx);
      } else {
        p.coutTotalCad = round2(p.coutTotalCad);
      }

      p.valeurDevise = round2(qty * cours);
      p.valeurCad = round2(p.valeurDevise * fx);
      p.gainLatentCad = round2(p.valeurCad - p.coutTotalCad);
      p.gainLatentPct = p.coutTotalCad > 0 ? round2((p.gainLatentCad / p.coutTotalCad) * 100) : 0;
      p.rendementDividendePct = cours > 0 ? round2((divAct / cours) * 100) : 0;

      p.revenuAnnuelBrutCad = round2(qty * divAct * fx);
      p.retenueUsPct = (useWithholding && isUsd && !isExempt) ? 15 : 0;
      p.exempteRetenueUs = isUsd && isExempt;
      p.retenueUsCad = p.retenueUsPct > 0 ? round2(p.revenuAnnuelBrutCad * US_WITHHOLDING_RATE) : 0;
      p.revenuAnnuelEstimeCad = round2(Math.max(0, p.revenuAnnuelBrutCad - p.retenueUsCad));

      // Yield on Cost (YoC) : rendement des dividendes calculé sur le coût investi réel (CAD)
      p.yieldOnCostBrutPct = p.coutTotalCad > 0 ? round2((p.revenuAnnuelBrutCad / p.coutTotalCad) * 100) : 0;
      p.yieldOnCostPct = p.coutTotalCad > 0 ? round2((p.revenuAnnuelEstimeCad / p.coutTotalCad) * 100) : 0;

      if (options.syncDividends) {
        p.dividendesRecusCad = p.revenuAnnuelEstimeCad;
      }
      p.rendementTotalCad = round2(p.gainLatentCad + (Number(p.dividendesRecusCad) || 0));
    });

    const totalVal = positions.reduce((s, p) => s + (Number(p.valeurCad) || 0), 0);
    positions.forEach(p => {
      p.poidsPct = totalVal > 0 ? round2((p.valeurCad / totalVal) * 100) : 0;
    });

    if (options.syncDividends) {
      rebuildProjectedDividends(data, useWithholding);
    }

    data.meta.applyUsWithholding = useWithholding;
    syncSymbolsWithPositions(data);
    return data;
  }

  function rebuildChartsFromMarket(data, market) {
    if (!market || !market.tickers) return;
    const positions = data.positions || [];

    // Agrège par symbole unique pour les courbes (évite 2 courbes identiques si même titre dans CELI + REER)
    // Aucune limite sur le nombre de titres affichés
    const uniqueBySym = [];
    const seenSym = new Set();
    positions.forEach(p => {
      if (p && p.symbole && !seenSym.has(p.symbole)) {
        seenSym.add(p.symbole);
        uniqueBySym.push(p);
      }
    });

    const allDatesSet = new Set();
    let maxYear = null;
    uniqueBySym.forEach(p => {
      const t = market.tickers[toYahooSymbol(p.symbole)];
      if (t && Array.isArray(t.history) && t.history.length > 0) {
        const yr = String(t.history[t.history.length - 1].date || '').slice(0, 4);
        if (yr && (!maxYear || yr > maxYear)) maxYear = yr;
      }
    });
    const ytdStart = (maxYear || '2026') + '-01-01';

    const priceMaps = new Map();
    uniqueBySym.forEach(p => {
      const t = market.tickers[toYahooSymbol(p.symbole)];
      if (!t || !Array.isArray(t.history)) return;
      const map = new Map();
      t.history.forEach(h => {
        if (h && h.date && Number.isFinite(Number(h.close))) {
          map.set(h.date, Number(h.close));
          if (h.date >= ytdStart) allDatesSet.add(h.date);
        }
      });
      priceMaps.set(p.symbole, map);
    });

    const dates = Array.from(allDatesSet).sort();
    if (dates.length === 0) return;

    const buyDates = new Map();
    (data.transactions || []).forEach(tx => {
      if (String(tx.type || '').toLowerCase().includes('achat') && tx.symbole && tx.date) {
        const prev = buyDates.get(tx.symbole);
        if (!prev || tx.date < prev) buyDates.set(tx.symbole, tx.date);
      }
    });

    const perfSeries = [];
    const ytdSeries = [];

    uniqueBySym.forEach((p, i) => {
      const symShort = String(p.symbole || '').replace(/^.*:/, '');
      const color = SERIES_PALETTE[i % SERIES_PALETTE.length];
      const map = priceMaps.get(p.symbole) || new Map();
      const buyDate = buyDates.get(p.symbole) || dates[0];
      const costAvg = Number(p.coutMoyen) || 0;

      let lastClose = null;
      let ytdBase = null;
      const pData = [];
      const yData = [];

      if (map.size > 0) {
        dates.forEach(d => {
          if (map.has(d)) lastClose = map.get(d);
          if (lastClose !== null && ytdBase === null) ytdBase = lastClose;

          if (d >= buyDate && lastClose !== null && costAvg > 0) {
            pData.push(round2(((lastClose / costAvg) - 1) * 100));
          } else {
            pData.push(null);
          }

          if (lastClose !== null && ytdBase !== null && ytdBase > 0) {
            yData.push(round2(((lastClose / ytdBase) - 1) * 100));
          } else {
            yData.push(null);
          }
        });
        // Si la date d'achat est postérieure à la dernière séance disponible, affiche le point courant
        if (pData.every(v => v === null) && Number(p.coursActuel) > 0 && costAvg > 0) {
          pData[pData.length - 1] = round2(((Number(p.coursActuel) / costAvg) - 1) * 100);
        }
      } else {
        // Titre pas encore présent dans data/market-data.json : point unique à la dernière valeur connue
        const curPerf = (Number(p.coursActuel) > 0 && costAvg > 0)
          ? round2(((Number(p.coursActuel) / costAvg) - 1) * 100)
          : 0;
        dates.forEach(() => {
          pData.push(null);
          yData.push(null);
        });
        pData[pData.length - 1] = curPerf;
        yData[yData.length - 1] = 0;
      }

      perfSeries.push({
        symbol: symShort,
        label: p.symbole,
        color,
        data: pData,
        hidden: false,
        noHistory: map.size === 0
      });
      ytdSeries.push({
        symbol: symShort,
        label: p.symbole,
        color,
        data: yData,
        hidden: false,
        noHistory: map.size === 0
      });
    });

    data.performanceReelle = { dates, series: perfSeries };
    data.comparaisonYtd = { dates, series: ytdSeries };
  }

  function applyMarketData(data, market, opts) {
    if (!market || typeof market !== 'object' || !market.tickers) return false;

    if (Number.isFinite(Number(market.usdCad)) && Number(market.usdCad) > 0.5) {
      data.meta.usdCadRate = Number(market.usdCad);
    }

    const positions = data.positions || [];
    let matchedCount = 0;

    positions.forEach(p => {
      const ySym = toYahooSymbol(p.symbole);
      const t = market.tickers[ySym];
      if (!t) return;
      matchedCount++;

      if (Number.isFinite(Number(t.price)) && Number(t.price) > 0) {
        p.coursActuel = Number(t.price);
      }
      if (Number.isFinite(Number(t.annualDividend)) && Number(t.annualDividend) > 0) {
        p.dividendeAnnuelAction = Number(t.annualDividend);
      }
      if (Array.isArray(t.history) && t.history.length >= 2) {
        const last = Number(t.history[t.history.length - 1].close);
        const prev = Number(t.history[t.history.length - 2].close);
        if (prev > 0 && Number.isFinite(last)) {
          p.variationJourPct = round2(((last - prev) / prev) * 100);
        }
      }
    });

    if (matchedCount === 0) return false;

    recalculatePortfolio(data, Object.assign({ syncDividends: true }, opts));
    rebuildChartsFromMarket(data, market);

    if (market.updatedAt) {
      data.meta.lastUpdated = market.updatedAt;
    }
    data.meta.mode = 'live';
    data.meta.sourceLabel = 'Cours Yahoo Finance synchronisés (data/market-data.json)';
    return true;
  }

  // En mode hors ligne, adapte aussi les séries affichées aux positions actives issues des transactions (sans limite)
  function syncOfflineSeriesWithPositions(data) {
    const positions = data.positions || [];
    const uniqueBySym = [];
    const seenSym = new Set();
    positions.forEach(p => {
      if (p && p.symbole && !seenSym.has(p.symbole)) {
        seenSym.add(p.symbole);
        uniqueBySym.push(p);
      }
    });
    const heldSyms = new Set(uniqueBySym.map(p => p.symbole));

    ['performanceReelle', 'comparaisonYtd'].forEach(key => {
      const obj = data[key];
      if (!obj || !Array.isArray(obj.series) || !Array.isArray(obj.dates) || obj.dates.length === 0) return;

      const kept = [];
      const present = new Set();
      let colorCursor = 0;

      obj.series.forEach(s => {
        if (String(s.symbol || '').startsWith('SLOT')) return;
        if (heldSyms.has(s.label)) {
          kept.push(Object.assign({}, s, {
            hidden: false,
            color: s.color || SERIES_PALETTE[colorCursor % SERIES_PALETTE.length]
          }));
          present.add(s.label);
          colorCursor++;
        }
      });

      // Ajoute dynamiquement tout nouveau symbole absent de demo-data.js (sans plafond)
      uniqueBySym.forEach(p => {
        if (present.has(p.symbole)) return;
        const symShort = String(p.symbole || '').replace(/^.*:/, '');
        const arr = obj.dates.map(() => null);
        const curPct = (key === 'performanceReelle' && Number(p.coursActuel) > 0 && Number(p.coutMoyen) > 0)
          ? round2(((Number(p.coursActuel) / Number(p.coutMoyen)) - 1) * 100)
          : 0;
        arr[arr.length - 1] = curPct;

        kept.push({
          symbol: symShort,
          label: p.symbole,
          color: SERIES_PALETTE[colorCursor % SERIES_PALETTE.length],
          data: arr,
          hidden: false,
          noHistory: true
        });
        colorCursor++;
      });

      obj.series = kept;
    });
  }

  function cloneDemo() {
    return JSON.parse(JSON.stringify(window.PORTFOLIO_DEMO_DATA));
  }

  async function fetchWithTimeout(url, timeoutMs = 10000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.text();
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------- Chargement global ----------
  async function loadPortfolioData() {
    const settings = getSettings();
    const data = cloneDemo();
    mergeCustomSymbolsIntoData(data);
    let market = null;
    let marketApplied = false;

    // 0. Chargement silencieux de data/market-data.json (Yahoo Finance / GitHub Actions)
    try {
      const mdText = await fetchWithTimeout('data/market-data.json', 6000);
      market = JSON.parse(mdText);
      if (market && Number.isFinite(Number(market.usdCad)) && Number(market.usdCad) > 0.5) {
        data.meta.usdCadRate = Number(market.usdCad);
      }
    } catch (_) {
      market = null;
    }

    // 0b. Si l'utilisateur a modifié ses transactions localement, elles deviennent la source de vérité !
    const useWithholding = settings.applyUsWithholding !== false;
    const customTxs = getCustomTransactions();
    const hasCustomTxs = Array.isArray(customTxs);
    if (hasCustomTxs) {
      data.transactions = customTxs.map(t => normalizeTransaction(t, data.meta.usdCadRate));
      rebuildPositionsFromTransactions(data, market);
      if (market) {
        marketApplied = applyMarketData(data, market, { applyUsWithholding: useWithholding });
      }
      if (marketApplied) {
        data.meta.sourceLabel = 'Transactions locales (' + data.transactions.length + ') + cours Yahoo Finance';
      } else {
        // Aucun titre détenu dans market-data.json : recalcul avec les valeurs locales
        recalculatePortfolio(data, { syncDividends: true, applyUsWithholding: useWithholding });
        syncOfflineSeriesWithPositions(data);
        data.meta.mode = 'live';
        data.meta.sourceLabel = 'Transactions locales synchronisées (' + data.transactions.length + ')';
        data.meta.lastUpdated = new Date().toISOString();
      }
      data.meta.customTransactionsActive = true;
    } else if (market) {
      marketApplied = applyMarketData(data, market, { applyUsWithholding: useWithholding });
    } else {
      recalculatePortfolio(data, { syncDividends: true, applyUsWithholding: useWithholding });
      syncOfflineSeriesWithPositions(data);
    }

    // 1. Apps Script Web App JSON (prioritaire si configuré et pas de surcharge locale)
    if (settings.appsScriptJsonUrl) {
      try {
        const text = await fetchWithTimeout(settings.appsScriptJsonUrl);
        const payload = JSON.parse(text);
        if (payload && typeof payload === 'object') {
          if (payload.meta) Object.assign(data.meta, payload.meta);
          if (!hasCustomTxs) {
            if (Array.isArray(payload.positions) && payload.positions.length) data.positions = payload.positions;
            if (Array.isArray(payload.transactions) && payload.transactions.length) data.transactions = payload.transactions;
          }
          if (Array.isArray(payload.dividendes) && payload.dividendes.length) data.dividendes = payload.dividendes;
          if (Array.isArray(payload.dividendesMensuels) && payload.dividendesMensuels.length) data.dividendesMensuels = payload.dividendesMensuels;
          if (Array.isArray(payload.symboles) && payload.symboles.length) data.symboles = payload.symboles;
          if (!hasCustomTxs && payload.performanceReelle) data.performanceReelle = payload.performanceReelle;
          if (!hasCustomTxs && payload.comparaisonYtd) data.comparaisonYtd = payload.comparaisonYtd;
          recalculatePortfolio(data, { syncDividends: false, applyUsWithholding: useWithholding });
          data.meta.mode = 'live';
          data.meta.sourceLabel = 'Synchronisé en direct (Apps Script JSON)' + (hasCustomTxs ? ' + transactions locales' : '');
          data.meta.lastUpdated = new Date().toISOString();
          return data;
        }
      } catch (err) {
        data.meta.mode = 'error';
        data.meta.sourceLabel = 'Erreur Apps Script JSON — repli sur ' + (hasCustomTxs ? 'transactions locales' : (marketApplied ? 'Yahoo Finance' : 'mode démo')) + ' (' + err.message + ')';
        return data;
      }
    }

    // 2. Google Sheets CSV publié (dividendes + taux USD/CAD recalculé sur positions)
    if (settings.dividendsCsvUrl) {
      try {
        const csv = await fetchWithTimeout(settings.dividendsCsvUrl);
        const parsed = parseDividendsCsv(csv, settings.fallbackUsdCadRate);
        data.dividendes = parsed.dividendes;
        data.dividendesMensuels = parsed.dividendesMensuels;
        data.meta.usdCadRate = parsed.usdCadRate;
        recalculatePortfolio(data, { syncDividends: false, applyUsWithholding: useWithholding });
        data.meta.mode = 'live';
        data.meta.sourceLabel = 'Dividendes Google Sheets CSV' + (hasCustomTxs ? ' + transactions locales' : (marketApplied ? ' + cours Yahoo Finance' : ''));
        data.meta.lastUpdated = new Date().toISOString();
        return data;
      } catch (err) {
        data.meta.mode = 'error';
        data.meta.sourceLabel = 'Erreur CSV Google Sheets — repli sur ' + (hasCustomTxs ? 'transactions locales' : (marketApplied ? 'Yahoo Finance' : 'mode démo')) + ' (' + err.message + ')';
        return data;
      }
    }

    // 3. Transactions locales / Yahoo Finance JSON / repli démo hors ligne
    if (hasCustomTxs || marketApplied) {
      return data;
    }

    data.meta.mode = 'demo';
    data.meta.sourceLabel = 'Mode démonstration hors ligne (aucune donnée en direct chargée)';
    return data;
  }

  // ---------- Agrégation annuelle des dividendes (Historique + Projection) ----------
  function computeAnnualDividendsByYear(data) {
    const fxRate = Number(data.meta && data.meta.usdCadRate) || 1.4341;
    const byYear = {};
    const divTxs = (data.transactions || []).filter(t => String(t.type || '').toLowerCase().includes('div'));

    divTxs.forEach(t => {
      const yr = String(t.date || '').slice(0, 4);
      if (!/^\d{4}$/.test(yr)) return;
      const netCad = Number(t.montantNetCad) || (Number(t.montantNetDevise) || 0) * (t.devise === 'USD' ? (Number(t.tauxChange) || fxRate) : 1);
      if (!byYear[yr]) byYear[yr] = { recuCad: 0, projeteNetCad: 0, retenueUsCad: 0 };
      byYear[yr].recuCad = round2(byYear[yr].recuCad + netCad);
    });

    const summary = computeSummary(data);
    const currentYear = String(new Date().getFullYear());
    const years = Object.keys(byYear).sort();

    const rows = years.map(y => ({
      label: y,
      recuCad: byYear[y].recuCad,
      projeteNetCad: 0,
      retenueUsCad: 0
    }));

    const projLabel = byYear[currentYear] ? (String(Number(currentYear) + 1) + ' (proj.)') : (currentYear + ' (proj.)');
    rows.push({
      label: projLabel,
      recuCad: 0,
      projeteNetCad: summary.annualDividendsCad,
      retenueUsCad: summary.annualUsWithholdingCad
    });

    return rows;
  }

  // ---------- Calculs synthétiques KPI ----------
  function computeSummary(data) {
    const positions = data.positions || [];
    const fxRate = Number(data.meta && data.meta.usdCadRate) || 1.4341;
    const totalMarketCad = round2(positions.reduce((s, p) => s + (Number(p.valeurCad) || 0), 0) + (Number(data.meta.cashCad) || 0));
    const totalCostCad = round2(positions.reduce((s, p) => s + (Number(p.coutTotalCad) || 0), 0));
    const unrealizedCad = round2(totalMarketCad - totalCostCad - (Number(data.meta.cashCad) || 0));
    const unrealizedPct = totalCostCad > 0 ? (unrealizedCad / totalCostCad) * 100 : 0;

    const annualDividendsCad = round2(
      (data.dividendesMensuels || []).reduce((s, m) => s + (Number(m.montantCad) || 0), 0)
      || (data.dividendes || []).reduce((s, d) => s + (Number(d.montantNetCad) || 0), 0)
    );
    const annualUsWithholdingCad = round2(
      (data.dividendes || []).reduce((s, d) => {
        if (Number.isFinite(Number(d.impotRetenuCad))) return s + (Number(d.impotRetenuCad) || 0);
        const fx = d.devise === 'USD' ? (Number(d.tauxChange) || fxRate) : 1.0;
        return s + ((Number(d.impotRetenu) || 0) * fx);
      }, 0)
    );
    const annualDividendsGrossCad = round2(annualDividendsCad + annualUsWithholdingCad);

    const totalReturnCad = round2(unrealizedCad + (Number(data.meta.realizedGainCad) || 0) + annualDividendsCad);
    const totalReturnPct = totalCostCad > 0 ? (totalReturnCad / totalCostCad) * 100 : 0;
    const divYieldPct = totalMarketCad > 0 ? (annualDividendsCad / totalMarketCad) * 100 : 0;
    const yieldOnCostPct = totalCostCad > 0 ? (annualDividendsCad / totalCostCad) * 100 : 0;
    const yieldOnCostGrossPct = totalCostCad > 0 ? (annualDividendsGrossCad / totalCostCad) * 100 : 0;

    const byAccount = {};
    positions.forEach(p => {
      const k = p.compte || 'Autre';
      byAccount[k] = round2((byAccount[k] || 0) + (Number(p.valeurCad) || 0));
    });
    if ((Number(data.meta.cashCad) || 0) > 0) {
      byAccount['Encaisse (CAD)'] = round2(data.meta.cashCad);
    }

    return {
      totalMarketCad,
      totalCostCad,
      unrealizedCad,
      unrealizedPct,
      annualDividendsCad,
      annualDividendsGrossCad,
      annualUsWithholdingCad,
      totalReturnCad,
      totalReturnPct,
      divYieldPct,
      yieldOnCostPct,
      yieldOnCostGrossPct,
      byAccount
    };
  }

  // ---------- Sauvegarde complète & rappel automatique ----------
  function buildFullBackup(transactionsOverride) {
    const txs = Array.isArray(transactionsOverride)
      ? transactionsOverride
      : (getCustomTransactions() || []);
    return {
      format: 'portefeuille-pro-backup-v1',
      version: 1,
      exportedAt: new Date().toISOString(),
      transactions: txs,
      symboles: getCustomSymbols() || [],
      settings: getSettings()
    };
  }

  function restoreFullBackup(parsed, fallbackFx) {
    const fxDefault = Number(fallbackFx) || 1.4341;
    // Rétrocompatible avec les anciens fichiers JSON (tableau simple de transactions)
    if (Array.isArray(parsed)) {
      return {
        type: 'transactions',
        transactions: parsed.map(t => normalizeTransaction(t, fxDefault)),
        symbolesCount: 0,
        settingsRestored: false
      };
    }

    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.transactions)) {
      throw new Error('Format JSON invalide (attendu : sauvegarde complète Portefeuille Pro ou tableau de transactions).');
    }

    const txs = parsed.transactions.map(t => normalizeTransaction(t, fxDefault));
    let symbolesCount = 0;
    if (Array.isArray(parsed.symboles)) {
      saveCustomSymbols(parsed.symboles);
      symbolesCount = parsed.symboles.length;
    }

    let settingsRestored = false;
    if (parsed.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings)) {
      const allowedKeys = [
        'appsScriptJsonUrl', 'dividendsCsvUrl', 'positionsCsvUrl',
        'transactionsCsvUrl', 'performanceCsvUrl', 'ytdCsvUrl',
        'symbolsCsvUrl', 'autoRefreshMinutes', 'applyUsWithholding', 'fallbackUsdCadRate'
      ];
      const clean = {};
      allowedKeys.forEach(k => {
        if (parsed.settings[k] !== undefined) clean[k] = parsed.settings[k];
      });
      if (Object.keys(clean).length > 0) {
        saveSettings(clean);
        settingsRestored = true;
      }
    }

    return {
      type: 'full',
      transactions: txs,
      symbolesCount,
      settingsRestored
    };
  }

  function markBackupDone(type, count) {
    const meta = {
      at: new Date().toISOString(),
      type: type || 'full',
      count: Number(count) || 0
    };
    try {
      localStorage.setItem(BACKUP_META_KEY, JSON.stringify(meta));
    } catch (_) {}
    return meta;
  }

  function getLastBackupInfo() {
    let raw = null;
    try {
      raw = JSON.parse(localStorage.getItem(BACKUP_META_KEY) || 'null');
    } catch (_) {
      raw = null;
    }
    const hasCustomTxs = Array.isArray(getCustomTransactions());
    if (!raw || !raw.at) {
      return {
        hasBackup: false,
        at: null,
        type: null,
        count: 0,
        daysSince: null,
        isOverdue: true,
        needsReminder: hasCustomTxs,
        reminderDays: BACKUP_REMINDER_DAYS
      };
    }
    const dt = new Date(raw.at);
    const ms = isNaN(dt.getTime()) ? Infinity : (Date.now() - dt.getTime());
    const daysSince = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 86400000)) : null;
    const isOverdue = daysSince === null || daysSince >= BACKUP_REMINDER_DAYS;
    return {
      hasBackup: true,
      at: raw.at,
      type: raw.type || 'full',
      count: Number(raw.count) || 0,
      daysSince,
      isOverdue,
      needsReminder: isOverdue,
      reminderDays: BACKUP_REMINDER_DAYS
    };
  }

  function renderBackupReminder(elId, opts) {
    const el = document.getElementById(elId);
    if (!el) return;
    const options = Object.assign({ onlyIfNeeded: false, showLink: false }, opts);
    const info = getLastBackupInfo();

    if (options.onlyIfNeeded && !info.needsReminder) {
      el.innerHTML = '';
      el.style.display = 'none';
      return;
    }

    el.style.display = '';
    const linkHtml = options.showLink
      ? ' <a href="transactions.html" style="font-weight:700;margin-left:10px;white-space:nowrap;">Faire une sauvegarde →</a>'
      : '';

    if (!info.hasBackup) {
      el.innerHTML =
        '<div class="callout warn" style="margin:10px 0 0;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">' +
        '<span><strong>⚠ Rappel sauvegarde :</strong> Aucune sauvegarde effectuée sur ce navigateur. Cliquez sur <strong>Sauvegarde complète</strong> pour protéger vos données.</span>' +
        linkHtml + '</div>';
      return;
    }

    const typeLabel = info.type === 'full' ? 'complète' : 'transactions';
    const dateStr = new Date(info.at).toLocaleString('fr-CA');
    const ageLabel = info.daysSince === 0
      ? "aujourd'hui"
      : (info.daysSince === 1 ? 'il y a 1 jour' : 'il y a ' + info.daysSince + ' jours');

    if (info.isOverdue) {
      el.innerHTML =
        '<div class="callout warn" style="margin:10px 0 0;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">' +
        '<span><strong>⚠ Rappel sauvegarde :</strong> Dernière sauvegarde ' + typeLabel + ' <strong>' + ageLabel + '</strong> (' + escapeHtml(dateStr) + '). Pensez à enregistrer une nouvelle copie sur votre PC / OneDrive / Google Drive.</span>' +
        linkHtml + '</div>';
    } else {
      el.innerHTML =
        '<div class="callout ok" style="margin:10px 0 0;padding:10px 14px;font-size:0.86rem;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">' +
        '<span><strong>✓ Sauvegarde à jour :</strong> dernière copie ' + typeLabel + ' (' + info.count + ' transaction(s)) enregistrée <strong>' + ageLabel + '</strong> · ' + escapeHtml(dateStr) + '.</span>' +
        '<span style="color:#9CA3AF;font-size:0.8rem;">Rappel auto tous les ' + info.reminderDays + ' jours</span></div>';
    }
  }

  // ---------- Bandeau d'état ----------
  function renderSyncBanner(elId, meta) {
    const el = document.getElementById(elId);
    if (!el || !meta) return;
    el.classList.remove('live', 'error');
    if (meta.mode === 'live') el.classList.add('live');
    if (meta.mode === 'error') el.classList.add('error');
    const ts = meta.lastUpdated ? new Date(meta.lastUpdated).toLocaleString('fr-CA') : '';
    const fx = Number.isFinite(Number(meta.usdCadRate)) ? fmtRate(meta.usdCadRate, 4) : '';
    el.innerHTML =
      '<div><span class="status-dot"></span><strong>' + escapeHtml(meta.sourceLabel) + '</strong>' +
      (fx ? ' <span style="color:#D1D5DB;margin-left:8px;">· USD/CAD : ' + escapeHtml(fx) + '</span>' : '') +
      (ts ? ' <span style="color:#9CA3AF;margin-left:8px;">· ' + escapeHtml(ts) + '</span>' : '') +
      '</div>' +
      '<div><a href="transactions.html" style="font-weight:700;margin-right:14px;">Modifier les transactions →</a>' +
      '<a href="dividendes.html" style="font-weight:700;">Synchro →</a></div>';
  }

  function escapeHtml(str) {
    return String(str === null || str === undefined ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ---------- Menu mobile ----------
  function initNav() {
    const btn = document.querySelector('.nav-toggle');
    const links = document.querySelector('.nav-links');
    if (btn && links) {
      btn.addEventListener('click', () => links.classList.toggle('open'));
    }
  }

  // ---------- Defaults Chart.js thème sombre ----------
  function applyChartTheme() {
    if (typeof Chart === 'undefined') return;
    Chart.defaults.color = '#E5E7EB';
    Chart.defaults.borderColor = 'rgba(75, 85, 99, 0.35)';
    Chart.defaults.font.family = "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    Chart.defaults.font.weight = '600';
    Chart.defaults.plugins.legend.labels.color = '#FFFFFF';
    Chart.defaults.plugins.tooltip.backgroundColor = '#0F172A';
    Chart.defaults.plugins.tooltip.titleColor = '#FFFFFF';
    Chart.defaults.plugins.tooltip.bodyColor = '#E5E7EB';
    Chart.defaults.plugins.tooltip.borderColor = '#374151';
    Chart.defaults.plugins.tooltip.borderWidth = 1;
  }

  document.addEventListener('DOMContentLoaded', initNav);

  window.PortfolioSync = {
    MONTHS_FR,
    SERIES_PALETTE,
    US_WITHHOLDING_RATE,
    isUsWithholdingExemptAccount,
    DEFAULT_ACCOUNTS,
    DEFAULT_TX_TYPES,
    DEFAULT_CURRENCIES,
    DEFAULT_EXCHANGES,
    DEFAULT_SECTORS,
    toYahooSymbol,
    guessCurrencyFromSymbol,
    normalizeTransaction,
    getCustomTransactions,
    saveCustomTransactions,
    resetCustomTransactions,
    getCustomSymbols,
    saveCustomSymbols,
    resetCustomSymbols,
    BACKUP_REMINDER_DAYS,
    buildFullBackup,
    restoreFullBackup,
    markBackupDone,
    getLastBackupInfo,
    renderBackupReminder,
    fmtCAD,
    fmtUSD,
    fmtPct,
    fmtNum,
    fmtRate,
    parseCSV,
    parseFrNumber,
    getSettings,
    saveSettings,
    resetSettings,
    loadPortfolioData,
    computeSummary,
    computeAnnualDividendsByYear,
    renderSyncBanner,
    escapeHtml,
    applyChartTheme
  };
})();
