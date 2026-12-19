# Stock Book

A stock and price tracker for a cigarette, tobacco and confectionery wholesale business.
It replaces the stock notebook. It works in the browser on phones and laptops, and the whole family and staff share the same data.

## What it does

- **Products** each have three prices **per box**: **cost price** (what you bought at), **wholesale price** and **retail price**. It shows your margin on each.
- **Stock is kept in whole boxes.** No loose pieces.
- **New entry** screen, one bill at a time with as many products as needed:
  - **Sell wholesale** / **Sell retail**: prices fill in by themselves and can be changed for a negotiated price. It shows the bill total. It will not sell more boxes than you have.
  - **Stock in**: boxes received from a supplier. An admin can enter a new cost price and update the product in one step.
  - **Correct count** (admin only): type the number of boxes on the shelf and the app records the difference (for damage, expiry or a monthly count).
- **Nothing is ever erased.** A wrong entry is *cancelled*: the stock goes back and the entry stays in the history marked "Cancelled". Every entry shows who made it and when.
- **Price history**: every change to a cost, wholesale or retail price is saved with the date and who changed it.
- **Low-stock alerts**: give each product an alert level, for example 5 boxes.
- **Reports** (admin): stock value at cost, wholesale and retail prices; and sales, cost and **profit** for today, this week, this month or any dates.
- **People and permissions**:
  - **Admin** (owner and family): everything.
  - **Staff**: see stock and selling prices, record sales and stock in, and cancel *their own* entry within 30 minutes. **Staff never see cost prices, profit or reports.**
- **Backups**: a copy of all data is saved automatically every day (the last 30 days are kept). An admin can also download a full backup or Excel-friendly CSV files from **More → Your data**.

No GST billing and no credit (udhaar) tracking, as asked.

## Try the demo in your browser

**<https://vedantkasat.github.io/stock-book/>**

This is a demo version that runs entirely in your browser: nothing is installed and there is no server.
When you set it up, it adds example products, a few sales and a staff login (`staff` / `staff123`) so you can try everything.

- Data is saved **only in that browser on that device**. A phone and a laptop each have their own separate demo, so they don't share stock.
- **Reset demo** (top of the screen) deletes the demo data and starts again.
- Spreadsheet downloads and backups are only in the real app.
- Use it to try the app, **not for real stock**. Clearing the browser's data deletes it.

It is rebuilt and published automatically every time `main` changes (`.github/workflows/pages.yml`), after the tests pass.
To turn it on the first time, the repository must be **public** (or on a paid GitHub plan); then go to **Settings → Pages** and choose **Source: GitHub Actions**.

## How to run it

