/**
 * screens/pos.js — Waitstaff POS Screen
 * Handles category browsing, cart management, and order submission.
 */

import { createOrder } from '../api.js';
import { ws } from '../ws.js';
import { showToast } from '../main.js';

let activeCategory = 'Main Course';
let cart = [];
let currentTable = '12';
let guests = 2;

const CATEGORIES = [
  { name: 'Starters',    count: 24, icon: 'local_fire_department', color: '#4A1515', text: 'var(--color-error)' },
  { name: 'Main Course', count: 42, icon: 'restaurant',            color: '#251840', text: '#B794F6' },
  { name: 'Beverages',   count: 18, icon: 'local_cafe',            color: '#4A122E', text: '#F472B6' },
  { name: 'Soups',       count: 12, icon: 'soup_kitchen',          color: '#2A3F1D', text: '#A3E635' },
  { name: 'Desserts',    count: 15, icon: 'icecream',              color: '#16275A', text: '#60A5FA' },
  { name: 'Pizzas',      count: 20, icon: 'local_pizza',           color: '#0D382A', text: '#34D399' },
];

const CATALOG = {
  'Main Course': [
    { id: 'burger_classic', name: 'Truffle Burger', price: 14.50, img: 'https://lh3.googleusercontent.com/aida-public/AB6AXuA30gNEDFGXM2Buyz_Xku7r9SczH0zTGgWqFOuY6uHrt72KIiUEmgChAl12oBvLK5eKr0TAzgkeApPvBJvUIy-Sk0CnWgQqCvlMkKHu4xBb1Ivzw5efDetwK3kfuF1sW4nfqPnRjSGfe07zaR2ZeKP5sUMML1QUNrPjxOGiKjgvr_SFVwwMDaj93p_O4CFXf_oAXpNYDjhjZUKpHJNk2fNl0CudsbYmhXaTCAfNpBY3WiAEaSqJochZ0w', entity: 'GRILL', type: 'veg' },
    { id: 'steak_250g',     name: 'Ribeye Steak',   price: 24.00, img: 'https://lh3.googleusercontent.com/aida-public/AB6AXuAZIW_2OD3eWLS2D-t3qH8rJhCtVyI8pmu-2m5Yq51jadDNq9ekGurAaFeQajSvmUXn50aUPWBGUaWpuGw_5Vj9f7PkjRw6oRI0btMv0o_iR0VaMKgrl9lpQ4CBQ_Lzhf6srP70wnnFttJqdGiOL0gbc-qQkrpbpkczG0W5kRoEbDDECRk3hLJ7T88F2K9SA-7EklimhZEHCeDVzvBn-n6uBwfWfdGzO1DOfqI900-PTBtc3SrCsdOsYQ', entity: 'GRILL', type: 'non-veg' },
    { id: 'pasta_bolognese',name: 'Pasta Bolognese',price: 14.00, img: 'https://lh3.googleusercontent.com/aida-public/AB6AXuBj72Z2wLp9anfjyaNNbsY3dV6wZIsTGF0zWzEWqEJ7xt_kJYmaDzwg-XlzfzPRm-n9v7bDzUYJiJ8966KGCtv9lRK5xku2RESzVSh0ywGcDVXX7LCVqJzclt0jCI4dBUUsuF9_SU-cizeMkabUchaf_WZ_0IrlvZKEAq2Ui3l46PvOHrMhvAwljZEHDJVu_5MtJG3Xf_X057Voj_RrS_VY9cAtB_9JuemRm8ltYCr9jS2aUn7r_YI1jg', entity: 'RESTAURANT', type: 'non-veg' },
  ],
  'Beverages': [
    { id: 'beer_pint_01',   name: 'Draft Beer Pint',price: 4.50,  img: 'https://lh3.googleusercontent.com/aida-public/AB6AXuD9XleYvSdhRNeEGzQ_BmcEVtG4DlAaVcnZIpg7zNosCKKWxy63qYNFF-XSWZ5knvKASYmaN-6xMqS-AjwwmDT40FHBVjxxILqL9GSpjb8xingBUgFGK7q92SPJDSIpQdSzxPdwuccSqfrtRVI2vYRwYeqGBKLXE66MehNk11oT9r6NPGHEsVoPEaENPuz1Jch_sbY8pjiaWmkOXC4MjKp0dspOymTmP3-lCzH0omiIlOBRFPZb6hWd1w', entity: 'BAR', type: 'veg' },
    { id: 'cocktail_01',    name: 'Midnight Negroni',price: 9.00, img: 'https://lh3.googleusercontent.com/aida-public/AB6AXuCw7lq7O044v7CwARgEATF9rmyPZJRQ2hYpqyAeFZ8T95HiKKa8goZ3G6r0PhqJhpbYc_031pskaRoz89ybt3LP1sgmwU4j5LWK5SjS73LPN0HovzcbpPdcb02ImdYUWak6C5U3_28KToNg81CCbu_rcGPHmnSd_OArB4V6jnWqzL9kPmOoy2Arud-r6b-lNcxj3Y7EIUKYrXnXAbNAVekRrVSKYJqh-wublWc1o0iO8vqOBBPbBQkxkA', entity: 'BAR', type: 'veg' },
  ]
};

