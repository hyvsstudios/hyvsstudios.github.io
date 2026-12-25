// Applies the saved theme before the page paints.
try { const t = localStorage.getItem('keepnotes-theme'); if (t) document.documentElement.dataset.theme = t; } catch (e) {}
try { const p = localStorage.getItem('keepnotes-page'); document.documentElement.dataset.page = p || 'theme'; } catch (e) {}