It needs **Node.js 22.13 or newer** (free from <https://nodejs.org>, choose "LTS"). Nothing else needs installing.

### Option A: on the shop computer, phones on the shop Wi-Fi (simplest, free)

1. Install Node.js on the computer that stays in the shop.
2. Download this repository onto it (on GitHub: **Code → Download ZIP**, then unzip it). The folder is called `stock-book`.
3. Start the app:
   - **Windows:** double-click `start-windows.bat` inside the `stock-book` folder.
   - **Mac:** open the **Terminal** app, type `cd ` (with a space), drag the `stock-book` folder into the Terminal window, press Enter, then type `npm start` and press Enter.
4. **Windows only:** the first time, Windows asks about the firewall. Tick **Private networks** and click **Allow**. If you choose the wrong option, phones cannot connect.
5. The window shows the addresses to use, for example:
   ```
   Stock Book is running.
     On this computer:  http://localhost:3000
     On phones (same Wi-Fi): http://192.168.1.20:3000
   ```
   Always use the addresses **your** window shows; the numbers may differ from this example.
6. On the computer, open the "On this computer" address in a browser. The first time, it asks you to **create the admin account**.
7. On each phone (connected to the shop Wi-Fi), open the "On phones" address in Chrome or Safari, then use **Add to Home screen** so it opens like an app.

Keep the window open while the shop is working. Phones work only on the shop Wi-Fi, and only while that computer is on.

**If the phones stop connecting** (for example after the Wi-Fi router restarts): look at the window on the computer again. The "On phones" address may have changed; open the new one on each phone and add it to the Home screen again.
To stop this happening, ask whoever set up your router to give the shop computer a fixed address.

**If the window says `'node' is not recognized`:** Node.js is not installed. Install it from <https://nodejs.org> (choose "LTS"), then double-click `start-windows.bat` again.

### Option B: on a cloud server (works from anywhere, small monthly cost)

Use any host that can run a Docker container **with a permanent disk (volume)**, for example a small VPS, Railway, or Fly.io:

```
docker build -t stock-book .
docker run -d -p 3000:3000 -v stock-data:/data -e SECURE_COOKIES=1 --restart unless-stopped stock-book
```

- Mount the permanent disk at `/data`. **Without a permanent disk the data is lost** when the server restarts.
- Put it behind **HTTPS** (most hosts do this for you) and keep `SECURE_COOKIES=1`.

### Settings (optional)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Port to listen on |
| `DB_FILE` | `data/stock.db` | Where all data is kept |
| `BACKUP_DIR` | `data/backups` | Where daily backups go |
| `BACKUP_KEEP` | `30` | How many daily backups to keep |
| `SECURE_COOKIES` | off | Set to `1` when served over HTTPS |

## Backups: please read

All data lives in one file, `data/stock.db`. Daily copies go to `data/backups/`.
**Copies on the same computer do not help if that computer dies or is stolen.** Once a week, an admin should tap
**More → Your data → Full backup** and keep the file somewhere else (e-mail it to yourself, Google Drive, or a pen drive).

To restore: stop the app, replace `data/stock.db` with the backup file (rename it to `stock.db`), then start the app again.

## First steps after setup

1. **More → Categories**: Cigarettes, Tobacco and Confectionery already exist. Add more if needed.
2. **Stock → + Add product** for each product, with its three prices and the boxes you have now (opening stock).
3. **More → + Add person** for each family member (role *Admin*) and staff member (role *Staff*). Tell each person their username and password.

## For developers

- Plain Node.js with no dependencies: `node:http` and the built-in `node:sqlite`. The front end is plain JavaScript with no build step.
- Money is stored as whole paise (integers) and stock as whole boxes, so there are no rounding errors.
- `products.stock_boxes` always equals the sum of that product's movements; `GET /api/health` checks this.
- Each entry is saved in one database transaction: either the whole bill saves or none of it does.
- Security: scrypt password hashing; HttpOnly SameSite=Strict session cookies; JSON-only writes (blocks cross-site form posts); login rate limit; strict Content-Security-Policy; all text shown with `textContent`; CSV exports guarded against spreadsheet formulas.

```
src/db.js        opens the database file (server)
src/store.js     products, prices, entries, reports (business rules)
src/auth.js      users, passwords, sessions (crypto-node.js: password hashing)
src/server.js    HTTP API + static files
src/backup.js    daily backups
src/routes.js    the API routes (shared by the server and the demo)
src/schema.js    tables (shared by the server and the demo)
public/          the web app (index.html, app.js, style.css, money.js)
demo/            browser-only demo: sql.js database, browser crypto, sample data
scripts/         build-demo.js (builds the GitHub Pages demo)
test/            API, money and backup tests; test/e2e/ browser test
```

Tests:

```
npm test            # API / unit tests
```

The browser test (an admin on a laptop and staff on a phone) needs Playwright and its Chromium browser, which are only used for testing. Install them once, then run the test:

```
npm i --no-save playwright
npx playwright install chromium
npm run test:e2e
```

`--no-save` keeps `package.json` unchanged, so the test tools don't show up as changed files.

The browser demo (GitHub Pages) has its own tests and build:

```
npm i --no-save sql.js@1.17.0     # the in-browser database, once
npm run build:demo                # builds the demo into _site/
npm run test:demo                 # browser test of the demo (also needs Playwright, above)
```

With sql.js installed, `npm test` also checks the demo's database code (39 tests).