export function mountPos(el) {
  el.innerHTML = renderPos();
  bindEvents(el);
  renderGrid(el);
  renderCart(el);
  
  // Send cart updates to CFD
  ws.send({ type: 'CFD_CART_UPDATE', payload: { tableId: currentTable, items: cart } });
}

function renderPos() {
  return `
  <div class="split-pane">
    <div class="split-pane__left">
      <h2 class="text-headline-sm mb-4">Categories</h2>
      <div class="grid-4 mb-8" id="pos-categories">
        ${CATEGORIES.map(c => `
          <button class="card pos-cat-btn ${c.name === activeCategory ? 'card--active' : ''}" data-cat="${c.name}" style="display:flex;align-items:center;gap:12px;padding:12px;cursor:pointer;">
            <div style="width:40px;height:40px;border-radius:8px;background:${c.color};color:${c.text};display:flex;align-items:center;justify-content:center;">
              <span class="material-symbols-outlined">${c.icon}</span>
            </div>
            <div style="text-align:left;">
              <div class="text-body-md" style="font-weight:600;">${c.name}</div>
              <div class="text-label-md text-on-surface-variant">${c.count} Items</div>
            </div>
          </button>
        `).join('')}
      </div>
      
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
        <h2 class="text-headline-sm" id="pos-active-cat">${activeCategory}</h2>
        <div style="display:flex;gap:8px;">
          <button class="chip chip--ready">Veg</button>
          <button class="chip chip--cancelled">Non-Veg</button>
        </div>
      </div>
      <div class="grid-4" id="pos-items-grid"></div>
    </div>
    
    <div class="split-pane__right">
      <div class="order-panel">
        <div class="order-panel__header">
          <div style="display:flex;justify-content:space-between;margin-bottom:8px;">
            <div>
              <div class="text-headline-sm flex align-center gap-2">Order #101 <span class="chip chip--dine-in">Dine In</span></div>
              <div class="text-label-md text-on-surface-variant mt-1">Table ${currentTable} • ${guests} Guests</div>
            </div>
            <div class="avatar avatar--sm avatar--initials" style="background:var(--color-primary-container);color:var(--color-on-primary-container);">T${currentTable}</div>
          </div>
          <div style="display:flex;gap:8px;">
            <button class="btn btn-secondary btn-sm" style="flex:1;"><span class="material-symbols-outlined">person_add</span> Cust</button>
            <button class="btn btn-secondary btn-sm" style="flex:1;"><span class="material-symbols-outlined">more_horiz</span> Opts</button>
          </div>
        </div>
        
        <div class="order-panel__items" id="pos-cart-list"></div>
        
        <div class="order-panel__footer" id="pos-cart-footer">
          <!-- Totals rendered here -->
        </div>
      </div>
    </div>
  </div>`;
}

