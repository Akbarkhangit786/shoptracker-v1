// local-db.js — Local-First IndexedDB data layer for ShopTracker
// Mirrors the FastAPI backend endpoints and IST date math 100% offline.

(function (global) {
  'use strict';

  const DB_NAME = 'shoptracker_db';
  const DB_VERSION = 2;
  const STORES = ['categories', 'purchases', 'sales', 'stock', 'orders'];

  let _dbPromise = null;

  // ── IST Date Helpers (UTC + 5h30m) ──────────────────────────
  function istNowDate() {
    return new Date(Date.now() + 330 * 60 * 1000);
  }

  function istNowISO() {
    return istNowDate().toISOString().slice(0, 23);
  }

  function istTodayStr() {
    return istNowDate().toISOString().slice(0, 10);
  }

  function istMonthStartStr() {
    return istTodayStr().slice(0, 8) + '01';
  }

  function istMonthLabel() {
    const d = istNowDate();
    const months = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'
    ];
    return `${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  }

  function isValidDateStr(s) {
    return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
  }

  function round2(n) {
    return Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;
  }

  function genUuid() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  // ── IndexedDB Connection & Helpers ──────────────────────────
  function openDB() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('categories')) {
          const s = db.createObjectStore('categories', { keyPath: 'id', autoIncrement: true });
          s.createIndex('name', 'name', { unique: true });
          s.createIndex('uuid', 'uuid', { unique: false });
        }
        if (!db.objectStoreNames.contains('purchases')) {
          const s = db.createObjectStore('purchases', { keyPath: 'id', autoIncrement: true });
          s.createIndex('category_id', 'category_id', { unique: false });
          s.createIndex('purchase_date', 'purchase_date', { unique: false });
          s.createIndex('uuid', 'uuid', { unique: false });
        }
        if (!db.objectStoreNames.contains('sales')) {
          const s = db.createObjectStore('sales', { keyPath: 'id', autoIncrement: true });
          s.createIndex('category_id', 'category_id', { unique: false });
          s.createIndex('sale_datetime', 'sale_datetime', { unique: false });
          s.createIndex('uuid', 'uuid', { unique: false });
        }
        if (!db.objectStoreNames.contains('stock')) {
          const s = db.createObjectStore('stock', { keyPath: 'id', autoIncrement: true });
          s.createIndex('category_id', 'category_id', { unique: true });
          s.createIndex('uuid', 'uuid', { unique: false });
        }
        if (!db.objectStoreNames.contains('orders')) {
          const s = db.createObjectStore('orders', { keyPath: 'id', autoIncrement: true });
          s.createIndex('order_date', 'order_date', { unique: false });
          s.createIndex('udhaar_status', 'udhaar_status', { unique: false });
          s.createIndex('uuid', 'uuid', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        _dbPromise = null;
        reject(req.error || new Error('Failed to open IndexedDB'));
      };
    });
    return _dbPromise;
  }

  function reqToPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
  }

  async function getAll(storeName) {
    const db = await openDB();
    const tx = db.transaction(storeName, 'readonly');
    return reqToPromise(tx.objectStore(storeName).getAll());
  }

  function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  class HttpError extends Error {
    constructor(status, detail) {
      super(detail);
      this.status = status;
      this.detail = detail;
    }
  }

  // ── Route Handlers ──────────────────────────────────────────

  async function handleGetCategories() {
    const [categories, stocks] = await Promise.all([getAll('categories'), getAll('stock')]);
    if (!categories.length) {
      return { message: 'No categories yet', categories: [] };
    }
    const stockByCat = new Map(stocks.map((s) => [Number(s.category_id), s]));
    const result = categories.map((cat) => {
      const st = stockByCat.get(Number(cat.id));
      return {
        id: cat.id,
        name: cat.name,
        selling_price: cat.selling_price ?? 0,
        current_stock: st ? st.quantity : 0,
        avg_cost: st ? round2(st.avg_cost) : 0,
        created_at: cat.created_at
      };
    });
    return { total_categories: result.length, categories: result };
  }

  async function handleCreateCategory(body) {
    const name = (body && body.name != null ? String(body.name) : '').trim();
    if (!name) throw new HttpError(400, 'Category name is required');
    const sellingPrice = body.selling_price != null ? Number(body.selling_price) : 0.0;

    const db = await openDB();
    const tx = db.transaction(['categories', 'stock'], 'readwrite');
    const catStore = tx.objectStore('categories');
    const stockStore = tx.objectStore('stock');

    const allCats = await reqToPromise(catStore.getAll());
    if (allCats.some((c) => c.name === name)) {
      throw new HttpError(400, `Category '${name}' already exists`);
    }

    const now = istNowISO();
    const newCat = {
      name,
      selling_price: sellingPrice,
      created_at: now,
      uuid: genUuid(),
      updated_at: now
    };
    const newId = await reqToPromise(catStore.add(newCat));
    await reqToPromise(stockStore.add({
      category_id: newId,
      quantity: 0,
      avg_cost: 0.0,
      last_updated: now,
      uuid: genUuid(),
      updated_at: now
    }));
    await txDone(tx);

    return {
      message: `Category '${name}' created successfully`,
      category: {
        id: newId,
        name,
        selling_price: sellingPrice,
        created_at: now
      }
    };
  }

  async function handleGetCategory(id) {
    const catId = Number(id);
    const [categories, stocks] = await Promise.all([getAll('categories'), getAll('stock')]);
    const cat = categories.find((c) => Number(c.id) === catId);
    if (!cat) throw new HttpError(404, `Category ${catId} not found`);
    const st = stocks.find((s) => Number(s.category_id) === catId);
    return {
      id: cat.id,
      name: cat.name,
      selling_price: cat.selling_price ?? 0,
      current_stock: st ? st.quantity : 0,
      avg_cost: st ? round2(st.avg_cost) : 0,
      created_at: cat.created_at
    };
  }

  async function handleUpdateCategory(id, body) {
    const catId = Number(id);
    const db = await openDB();
    const tx = db.transaction('categories', 'readwrite');
    const store = tx.objectStore('categories');
    const allCats = await reqToPromise(store.getAll());
    const cat = allCats.find((c) => Number(c.id) === catId);
    if (!cat) throw new HttpError(404, `Category ${catId} not found`);

    if (body.name !== undefined && body.name !== null) {
      const newName = String(body.name).trim();
      if (allCats.some((c) => c.name === newName && Number(c.id) !== catId)) {
        throw new HttpError(400, `Category '${newName}' already exists`);
      }
      cat.name = newName;
    }
    if (body.selling_price !== undefined && body.selling_price !== null) {
      cat.selling_price = Number(body.selling_price);
    }
    cat.updated_at = istNowISO();
    await reqToPromise(store.put(cat));
    await txDone(tx);

    return {
      message: 'Category updated successfully',
      category: {
        id: cat.id,
        name: cat.name,
        selling_price: cat.selling_price
      }
    };
  }

  async function handleCreatePurchase(body) {
    const catId = Number(body.category_id);
    const qtyBought = parseInt(body.quantity_bought, 10);
    const totalPaid = Number(body.total_paid);
    const supplierName = body.supplier_name || null;

    if (!qtyBought || qtyBought <= 0) throw new HttpError(400, 'Quantity must be greater than 0');
    if (!totalPaid || totalPaid <= 0) throw new HttpError(400, 'Total paid must be greater than 0');

    const db = await openDB();
    const tx = db.transaction(['categories', 'purchases', 'stock'], 'readwrite');
    const catStore = tx.objectStore('categories');
    const purStore = tx.objectStore('purchases');
    const stockStore = tx.objectStore('stock');

    const category = await reqToPromise(catStore.get(catId));
    if (!category) throw new HttpError(404, `Category ${catId} not found`);

    const costPerPiece = totalPaid / qtyBought;
    const now = istNowISO();
    const newPurchase = {
      category_id: catId,
      quantity_bought: qtyBought,
      total_paid: totalPaid,
      cost_per_piece: costPerPiece,
      supplier_name: supplierName,
      purchase_date: now,
      uuid: genUuid(),
      updated_at: now
    };
    const purId = await reqToPromise(purStore.add(newPurchase));

    const allStocks = await reqToPromise(stockStore.getAll());
    let stock = allStocks.find((s) => Number(s.category_id) === catId);
    if (stock) {
      const oldTotalValue = stock.quantity * stock.avg_cost;
      const combinedQty = stock.quantity + qtyBought;
      const combinedValue = oldTotalValue + totalPaid;
      stock.quantity = combinedQty;
      stock.avg_cost = combinedValue / combinedQty;
      stock.last_updated = now;
      stock.updated_at = now;
      await reqToPromise(stockStore.put(stock));
    } else {
      stock = {
        category_id: catId,
        quantity: qtyBought,
        avg_cost: costPerPiece,
        last_updated: now,
        uuid: genUuid(),
        updated_at: now
      };
      await reqToPromise(stockStore.add(stock));
    }
    await txDone(tx);

    return {
      message: 'Purchase recorded successfully',
      purchase: {
        id: purId,
        category: category.name,
        quantity_bought: qtyBought,
        total_paid: totalPaid,
        cost_per_piece: round2(costPerPiece),
        supplier_name: supplierName,
        purchase_date: now
      },
      stock_update: {
        new_quantity: stock.quantity,
        new_avg_cost: round2(stock.avg_cost)
      }
    };
  }

  async function handleGetPurchases() {
    const [purchases, categories] = await Promise.all([getAll('purchases'), getAll('categories')]);
    if (!purchases.length) {
      return { message: 'No purchases recorded yet', purchases: [] };
    }
    const catMap = new Map(categories.map((c) => [Number(c.id), c.name]));
    purchases.sort((a, b) => (b.purchase_date || '').localeCompare(a.purchase_date || ''));
    const result = purchases.map((p) => ({
      id: p.id,
      category: catMap.get(Number(p.category_id)) || 'Unknown',
      quantity_bought: p.quantity_bought,
      total_paid: p.total_paid,
      cost_per_piece: round2(p.cost_per_piece),
      supplier_name: p.supplier_name,
      purchase_date: p.purchase_date
    }));
    return { total_purchases: result.length, purchases: result };
  }

  async function handleCreateSale(body) {
    const catId = Number(body.category_id);
    const qtySold = parseInt(body.quantity_sold, 10);
    const originalPrice = Number(body.original_price);
    const actualPrice = Number(body.actual_price);

    if (!qtySold || qtySold <= 0) throw new HttpError(400, 'Quantity sold must be greater than 0');
    if (!actualPrice || actualPrice <= 0) throw new HttpError(400, 'Actual price must be greater than 0');
    if (!originalPrice || originalPrice <= 0) throw new HttpError(400, 'Original price must be greater than 0');

    const db = await openDB();
    const tx = db.transaction(['categories', 'sales', 'stock'], 'readwrite');
    const catStore = tx.objectStore('categories');
    const saleStore = tx.objectStore('sales');
    const stockStore = tx.objectStore('stock');

    const category = await reqToPromise(catStore.get(catId));
    if (!category) throw new HttpError(404, `Category ${catId} not found`);

    const allStocks = await reqToPromise(stockStore.getAll());
    const stock = allStocks.find((s) => Number(s.category_id) === catId);
    if (!stock) throw new HttpError(404, 'No stock found. Record a purchase first.');
    if (stock.quantity < qtySold) {
      throw new HttpError(400, `Not enough stock. Available: ${stock.quantity} pieces only`);
    }

    const profit = (actualPrice - stock.avg_cost) * qtySold;
    const bargainLoss = (originalPrice - actualPrice) * qtySold;
    const now = istNowISO();

    const newSale = {
      category_id: catId,
      quantity_sold: qtySold,
      original_price: originalPrice,
      actual_price: actualPrice,
      cost_per_piece: stock.avg_cost,
      profit,
      bargain_loss: bargainLoss,
      sale_datetime: now,
      uuid: genUuid(),
      updated_at: now
    };
    const saleId = await reqToPromise(saleStore.add(newSale));

    stock.quantity -= qtySold;
    stock.last_updated = now;
    stock.updated_at = now;
    await reqToPromise(stockStore.put(stock));
    await txDone(tx);

    return {
      message: 'Sale recorded successfully',
      sale: {
        id: saleId,
        category: category.name,
        quantity_sold: qtySold,
        original_price: originalPrice,
        actual_price: actualPrice,
        cost_per_piece: round2(newSale.cost_per_piece),
        sale_datetime: now
      },
      profit_summary: {
        profit_made: round2(profit),
        bargain_loss: round2(bargainLoss)
      },
      stock_update: {
        remaining_stock: stock.quantity
      }
    };
  }

  // ── Order & Udhaar Helpers ──────────────────────────────────
  function computeNextOrderNumber(orders, dateStr) {
    let maxNum = 0;
    for (const o of orders) {
      if (o.order_date === dateStr && (o.order_number || 0) > maxNum) {
        maxNum = o.order_number;
      }
    }
    return maxNum + 1;
  }

  async function handleGetNextOrderNumber() {
    const today = istTodayStr();
    const orders = await getAll('orders');
    return { order_number: computeNextOrderNumber(orders, today), date: today };
  }

  async function handleCreateOrder(body) {
    const items = body && Array.isArray(body.items) ? body.items : [];
    if (!items.length) throw new HttpError(400, 'Order must contain at least one item');

    const actualTotal = Number(body.actual_total);
    if (!actualTotal || actualTotal <= 0) throw new HttpError(400, 'Actual total must be greater than 0');

    const paymentMethod = ['cash', 'upi', 'udhaar'].includes(body.payment_method)
      ? body.payment_method
      : 'cash';
    const customerName = body.customer_name != null ? String(body.customer_name).trim() || null : null;

    const db = await openDB();
    const tx = db.transaction(['categories', 'sales', 'stock', 'orders'], 'readwrite');
    const catStore = tx.objectStore('categories');
    const saleStore = tx.objectStore('sales');
    const stockStore = tx.objectStore('stock');
    const orderStore = tx.objectStore('orders');

    const [allCats, allStocks, allOrders] = await Promise.all([
      reqToPromise(catStore.getAll()),
      reqToPromise(stockStore.getAll()),
      reqToPromise(orderStore.getAll())
    ]);

    const catMap = new Map(allCats.map((c) => [Number(c.id), c]));
    const stockByCat = new Map(allStocks.map((s) => [Number(s.category_id), { ...s }]));

    let askingTotal = 0;
    const preparedItems = [];
    for (const raw of items) {
      const catId = Number(raw.category_id);
      const qtySold = parseInt(raw.quantity_sold, 10);
      const originalPrice = Number(raw.original_price);
      const actualPrice = Number(raw.actual_price != null ? raw.actual_price : raw.original_price);

      const cat = catMap.get(catId);
      if (!cat) throw new HttpError(404, `Category ${catId} not found`);
      if (!qtySold || qtySold <= 0) throw new HttpError(400, 'Quantity sold must be greater than 0');
      if (!originalPrice || originalPrice <= 0) throw new HttpError(400, 'Original price must be greater than 0');
      if (!actualPrice || actualPrice <= 0) throw new HttpError(400, 'Actual price must be greater than 0');

      const st = stockByCat.get(catId);
      if (!st) throw new HttpError(404, `No stock found for ${cat.name}. Record a purchase first.`);
      if (st.quantity < qtySold) {
        throw new HttpError(400, `Not enough stock for ${cat.name}. Available: ${st.quantity} pieces only`);
      }

      st.quantity -= qtySold;
      askingTotal += originalPrice * qtySold;
      preparedItems.push({ cat, st, catId, qtySold, originalPrice, actualPrice });
    }

    const now = istNowISO();
    const today = istTodayStr();
    const orderNumber = computeNextOrderNumber(allOrders, today);
    const finalAmount = round2(actualTotal);

    let totalCost = 0;
    let itemCount = 0;
    for (const p of preparedItems) {
      totalCost += p.st.avg_cost * p.qtySold;
      itemCount += p.qtySold;
    }

    const totalProfit = round2(finalAmount - totalCost);
    const bargainLoss = round2(askingTotal - finalAmount);
    const isUdhaar = paymentMethod === 'udhaar';

    const newOrder = {
      uuid: genUuid(),
      order_number: orderNumber,
      order_date: today,
      created_at: now,
      updated_at: now,
      payment_method: paymentMethod,
      udhaar_status: isUdhaar ? 'unpaid' : 'paid',
      customer_name: customerName,
      asking_total: round2(askingTotal),
      final_amount: finalAmount,
      paid_amount: isUdhaar ? 0 : finalAmount,
      payments: isUdhaar ? [] : [{ amount: finalAmount, method: paymentMethod, paid_at: now }],
      total_cost: round2(totalCost),
      total_profit: totalProfit,
      bargain_loss: bargainLoss,
      item_count: itemCount
    };

    const orderId = await reqToPromise(orderStore.add(newOrder));
    const createdSales = [];

    for (const p of preparedItems) {
      const itemProfit = (p.actualPrice - p.st.avg_cost) * p.qtySold;
      const itemBargain = (p.originalPrice - p.actualPrice) * p.qtySold;
      const saleRec = {
        order_id: orderId,
        order_number: orderNumber,
        category_id: p.catId,
        quantity_sold: p.qtySold,
        original_price: p.originalPrice,
        actual_price: p.actualPrice,
        cost_per_piece: p.st.avg_cost,
        profit: itemProfit,
        bargain_loss: itemBargain,
        sale_datetime: now,
        uuid: genUuid(),
        updated_at: now
      };
      const saleId = await reqToPromise(saleStore.add(saleRec));
      createdSales.push({
        id: saleId,
        order_id: orderId,
        order_number: orderNumber,
        category_id: p.catId,
        category_name: p.cat.name,
        quantity_sold: p.qtySold,
        original_price: p.originalPrice,
        actual_price: p.actualPrice,
        cost_per_piece: round2(p.st.avg_cost),
        profit: round2(itemProfit),
        bargain_loss: round2(itemBargain),
        sale_datetime: now
      });
    }

    for (const st of stockByCat.values()) {
      st.last_updated = now;
      st.updated_at = now;
      await reqToPromise(stockStore.put(st));
    }

    await txDone(tx);

    return {
      message: 'Order recorded successfully',
      order: { ...newOrder, id: orderId },
      sales: createdSales,
      profit_summary: {
        profit_made: totalProfit,
        bargain_loss: bargainLoss
      }
    };
  }

  async function handleCollectUdhaar(orderIdParam, body) {
    const orderId = Number(orderIdParam);
    const amount = round2(body && body.amount);
    const method = body && (body.method === 'upi' ? 'upi' : 'cash');

    if (!amount || amount <= 0) throw new HttpError(400, 'Collection amount must be greater than 0');

    const db = await openDB();
    const tx = db.transaction('orders', 'readwrite');
    const store = tx.objectStore('orders');
    const order = await reqToPromise(store.get(orderId));
    if (!order) throw new HttpError(404, `Order ${orderId} not found`);
    if (order.udhaar_status === 'paid') throw new HttpError(400, 'Order is already fully paid');

    const remaining = round2(order.final_amount - (order.paid_amount || 0));
    if (amount > remaining + 0.01) {
      throw new HttpError(400, `Amount exceeds remaining due (₹${remaining})`);
    }

    const now = istNowISO();
    const nextPaid = round2((order.paid_amount || 0) + amount);
    const payments = Array.isArray(order.payments) ? [...order.payments] : [];
    payments.push({ amount, method, paid_at: now });

    order.payments = payments;
    if (nextPaid >= order.final_amount - 0.01) {
      order.paid_amount = order.final_amount;
      order.udhaar_status = 'paid';
    } else {
      order.paid_amount = nextPaid;
    }
    order.updated_at = now;

    await reqToPromise(store.put(order));
    await txDone(tx);

    return { message: 'Payment collected', order };
  }

  async function handleGetUdhaarOrders() {
    const orders = await getAll('orders');
    const unpaid = orders
      .filter((o) => o.udhaar_status === 'unpaid')
      .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
    const totalPending = round2(
      unpaid.reduce((sum, o) => sum + Math.max(0, (o.final_amount || 0) - (o.paid_amount || 0)), 0)
    );
    return { orders: unpaid, total_pending_udhaar: totalPending };
  }

  async function handleGetSalesByDate(dateParam) {
    const target = isValidDateStr(dateParam) ? dateParam : istTodayStr();
    const start = `${target}T00:00:00`;
    const end = `${target}T23:59:59.999999`;

    const [sales, categories] = await Promise.all([getAll('sales'), getAll('categories')]);
    const catMap = new Map(categories.map((c) => [Number(c.id), c.name]));

    const filtered = sales.filter((s) => s.sale_datetime >= start && s.sale_datetime <= end);
    const result = filtered.map((s) => ({
      id: s.id,
      category_id: s.category_id,
      category_name: catMap.get(Number(s.category_id)) || 'Unknown',
      quantity_sold: s.quantity_sold,
      original_price: s.original_price,
      actual_price: s.actual_price,
      cost_per_piece: round2(s.cost_per_piece),
      profit: round2(s.profit),
      bargain_loss: round2(s.bargain_loss),
      sale_datetime: s.sale_datetime
    }));

    return {
      date: target,
      sales: result,
      summary: {
        total_revenue: round2(result.reduce((sum, s) => sum + s.actual_price * s.quantity_sold, 0)),
        total_profit: round2(result.reduce((sum, s) => sum + s.profit, 0)),
        total_bargain_loss: round2(result.reduce((sum, s) => sum + s.bargain_loss, 0)),
        total_items_sold: result.reduce((sum, s) => sum + s.quantity_sold, 0)
      }
    };
  }

  async function handleGetSalesHistory(fromDate, toDate) {
    if (!isValidDateStr(fromDate) || !isValidDateStr(toDate)) {
      throw new HttpError(400, 'Invalid date format. Use YYYY-MM-DD');
    }
    const start = `${fromDate}T00:00:00`;
    const end = `${toDate}T23:59:59.999999`;

    const [sales, purchases, categories, orders] = await Promise.all([
      getAll('sales'),
      getAll('purchases'),
      getAll('categories'),
      getAll('orders')
    ]);
    const catMap = new Map(categories.map((c) => [Number(c.id), c.name]));

    const filteredSales = sales
      .filter((s) => s.sale_datetime >= start && s.sale_datetime <= end)
      .sort((a, b) => (b.sale_datetime || '').localeCompare(a.sale_datetime || ''));

    const filteredPurchases = purchases
      .filter((p) => p.purchase_date >= start && p.purchase_date <= end)
      .sort((a, b) => (b.purchase_date || '').localeCompare(a.purchase_date || ''));

    const filteredOrders = orders
      .filter((o) => o.created_at >= start && o.created_at <= end)
      .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));

    const saleResult = filteredSales.map((s) => ({
      id: s.id,
      order_id: s.order_id || null,
      order_number: s.order_number || null,
      category_id: s.category_id,
      category_name: catMap.get(Number(s.category_id)) || 'Unknown',
      quantity_sold: s.quantity_sold,
      original_price: s.original_price,
      actual_price: s.actual_price,
      cost_per_piece: round2(s.cost_per_piece),
      profit: round2(s.profit),
      bargain_loss: round2(s.bargain_loss),
      sale_datetime: s.sale_datetime
    }));

    const purResult = filteredPurchases.map((p) => ({
      id: p.id,
      category_id: p.category_id,
      category_name: catMap.get(Number(p.category_id)) || 'Unknown',
      quantity_bought: p.quantity_bought,
      total_paid: p.total_paid,
      cost_per_piece: round2(p.cost_per_piece),
      supplier_name: p.supplier_name,
      purchase_date: p.purchase_date
    }));

    return {
      from_date: fromDate,
      to_date: toDate,
      orders: filteredOrders,
      sales: saleResult,
      purchases: purResult,
      summary: {
        total_revenue: round2(saleResult.reduce((sum, s) => sum + s.actual_price * s.quantity_sold, 0)),
        total_profit: round2(saleResult.reduce((sum, s) => sum + s.profit, 0)),
        total_bargain_loss: round2(saleResult.reduce((sum, s) => sum + s.bargain_loss, 0)),
        total_items_sold: saleResult.reduce((sum, s) => sum + s.quantity_sold, 0),
        total_spent: round2(purResult.reduce((sum, p) => sum + p.total_paid, 0))
      }
    };
  }

  async function handleDashboardToday() {
    const today = istTodayStr();
    const start = `${today}T00:00:00`;
    const end = `${today}T23:59:59.999999`;
    const [allSales, allOrders] = await Promise.all([getAll('sales'), getAll('orders')]);
    const sales = allSales.filter((s) => s.sale_datetime >= start && s.sale_datetime <= end);

    let cashCollectedToday = 0;
    let upiCollectedToday = 0;
    let udhaarGivenToday = 0;
    let udhaarCollectedToday = 0;
    let totalPendingUdhaar = 0;

    for (const o of allOrders) {
      if (o.order_date === today && o.payment_method === 'udhaar') {
        udhaarGivenToday += o.final_amount || 0;
      }
      if (o.udhaar_status === 'unpaid') {
        totalPendingUdhaar += Math.max(0, (o.final_amount || 0) - (o.paid_amount || 0));
      }
      const payments = Array.isArray(o.payments) ? o.payments : [];
      for (const p of payments) {
        if ((p.paid_at || '').slice(0, 10) === today) {
          if (p.method === 'cash') cashCollectedToday += p.amount || 0;
          if (p.method === 'upi') upiCollectedToday += p.amount || 0;
          if (o.payment_method === 'udhaar') udhaarCollectedToday += p.amount || 0;
        }
      }
    }

    return {
      date: today,
      sales_summary: {
        total_revenue: round2(sales.reduce((sum, s) => sum + s.actual_price * s.quantity_sold, 0)),
        total_profit: round2(sales.reduce((sum, s) => sum + s.profit, 0)),
        total_bargain_loss: round2(sales.reduce((sum, s) => sum + s.bargain_loss, 0)),
        total_items_sold: sales.reduce((sum, s) => sum + s.quantity_sold, 0),
        total_sales_count: sales.length,
        cash_collected_today: round2(cashCollectedToday),
        upi_collected_today: round2(upiCollectedToday),
        udhaar_given_today: round2(udhaarGivenToday),
        udhaar_collected_today: round2(udhaarCollectedToday),
        total_pending_udhaar: round2(totalPendingUdhaar)
      }
    };
  }

  async function handleDashboardMonth() {
    const start = `${istMonthStartStr()}T00:00:00`;
    const end = `${istTodayStr()}T23:59:59.999999`;
    const sales = (await getAll('sales')).filter((s) => s.sale_datetime >= start && s.sale_datetime <= end);

    const dailyProfit = {};
    for (const s of sales) {
      const d = (s.sale_datetime || '').slice(0, 10);
      if (!d) continue;
      dailyProfit[d] = (dailyProfit[d] || 0) + s.profit;
    }

    let bestDay = null;
    for (const d of Object.keys(dailyProfit)) {
      if (bestDay === null || dailyProfit[d] > dailyProfit[bestDay]) {
        bestDay = d;
      }
    }

    return {
      month: istMonthLabel(),
      summary: {
        total_revenue: round2(sales.reduce((sum, s) => sum + s.actual_price * s.quantity_sold, 0)),
        total_profit: round2(sales.reduce((sum, s) => sum + s.profit, 0)),
        total_bargain_loss: round2(sales.reduce((sum, s) => sum + s.bargain_loss, 0)),
        total_items_sold: sales.reduce((sum, s) => sum + s.quantity_sold, 0)
      },
      best_day: bestDay ? { date: bestDay, profit: round2(dailyProfit[bestDay]) } : null
    };
  }

  async function handleDashboardStockAlerts() {
    const [stocks, categories] = await Promise.all([getAll('stock'), getAll('categories')]);
    const catMap = new Map(categories.map((c) => [Number(c.id), c]));

    const out = [];
    const low = [];
    const healthy = [];

    for (const st of stocks) {
      const cat = catMap.get(Number(st.category_id));
      if (!cat) continue;
      const item = {
        category: cat.name,
        current_stock: st.quantity,
        avg_cost: round2(st.avg_cost)
      };
      if (st.quantity === 0) out.push(item);
      else if (st.quantity <= 10) low.push(item);
      else healthy.push(item);
    }

    return {
      alerts: {
        out_of_stock: { count: out.length, categories: out },
        low_stock: { count: low.length, categories: low },
        healthy: { count: healthy.length, categories: healthy }
      }
    };
  }

  async function handleDashboardTopCategories() {
    const [categories, sales, stocks] = await Promise.all([
      getAll('categories'),
      getAll('sales'),
      getAll('stock')
    ]);
    const stockMap = new Map(stocks.map((s) => [Number(s.category_id), s]));

    const result = categories.map((cat) => {
      const catSales = sales.filter((s) => Number(s.category_id) === Number(cat.id));
      const st = stockMap.get(Number(cat.id));
      return {
        category: cat.name,
        total_revenue: round2(catSales.reduce((sum, s) => sum + s.actual_price * s.quantity_sold, 0)),
        total_profit: round2(catSales.reduce((sum, s) => sum + s.profit, 0)),
        total_bargain_loss: round2(catSales.reduce((sum, s) => sum + s.bargain_loss, 0)),
        total_items_sold: catSales.reduce((sum, s) => sum + s.quantity_sold, 0),
        current_stock: st ? st.quantity : 0
      };
    });

    result.sort((a, b) => b.total_profit - a.total_profit);
    return { top_categories: result };
  }

  // ── Router: localApiFetch(path, options) ────────────────────
  async function localApiFetch(path, options = {}) {
    try {
      const method = (options.method || 'GET').toUpperCase();
      const body = options.body ? (typeof options.body === 'string' ? JSON.parse(options.body) : options.body) : {};
      const url = new URL(path, 'http://local');
      const pathname = url.pathname;
      const params = url.searchParams;

      // Categories
      if (pathname === '/categories/' || pathname === '/categories') {
        if (method === 'GET') return jsonResponse(await handleGetCategories());
        if (method === 'POST') return jsonResponse(await handleCreateCategory(body));
      }
      const catMatch = pathname.match(/^\/categories\/(\d+)\/?$/);
      if (catMatch) {
        const id = catMatch[1];
        if (method === 'GET') return jsonResponse(await handleGetCategory(id));
        if (method === 'PUT') return jsonResponse(await handleUpdateCategory(id, body));
      }

      // Purchases
      if (pathname === '/purchases/' || pathname === '/purchases') {
        if (method === 'GET') return jsonResponse(await handleGetPurchases());
        if (method === 'POST') return jsonResponse(await handleCreatePurchase(body));
      }

      // Orders
      if (pathname === '/orders/next-number' && method === 'GET') {
        return jsonResponse(await handleGetNextOrderNumber());
      }
      if (pathname === '/orders/udhaar' && method === 'GET') {
        return jsonResponse(await handleGetUdhaarOrders());
      }
      const collectMatch = pathname.match(/^\/orders\/(\d+)\/collect\/?$/);
      if (collectMatch && method === 'POST') {
        return jsonResponse(await handleCollectUdhaar(collectMatch[1], body));
      }
      if ((pathname === '/orders/' || pathname === '/orders') && method === 'POST') {
        return jsonResponse(await handleCreateOrder(body));
      }

      // Sales
      if (pathname === '/sales/history') {
        if (method === 'GET') {
          return jsonResponse(await handleGetSalesHistory(params.get('from_date'), params.get('to_date')));
        }
      }
      if (pathname === '/sales/' || pathname === '/sales') {
        if (method === 'GET') return jsonResponse(await handleGetSalesByDate(params.get('date')));
        if (method === 'POST') return jsonResponse(await handleCreateSale(body));
      }

      // Dashboard
      if (pathname === '/dashboard/today' && method === 'GET') {
        return jsonResponse(await handleDashboardToday());
      }
      if (pathname === '/dashboard/month' && method === 'GET') {
        return jsonResponse(await handleDashboardMonth());
      }
      if (pathname === '/dashboard/stock-alerts' && method === 'GET') {
        return jsonResponse(await handleDashboardStockAlerts());
      }
      if (pathname === '/dashboard/top-categories' && method === 'GET') {
        return jsonResponse(await handleDashboardTopCategories());
      }

      return jsonResponse({ detail: `Not found: ${method} ${pathname}` }, 404);
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonResponse({ detail: err.detail }, err.status);
      }
      return jsonResponse({ detail: err.message || 'Local database error' }, 500);
    }
  }

  // ── Backup & Restore ────────────────────────────────────────
  async function exportShopBackup() {
    const [categories, purchases, sales, stock, orders] = await Promise.all(STORES.map(getAll));
    return {
      app: 'Modern Disposables APP',
      version: 2,
      exported_at: istNowISO(),
      data: { categories, purchases, sales, stock, orders }
    };
  }

  async function importShopBackup(jsonObj) {
    if (!jsonObj || typeof jsonObj !== 'object' || !jsonObj.data || typeof jsonObj.data !== 'object') {
      throw new Error('Invalid backup file format');
    }
    const data = jsonObj.data;
    const requiredStores = ['categories', 'purchases', 'sales', 'stock'];
    for (const storeName of requiredStores) {
      if (!Array.isArray(data[storeName])) {
        throw new Error(`Invalid backup: missing "${storeName}" array`);
      }
    }

    const db = await openDB();
    const tx = db.transaction(STORES, 'readwrite');
    const now = istNowISO();
    const counts = {};

    for (const storeName of STORES) {
      const store = tx.objectStore(storeName);
      await reqToPromise(store.clear());
      const records = Array.isArray(data[storeName]) ? data[storeName] : [];
      for (const rec of records) {
        const copy = { ...rec };
        if (!copy.uuid) copy.uuid = genUuid();
        if (!copy.updated_at) copy.updated_at = now;
        await reqToPromise(store.put(copy));
      }
      counts[storeName] = records.length;
    }

    await txDone(tx);
    return counts;
  }

  global.localApiFetch = localApiFetch;
  global.exportShopBackup = exportShopBackup;
  global.importShopBackup = importShopBackup;
})(window);
