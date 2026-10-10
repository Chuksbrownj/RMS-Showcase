const fs = require('fs');
const file = 'frontend/js/screens/dashboard.js';
let content = fs.readFileSync(file, 'utf8');

const tabHtml = `      <button class="dash-tab-btn \${activeDashTab === 'zreports' ? 'dash-tab-btn--active' : ''}" data-dash-tab="zreports">
        <span class="material-symbols-outlined" style="font-size:18px;">receipt_long</span> Shift Audits (Z-Reports)
      </button>`;

content = content.replace(
  /<button class="dash-tab-btn \${activeDashTab === 'audit' \? 'dash-tab-btn--active' : ''}" data-dash-tab="audit">/g,
  `${tabHtml}\n      <button class="dash-tab-btn \${activeDashTab === 'audit' ? 'dash-tab-btn--active' : ''}" data-dash-tab="audit">`
);

const renderLogic = `    } else if (activeDashTab === 'zreports') {
      renderZReportsTab(contentArea);
    } else if (activeDashTab === 'audit') {`;

content = content.replace(
  /    } else if \(activeDashTab === 'audit'\) {/g,
  renderLogic
);

// We need to inject renderZReportsTab function
const renderZReportsTabFunc = `

/* ──────────────────────────────────────────────────────────────────────────
   TAB: Z-REPORTS
   ────────────────────────────────────────────────────────────────────────── */
async function renderZReportsTab(container) {
  container.innerHTML = \`<div style="padding: 24px; text-align: center;"><div class="spinner"></div><p>Loading Shift Audits...</p></div>\`;
  
  try {
    const res = await fetch('/api/v1/audit/z-reports', {
      headers: { 'Authorization': \`Bearer \${safeGetStorage('rms_token')}\` }
    });
    if (!res.ok) throw new Error('Failed to fetch Z-Reports');
    const reports = await res.json();
    
    if (!reports || reports.length === 0) {
      container.innerHTML = \`<div style="padding:48px; text-align:center; color:var(--color-on-surface-variant);"><span class="material-symbols-outlined" style="font-size:48px; margin-bottom:16px;">receipt_long</span><h3 class="text-headline-md">No Shift Audits Found</h3><p>End-of-day Z-Reports will appear here once shifts are closed.</p></div>\`;
      return;
    }
    
    let html = \`
      <div style="padding: 24px;">
        <h2 class="text-headline-md mb-4">Shift Audits (Z-Reports)</h2>
        <table class="data-table">
          <thead>
            <tr>
              <th>Report #</th>
              <th>Shift Date</th>
              <th>Cashier</th>
              <th>Approved By</th>
              <th>Gross Sales</th>
              <th>Net Sales</th>
              <th>Expected Cash</th>
              <th>Actual Cash</th>
              <th>Variance</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
    \`;
    
    reports.forEach(r => {
      const isShort = r.varianceStatus === 'SHORT';
      const isOver = r.varianceStatus === 'OVER';
      const varColor = isShort ? 'var(--color-error)' : isOver ? 'var(--color-warning)' : 'var(--color-success)';
      
      html += \`
        <tr>
          <td>Z-\${r.reportNumber}</td>
          <td>\${new Date(r.closedAt).toLocaleString()}</td>
          <td>\${r.cashierName}</td>
          <td>\${r.managerName}</td>
          <td>\${formatCurrency(r.grossSales)}</td>
          <td>\${formatCurrency(r.netSales)}</td>
          <td>\${formatCurrency(r.expectedCash)}</td>
          <td>\${formatCurrency(r.actualCash)}</td>
          <td style="color:\${varColor}; font-weight:600;">\${r.variance > 0 ? '+' : ''}\${formatCurrency(r.variance)}</td>
          <td><span class="badge" style="background:\${varColor}; color:white;">\${r.varianceStatus}</span></td>
          <td>
            <button class="btn btn-secondary js-reprint-zreport" data-z-id="\${r.id}">
              <span class="material-symbols-outlined" style="font-size:16px;">print</span> Print
            </button>
          </td>
        </tr>
      \`;
    });
    
    html += \`</tbody></table></div>\`;
    container.innerHTML = html;
    
    // Bind reprint events
    container.querySelectorAll('.js-reprint-zreport').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.zId;
        const rep = reports.find(x => x.id === id);
        if (rep) {
          window.printZReport && window.printZReport(rep);
          showToast('Reprinting Z-Report...', 'info');
        }
      });
    });
    
  } catch (err) {
    console.error('Z-Reports fetch error:', err);
    container.innerHTML = \`<div style="padding:24px; color:var(--color-error);">Failed to load Z-Reports.</div>\`;
  }
}
`;

content += renderZReportsTabFunc;

fs.writeFileSync(file, content, 'utf8');
console.log('dashboard.js updated successfully');