function renderGrid(el) {
  const grid = el.querySelector('#pos-items-grid');
  const items = CATALOG[activeCategory] || [];
  
  if (items.length === 0) {
    grid.innerHTML = '<div class="empty-state"><span class="material-symbols-outlined">restaurant</span><p>No items in this category yet.</p></div>';
    return;
  }
  
  grid.innerHTML = items.map(item => {
    const inCart = cart.find(c => c.item.id === item.id);
    
    return `
      <div class="card ${inCart ? 'card--active' : ''}" style="display:flex;flex-direction:column;gap:12px;">
        <div style="height:120px;border-radius:8px;overflow:hidden;position:relative;">
          <img src="${item.img}" style="width:100%;height:100%;object-fit:cover;" />
          <div style="position:absolute;top:8px;right:8px;padding:2px 6px;border-radius:4px;background:rgba(0,0,0,0.7);backdrop-filter:blur(4px);border:1px solid ${item.type === 'veg' ? '#4bdca1' : '#ffb4ab'};">
            <span style="display:block;width:8px;height:8px;border-radius:50%;background:${item.type === 'veg' ? '#4bdca1' : '#ffb4ab'};"></span>
          </div>
        </div>
        <div>
          <div class="text-body-sm" style="font-weight:600;">${item.name}</div>
          <div class="text-price text-primary-fixed-dim mt-1">$${item.price.toFixed(2)}</div>
        </div>
        <div style="margin-top:auto;">
          ${inCart 
            ? `<div class="qty-counter" style="width:100%;justify-content:space-between;">
                 <button class="qty-counter__btn qty-counter__btn--minus pos-dec-btn" data-id="${item.id}">-</button>
                 <span class="qty-counter__value">${inCart.qty}</span>
                 <button class="qty-counter__btn qty-counter__btn--plus pos-inc-btn" data-id="${item.id}">+</button>
               </div>`
            : `<button class="btn btn-secondary btn-full pos-add-btn" data-id="${item.id}">Add</button>`
          }
        </div>
      </div>
    `;
  }).join('');
}

function renderCart(el) {
  const list = el.querySelector('#pos-cart-list');
  const footer = el.querySelector('#pos-cart-footer');
  
  if (cart.length === 0) {
    list.innerHTML = '<div class="empty-state" style="padding:24px 0;"><span class="material-symbols-outlined">shopping_cart</span><p>Cart is empty</p></div>';
    footer.innerHTML = `
      <button class="btn btn-primary btn-full" disabled style="opacity:0.5;cursor:not-allowed;">Place Order</button>
    `;
    return;
  }
  
  list.innerHTML = cart.map(c => `
    <div style="display:flex;justify-content:space-between;margin-bottom:16px;">
      <div style="display:flex;gap:12px;">
        <div style="width:24px;height:24px;border-radius:4px;background:var(--color-surface-container);border:1px solid var(--color-surface-container-high);display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:600;">${c.qty}</div>
        <div>
          <div class="text-body-md" style="font-weight:600;">${c.item.name}</div>
          ${c.notes ? `<div class="text-label-md text-on-surface-variant">${c.notes}</div>` : ''}
        </div>
      </div>
      <div class="text-body-md text-primary-fixed-dim" style="font-weight:600;">$${(c.item.price * c.qty).toFixed(2)}</div>
    </div>
  `).join('');
  
  const subtotal = cart.reduce((sum, c) => sum + (c.item.price * c.qty), 0);
  const tax = subtotal * 0.05;
  const total = subtotal + tax;
  
  footer.innerHTML = `
    <div style="margin-bottom:16px;">
      <div style="display:flex;justify-content:space-between;margin-bottom:8px;" class="text-body-sm text-on-surface-variant">
        <span>Subtotal</span><span>$${subtotal.toFixed(2)}</span>
      </div>
      <div style="display:flex;justify-content:space-between;margin-bottom:12px;" class="text-body-sm text-on-surface-variant">
        <span>Tax (5%)</span><span>$${tax.toFixed(2)}</span>
      </div>
      <div style="display:flex;justify-content:space-between;padding-top:12px;border-top:1px dashed var(--color-surface-container-high);" class="text-headline-sm">
        <span>Total</span><span class="text-primary-fixed-dim">$${total.toFixed(2)}</span>
      </div>
    </div>
    <div style="display:flex;gap:8px;margin-bottom:12px;">
      <button class="btn btn-secondary" style="flex:1;font-size:14px;"><span class="material-symbols-outlined">payments</span> Cash</button>
      <button class="btn btn-secondary" style="flex:1;font-size:14px;"><span class="material-symbols-outlined">credit_card</span> Card</button>
    </div>
    <button class="btn btn-primary btn-full" id="pos-place-order" style="height:56px;font-size:18px;">Place Order</button>
  `;
}

