/**
 * Configuration locale — Suivi de Portefeuille Boursier (Modèle Pro)
 * IMPORTANT (confidentialité) : Ce fichier est exclu par .gitignore.
 * Ne publiez jamais vos URL privées ni vos chiffres réels sur un dépôt GitHub public.
 *
 * Vous pouvez renseigner vos URL ici OU directement depuis l'interface de dividendes.html
 * (qui les mémorise uniquement dans le localStorage de votre navigateur).
 */
window.PORTFOLIO_CONFIG = {
  // Option A — Endpoint Google Apps Script Web App JSON (recommandé pour tout synchroniser)
  // Exemple : "https://script.google.com/macros/s/VOTRE_ID/exec"
  appsScriptJsonUrl: "",

  // Option B — URL CSV publiées de Google Sheets (Fichier > Partager > Publier sur le Web > CSV)
  // Renseignez au minimum dividendsCsvUrl pour le module dividendes.html en temps réel.
  dividendsCsvUrl: "",
  positionsCsvUrl: "",
  transactionsCsvUrl: "",
  performanceCsvUrl: "",
  ytdCsvUrl: "",
  symbolsCsvUrl: "",

  // Intervalle d'actualisation automatique par défaut en minutes (0 = désactivé)
  // Valeurs suggérées : 0, 1, 5, 15, 30, 60
  autoRefreshMinutes: 0,

  // Taux USD/CAD de secours si Google Sheets n'en fournit pas
  fallbackUsdCadRate: 1.4341
};
