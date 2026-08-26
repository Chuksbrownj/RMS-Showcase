/**
 * screens/dashboard.js — Managerial Analytics Dashboard
 * Read-only analytics overview.
 */

export function mountDashboard(el) {
  el.innerHTML = renderDashboard();
}

function renderDashboard() {
  return `
  <div style="padding:var(--sp-container-margin);">
    <header style="display:flex;justify-content:space-between;align-items:flex-end;margin-bottom:24px;">
      <div>
        <h2 class="text-headline-xl text-on-surface">Operational Overview</h2>
        <p class="text-body-sm text-on-surface-variant mt-1">Real-time performance metrics for the current shift.</p>
      </div>
      <div style="display:inline-flex;align-items:center;gap:8px;background:var(--color-surface-container-high);border:1px solid var(--color-outline-variant);padding:8px 16px;border-radius:8px;cursor:pointer;">
        <span class="material-symbols-outlined text-primary-container">calendar_today</span>
        <span class="text-label-md text-on-surface">Last 30 Days</span>
        <span class="material-symbols-outlined text-on-surface-variant" style="font-size:14px;margin-left:8px;">expand_more</span>
      </div>
    </header>

    <!-- KPIs -->
    <section class="grid-4 mb-6">
      <!-- Revenue -->
      <div class="stat-card group">
        <div style="position:absolute;top:0;right:0;width:96px;height:96px;background:rgba(255,184,0,0.05);border-bottom-left-radius:99px;margin:-16px -16px 0 0;transition:transform 0.2s;" class="group-hover:scale-110"></div>
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:16px;position:relative;z-index:1;">
          <span class="stat-card__label">Total Revenue</span>
          <span class="material-symbols-outlined text-primary-container" style="background:rgba(255,184,0,0.1);padding:6px;border-radius:6px;">account_balance_wallet</span>
        </div>
        <div style="display:flex;align-items:flex-end;justify-content:space-between;position:relative;z-index:1;">
          <span class="stat-card__value">$54,200</span>
          <div class="stat-card__trend stat-card__trend--up">
            <span class="material-symbols-outlined" style="font-size:14px;font-weight:700;">trending_up</span>
            <span>+12%</span>
          </div>
        </div>
      </div>
      
      <!-- Orders -->
      <div class="stat-card">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:16px;position:relative;z-index:1;">
          <span class="stat-card__label">Total Orders</span>
          <span class="material-symbols-outlined text-on-surface-variant" style="background:var(--color-surface-bright);padding:6px;border-radius:6px;">receipt_long</span>
        </div>
        <div style="display:flex;align-items:flex-end;justify-content:space-between;position:relative;z-index:1;">
          <span class="stat-card__value">1,240</span>
          <div class="stat-card__trend stat-card__trend--up">
            <span class="material-symbols-outlined" style="font-size:14px;font-weight:700;">trending_up</span>
            <span>+5%</span>
          </div>
        </div>
      </div>
      
      <!-- AOV -->
      <div class="stat-card">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:16px;position:relative;z-index:1;">
          <span class="stat-card__label">Avg Order Value</span>
          <span class="material-symbols-outlined text-on-surface-variant" style="background:var(--color-surface-bright);padding:6px;border-radius:6px;">point_of_sale</span>
        </div>
        <div style="display:flex;align-items:flex-end;justify-content:space-between;position:relative;z-index:1;">
          <span class="stat-card__value">$43.70</span>
          <div class="stat-card__trend stat-card__trend--flat">
            <span class="material-symbols-outlined" style="font-size:14px;">horizontal_rule</span>
            <span>0%</span>
          </div>
        </div>
      </div>
      
      <!-- Active Tables -->
      <div class="stat-card group">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:16px;position:relative;z-index:1;">
          <span class="stat-card__label">Active Tables</span>
          <div style="position:relative;">
            <span class="material-symbols-outlined text-primary-container" style="background:rgba(255,184,0,0.1);padding:6px;border-radius:6px;">table_restaurant</span>
            <span style="position:absolute;top:-4px;right:-4px;width:10px;height:10px;background:var(--color-tertiary);border-radius:50%;border:2px solid var(--color-surface-container);animation:pulse 2s infinite;"></span>
          </div>
        </div>
        <div style="display:flex;align-items:flex-end;justify-content:space-between;position:relative;z-index:1;">
          <span class="stat-card__value">32<span style="color:var(--color-on-surface-variant);font-size:18px;">/45</span></span>
          <div class="text-label-md text-primary-container">71% Capacity</div>
        </div>
      </div>
    </section>
    
    <!-- Main Analytics Area (12 Column Grid) -->
    <section class="grid-12">
      <!-- Chart (8 Columns) -->
      <div class="card col-span-8" style="background:#1E1E1E; padding:24px; border-radius:16px; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 10px 30px rgba(0,0,0,0.2);">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:24px;">
          <div>
            <h3 class="text-headline-sm text-on-surface">Revenue vs Expenses</h3>
            <p class="text-body-sm text-on-surface-variant">Last 30 Days trend analysis</p>
          </div>
          <div style="display:flex;gap:16px;">
            <div style="display:flex;align-items:center;gap:8px;"><span style="width:12px;height:12px;border-radius:50%;background:var(--color-primary-container);"></span><span class="text-label-md text-on-surface-variant">Revenue</span></div>
            <div style="display:flex;align-items:center;gap:8px;"><span style="width:12px;height:12px;border-radius:50%;background:var(--color-outline-variant);"></span><span class="text-label-md text-on-surface-variant">Expenses</span></div>
          </div>
        </div>
        
        <div style="flex:1;background:rgba(19,19,19,0.5);border-radius:8px;border:1px solid rgba(81,69,50,0.3);padding:16px 16px 36px;position:relative;min-height:300px;display:flex;align-items:flex-end;background-size:100% 40px;background-image:linear-gradient(to bottom,rgba(81,69,50,0.1) 1px,transparent 1px);overflow:hidden;">
          <!-- Faux Chart SVG -->
          <svg style="position:absolute;inset:0;width:100%;height:calc(100% - 24px);overflow:hidden;padding:16px 48px;" preserveAspectRatio="none" viewBox="0 0 100 100">
            <defs>
              <linearGradient id="revGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="#ffb800" stop-opacity="0.2"/>
                <stop offset="100%" stop-color="#ffb800" stop-opacity="0"/>
              </linearGradient>
            </defs>
            <path d="M 0,80 Q 10,75 20,82 T 40,78 T 60,85 T 80,75 T 100,79" fill="none" stroke="#514532" stroke-width="1.5" stroke-dasharray="4 2"/>
            <path d="M 0,60 Q 15,50 25,35 T 50,45 T 75,20 T 100,10" fill="none" stroke="#ffb800" stroke-width="2.5" style="filter:drop-shadow(0 0 8px rgba(255,184,0,0.5));"/>
            <path d="M 0,60 Q 15,50 25,35 T 50,45 T 75,20 T 100,10 L 100,100 L 0,100 Z" fill="url(#revGrad)"/>
            <circle cx="25" cy="35" r="2" fill="#131313" stroke="#ffb800" stroke-width="1.5"/>
            <circle cx="50" cy="45" r="2" fill="#131313" stroke="#ffb800" stroke-width="1.5"/>
            <circle cx="75" cy="20" r="2" fill="#131313" stroke="#ffb800" stroke-width="1.5"/>
            <line x1="75" y1="20" x2="75" y2="100" stroke="#ffb800" stroke-width="1" stroke-dasharray="2 2" opacity="0.5"/>
          </svg>
          
          <div style="position:absolute;left:16px;top:16px;bottom:36px;display:flex;flex-direction:column;justify-content:space-between;color:var(--color-outline-variant);" class="text-label-md">
            <span>$3k</span><span>$2k</span><span>$1k</span><span>$0</span>
          </div>
          <div style="position:absolute;left:48px;right:16px;bottom:8px;display:flex;justify-content:space-between;color:var(--color-outline-variant);" class="text-label-md">
            <span>1st</span><span>8th</span><span>15th</span><span>22nd</span><span>30th</span>
          </div>
        </div>
      </div>
      
      <!-- Right Side Panels (4 Columns) -->
      <div class="col-span-4" style="display:flex;flex-direction:column;gap:24px;">
        <!-- Top Items -->
        <div class="card" style="background:#1E1E1E;border-radius:16px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 10px 30px rgba(0,0,0,0.2);">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
            <h3 class="text-headline-sm text-on-surface">Top Selling Items</h3>
            <span class="material-symbols-outlined text-on-surface-variant cursor-pointer" onmouseover="this.style.color='var(--color-primary-container)'" onmouseout="this.style.color=''">more_horiz</span>
          </div>
          <div style="display:flex;flex-direction:column;gap:16px;">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <div style="display:flex;align-items:center;gap:12px;">
                <img src="https://lh3.googleusercontent.com/aida-public/AB6AXuCGOz9LP8hn595QIAZGmsBOv-Ot1EoH3UNtPofKGnP8uAY2WmtJ-WoHsJaJjbe0B6Te4PYvhmq7INvRJorWL8SbKMEYfoXTRIf_8zTa3iYZoROEDSoiHZzt2uv64bUP1KNIHDAGhA_VvL6XLhv2NVXQb1F9MA5zcHkPNkLowtLJWRZdRBwl8sVf0YUFZ_xKv9nL2CinDxZib7PJ4E79TTz_lNdgTaoqnWMZa7klNSU4sNiNcU3yStZggA" style="width:48px;height:48px;border-radius:4px;object-fit:cover;border:1px solid rgba(81,69,50,0.5);">
                <div><div class="text-body-md" style="font-weight:600;">Dry-Aged Tomahawk</div><div class="text-label-md text-on-surface-variant">142 Qty</div></div>
              </div>
              <div class="text-price text-primary-container" style="font-size:16px;">$12,496</div>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <div style="display:flex;align-items:center;gap:12px;">
                <img src="https://lh3.googleusercontent.com/aida-public/AB6AXuCw7lq7O044v7CwARgEATF9rmyPZJRQ2hYpqyAeFZ8T95HiKKa8goZ3G6r0PhqJhpbYc_031pskaRoz89ybt3LP1sgmwU4j5LWK5SjS73LPN0HovzcbpPdcb02ImdYUWak6C5U3_28KToNg81CCbu_rcGPHmnSd_OArB4V6jnWqzL9kPmOoy2Arud-r6b-lNcxj3Y7EIUKYrXnXAbNAVekRrVSKYJqh-wublWc1o0iO8vqOBBPbBQkxkA" style="width:48px;height:48px;border-radius:4px;object-fit:cover;border:1px solid rgba(81,69,50,0.5);">
                <div><div class="text-body-md" style="font-weight:600;">Midnight Negroni</div><div class="text-label-md text-on-surface-variant">328 Qty</div></div>
              </div>
              <div class="text-price text-primary-container" style="font-size:16px;">$6,560</div>
            </div>
          </div>
        </div>
        
        <!-- Leaderboard -->
        <div class="card" style="background:#1E1E1E;border-radius:16px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 10px 30px rgba(0,0,0,0.2);">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
            <h3 class="text-headline-sm text-on-surface">Staff Leaderboard</h3>
            <span class="text-label-md text-on-surface-variant" style="background:var(--color-surface-bright);padding:4px 8px;border-radius:4px;">Tips %</span>
          </div>
          <div style="display:flex;flex-direction:column;">
            <div style="display:flex;justify-content:space-between;align-items:center;padding:12px 0;border-bottom:1px solid rgba(57,57,57,0.5);position:relative;">
              <div style="position:absolute;left:-16px;width:4px;height:24px;background:var(--color-tertiary-container);border-radius:0 4px 4px 0;"></div>
              <div style="display:flex;align-items:center;gap:12px;">
                <div class="avatar avatar--sm avatar--initials" style="background:var(--color-surface-bright);color:var(--color-on-surface);border:1px solid var(--color-outline-variant);">JD</div>
                <div><div class="text-body-sm" style="font-weight:600;">Julian D.</div><div class="text-label-md text-on-surface-variant">42 Tables</div></div>
              </div>
              <div style="display:flex;align-items:center;gap:8px;">
                <span class="material-symbols-outlined text-tertiary-container" style="font-size:14px;">arrow_upward</span>
                <span class="text-price text-tertiary-container" style="font-size:16px;">24.5%</span>
              </div>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;padding:12px 0;">
              <div style="display:flex;align-items:center;gap:12px;">
                <div class="avatar avatar--sm avatar--initials" style="background:var(--color-surface-bright);color:var(--color-on-surface);border:1px solid var(--color-outline-variant);">MC</div>
                <div><div class="text-body-sm" style="font-weight:600;">Maria C.</div><div class="text-label-md text-on-surface-variant">38 Tables</div></div>
              </div>
              <div style="display:flex;align-items:center;gap:8px;">
                <span class="text-price text-on-surface" style="font-size:16px;">21.2%</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  </div>`;
}
