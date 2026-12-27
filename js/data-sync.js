/**
 * Moteur partagé : formatage, navigation, synchronisation Google Sheets (JSON / CSV)
 * et gestion sécurisée du repli hors ligne / démonstration.
 */
(function () {
  const STORAGE_KEY = 'portefeuille_pro_sync_settings_v1';

  const MONTHS_FR = [
    'Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin',
    'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'
  ];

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

    // Si la colonne calendrier mensuel P:Q n'est pas présente, agrège à partir des dates
    if (mensuels.length === 0) {
      const buckets = new Array(12).fill(0);
      dividendes.forEach(d => {
        const dt = new Date(d.date + 'T12:00:00');
        if (!isNaN(dt.getTime())) {
          buckets[dt.getMonth()] += d.montantNetCad || 0;
        }
      });
      MONTHS_FR.forEach((m, idx) => {
        mensuels.push({ mois: m, montantCad: Number(buckets[idx].toFixed(2)) });
      });
    }

    return { dividendes, dividendesMensuels: mensuels, usdCadRate: rateFound };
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

  // ---------- Chargement global (Live JSON -> Live CSV -> Fallback Démo) ----------
  async function loadPortfolioData() {
    const settings = getSettings();
    const data = cloneDemo();

    // 1. Apps Script Web App JSON
    if (settings.appsScriptJsonUrl) {
      try {
        const text = await fetchWithTimeout(settings.appsScriptJsonUrl);
        const payload = JSON.parse(text);
        if (payload && typeof payload === 'object') {
          if (payload.meta) Object.assign(data.meta, payload.meta);
          if (Array.isArray(payload.positions) && payload.positions.length) data.positions = payload.positions;
          if (Array.isArray(payload.transactions) && payload.transactions.length) data.transactions = payload.transactions;
          if (Array.isArray(payload.dividendes) && payload.dividendes.length) data.dividendes = payload.dividendes;
          if (Array.isArray(payload.dividendesMensuels) && payload.dividendesMensuels.length) data.dividendesMensuels = payload.dividendesMensuels;
          if (Array.isArray(payload.symboles) && payload.symboles.length) data.symboles = payload.symboles;
          if (payload.performanceReelle) data.performanceReelle = payload.performanceReelle;
          if (payload.comparaisonYtd) data.comparaisonYtd = payload.comparaisonYtd;
          data.meta.mode = 'live';
          data.meta.sourceLabel = 'Synchronisé en direct (Apps Script JSON)';
          data.meta.lastUpdated = new Date().toISOString();
          return data;
        }
      } catch (err) {
        data.meta.mode = 'error';
        data.meta.sourceLabel = 'Erreur Apps Script JSON — repli sur mode démo (' + err.message + ')';
        return data;
      }
    }

    // 2. Google Sheets CSV publié (dividendes en priorité)
    if (settings.dividendsCsvUrl) {
      try {
        const csv = await fetchWithTimeout(settings.dividendsCsvUrl);
        const parsed = parseDividendsCsv(csv, settings.fallbackUsdCadRate);
        data.dividendes = parsed.dividendes;
        data.dividendesMensuels = parsed.dividendesMensuels;
        data.meta.usdCadRate = parsed.usdCadRate;
        data.meta.mode = 'live';
        data.meta.sourceLabel = 'Dividendes synchronisés en direct (Google Sheets CSV)';
        data.meta.lastUpdated = new Date().toISOString();
        return data;
      } catch (err) {
        data.meta.mode = 'error';
        data.meta.sourceLabel = 'Erreur CSV Google Sheets — repli sur mode démo (' + err.message + ')';
        return data;
      }
    }

    // 3. Repli sécurisé hors ligne / démonstration
    data.meta.mode = 'demo';
    data.meta.sourceLabel = 'Mode démonstration hors ligne (aucune URL Google Sheets configurée)';
    return data;
  }

  // ---------- Calculs synthétiques KPI ----------
  function computeSummary(data) {
    const positions = data.positions || [];
    const totalMarketCad = positions.reduce((s, p) => s + (Number(p.valeurCad) || 0), 0) + (Number(data.meta.cashCad) || 0);
    const totalCostCad = positions.reduce((s, p) => s + (Number(p.coutTotalCad) || 0), 0);
    const unrealizedCad = totalMarketCad - totalCostCad - (Number(data.meta.cashCad) || 0);
    const unrealizedPct = totalCostCad > 0 ? (unrealizedCad / totalCostCad) * 100 : 0;
    const annualDividendsCad = (data.dividendesMensuels || []).reduce((s, m) => s + (Number(m.montantCad) || 0), 0)
      || (data.dividendes || []).reduce((s, d) => s + (Number(d.montantNetCad) || 0), 0);
    const totalReturnCad = unrealizedCad + (Number(data.meta.realizedGainCad) || 0) + annualDividendsCad;
    const totalReturnPct = totalCostCad > 0 ? (totalReturnCad / totalCostCad) * 100 : 0;
    const divYieldPct = totalMarketCad > 0 ? (annualDividendsCad / totalMarketCad) * 100 : 0;

    const byAccount = {};
    positions.forEach(p => {
      const k = p.compte || 'Autre';
      byAccount[k] = (byAccount[k] || 0) + (Number(p.valeurCad) || 0);
    });
    if ((Number(data.meta.cashCad) || 0) > 0) {
      byAccount['Encaisse (CAD)'] = Number(data.meta.cashCad);
    }

    return {
      totalMarketCad,
      totalCostCad,
      unrealizedCad,
      unrealizedPct,
      annualDividendsCad,
      totalReturnCad,
      totalReturnPct,
      divYieldPct,
      byAccount
    };
  }

  // ---------- Bandeau d'état ----------
  function renderSyncBanner(elId, meta) {
    const el = document.getElementById(elId);
    if (!el || !meta) return;
    el.classList.remove('live', 'error');
    if (meta.mode === 'live') el.classList.add('live');
    if (meta.mode === 'error') el.classList.add('error');
    const ts = meta.lastUpdated ? new Date(meta.lastUpdated).toLocaleString('fr-CA') : '';
    el.innerHTML =
      '<div><span class="status-dot"></span><strong>' + escapeHtml(meta.sourceLabel) + '</strong>' +
      (ts ? ' <span style="color:#9CA3AF;margin-left:8px;">Dernière lecture : ' + escapeHtml(ts) + '</span>' : '') +
      '</div>' +
      '<div><a href="dividendes.html" style="font-weight:700;">Configurer la synchro →</a></div>';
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
    fmtCAD,
    fmtUSD,
    fmtPct,
    fmtNum,
    parseCSV,
    parseFrNumber,
    getSettings,
    saveSettings,
    resetSettings,
    loadPortfolioData,
    computeSummary,
    renderSyncBanner,
    escapeHtml,
    applyChartTheme
  };
})();