function bindEvents(el) {
  // Category switching
  el.addEventListener('click', (e) => {
    const catBtn = e.target.closest('.pos-cat-btn');
    if (catBtn) {
      activeCategory = catBtn.dataset.cat;
      el.querySelectorAll('.pos-cat-btn').forEach(b => b.classList.remove('card--active'));
      catBtn.classList.add('card--active');
      el.querySelector('#pos-active-cat').textContent = activeCategory;
      renderGrid(el);
    }
    
    // Add to cart
    const addBtn = e.target.closest('.pos-add-btn');
    if (addBtn) {
      const id = addBtn.dataset.id;
      const item = CATALOG[activeCategory].find(i => i.id === id);
      cart.push({ item, qty: 1, notes: '' });
      renderGrid(el);
      renderCart(el);
      ws.send({ type: 'CFD_CART_UPDATE', payload: { tableId: currentTable, items: cart } });
    }
    
    // Inc/Dec
    const incBtn = e.target.closest('.pos-inc-btn');
    if (incBtn) {
      const c = cart.find(x => x.item.id === incBtn.dataset.id);
      if (c) c.qty++;
      renderGrid(el);
      renderCart(el);
      ws.send({ type: 'CFD_CART_UPDATE', payload: { tableId: currentTable, items: cart } });
    }
    const decBtn = e.target.closest('.pos-dec-btn');
    if (decBtn) {
      const idx = cart.findIndex(x => x.item.id === decBtn.dataset.id);
      if (idx !== -1) {
        if (cart[idx].qty > 1) cart[idx].qty--;
        else cart.splice(idx, 1);
      }
      renderGrid(el);
      renderCart(el);
      ws.send({ type: 'CFD_CART_UPDATE', payload: { tableId: currentTable, items: cart } });
    }
    
    // Place Order
    const orderBtn = e.target.closest('#pos-place-order');
    if (orderBtn) submitOrder(el);
  });
}

async function submitOrder(el) {
  const req = {
    source: 'WAITSTAFF_TABLET',
    table_id: currentTable,
    items: cart.map(c => ({
      item_id: c.item.id,
      entity_id: c.item.entity,
      quantity: c.qty,
      notes: c.notes
    }))
  };
  
  try {
    const orderBtn = el.querySelector('#pos-place-order');
    orderBtn.disabled = true;
    orderBtn.textContent = 'Sending...';
    
    await createOrder(req);
    
    showToast('Order sent to kitchen!', 'success');
    cart = [];
    renderGrid(el);
    renderCart(el);
    ws.send({ type: 'CFD_CART_UPDATE', payload: { tableId: currentTable, items: [] } });
  } catch (err) {
    showToast('Failed to place order: ' + err.message, 'error');
    const orderBtn = el.querySelector('#pos-place-order');
    if (orderBtn) {
      orderBtn.disabled = false;
      orderBtn.textContent = 'Place Order';
    }
  }
}
