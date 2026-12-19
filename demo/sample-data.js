'use strict';
// Example products, a staff login and a few entries, added when someone sets
// up the demo, so there is something to look at straight away.

const store = require('../src/store');

const STAFF_LOGIN = { username: 'staff', password: 'staff123', display_name: 'Ramesh (staff)' };

// [name, category, box contents, cost, wholesale, retail (₹ per box), stock, alert at]
const PRODUCTS = [
  ['Gold Flake Kings', 'Cigarettes', '50 packs × 20', 4250, 4400, 4600, 20, 5],
  ['Classic Milds', 'Cigarettes', '50 packs × 20', 3900, 4050, 4250, 12, 5],
  ['Navy Cut', 'Cigarettes', '50 packs × 10', 2350, 2450, 2560, 3, 4],
  ['Chaini Khaini', 'Tobacco', '100 pouches', 700, 760, 800, 15, 4],
  ['Baba 120', 'Tobacco', '50 tins', 1150, 1220, 1300, 2, 3],
  ['Dairy Milk Shots', 'Confectionery', '24 jars', 1500.5, 1580, 1650, 8, 4],
  ['Center Fresh', 'Confectionery', '30 jars', 420, 450, 480, 0, 5],
  ['Eclairs', 'Confectionery', '25 jars', 380, 405, 430, 25, 5],
];

const paise = (rupees) => Math.round(rupees * 100);

async function seedSampleData(db, auth, admin) {
  const categories = Object.fromEntries(store.listCategories(db).map((c) => [c.name, c.id]));
  const ids = {};
  for (const [name, cat, box, cost, wholesale, retail, stock, alertAt] of PRODUCTS) {
    const p = store.createProduct(db, {
      name, category_id: categories[cat] || null, box_contents: box,
      cost_paise: paise(cost), wholesale_paise: paise(wholesale), retail_paise: paise(retail),
      opening_stock: stock, reorder_level: alertAt,
    }, admin.id);
    ids[name] = p.id;
  }
  await auth.createUser(db, { ...STAFF_LOGIN, role: 'staff' });
  store.createEntry(db, {
    type: 'purchase', party: 'City Distributors',
    items: [{ product_id: ids['Chaini Khaini'], boxes: 5 }],
  }, admin);
  store.createEntry(db, {
    type: 'sale_wholesale', party: 'Sharma General Store',
    items: [{ product_id: ids['Gold Flake Kings'], boxes: 4 }, { product_id: ids['Dairy Milk Shots'], boxes: 2 }],
  }, admin);
  store.createEntry(db, { type: 'sale_retail', items: [{ product_id: ids.Eclairs, boxes: 1 }] }, admin);
}

module.exports = { seedSampleData, STAFF_LOGIN, PRODUCTS };
