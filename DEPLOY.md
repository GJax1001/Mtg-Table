# Putting The Table online (free, with Render)

This gives you a web address like `https://the-table-xyz.onrender.com`. Anyone can open it, create a match, and send the code or invite link to friends. Nobody has to run anything on their own computer, and firewalls and school Wi‑Fi stop being a problem.

You need two free accounts: **GitHub** (stores the project files) and **Render** (runs the server). This takes about 15 minutes the first time.

---

## Part 1: Put the project on GitHub

1. Go to **github.com** and sign up (or sign in).
2. Click the **+** in the top-right corner and choose **New repository**.
   - **Repository name:** `the-table` (or anything you like)
   - Choose **Public** or **Private**. Both work with Render.
   - Leave everything else as it is and click **Create repository**.
3. On the next page, click the link that says **uploading an existing file**.
4. Open the unzipped `mtg-table` folder on your computer. Select everything **inside** it **except** `node_modules` and `data` (if those exist), and drag it all into the GitHub page. That should be:
   - `public` (the whole folder)
   - `server.js`
   - `package.json`
   - `package-lock.json`
   - `README.md`
   - `DEPLOY.md`
   - `.gitignore` (this file may be hidden. If you can't see it, that's fine; skip it.)
5. Wait for the files to finish uploading, then click **Commit changes** at the bottom.

Check: your repository page should list `public`, `server.js` and `package.json` at the top level, not inside another `mtg-table` folder. If they ended up inside a folder, delete the repository (Settings → bottom of the page) and upload again, dragging the *contents* of the folder rather than the folder itself.

---

## Part 2: Run it on Render

1. Go to **render.com** and click **Get Started**. Signing up **with your GitHub account** is easiest, because it connects the two.
2. In the Render dashboard, click **New +** → **Web Service**.
3. Choose your `the-table` repository. If it isn't listed, click the option to configure or connect GitHub and give Render access to that repository.
4. Fill in the settings:
   - **Name:** anything you like. It becomes part of your web address.
   - **Language / Runtime:** Node
   - **Branch:** main
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** **Free**
5. Click **Create Web Service** (or **Deploy**). Render shows a log while it builds; after a minute or two it should say **Live**.
6. Your address is shown at the top of the page, like `https://the-table-xyz.onrender.com`. Open it, type your name, press **Create a match**, and use **Copy invite link** in the lobby to send it to friends.

---

## Things to know about the free plan

- **It falls asleep.** After 15 minutes with nobody using it, Render pauses the server. The next person to open the site waits while it wakes up (usually under a minute; occasionally longer). Once it's awake, a match in progress keeps it awake.
- **Sleeping wipes stored things.** Each time it sleeps, restarts or you upload changes, the server forgets unfinished matches, the deck library and win counts. Re-adding a deck by Archidekt link only takes a few seconds. If that gets annoying, the next step is connecting your Firebase account to store the library and wins permanently.
- **Archidekt links:** if a deck link fails, paste the deck's text export instead. That always works.

---

## Updating the site later

When I send you a new version:

1. Open your repository on GitHub and click **Add file** → **Upload files**.
2. Drag in the changed files (or everything again). Files with the same name are replaced.
3. Click **Commit changes**.

Render notices the change and redeploys automatically within a couple of minutes. You can watch it in the Render dashboard under **Events**. Redeploying restarts the server, so don't update in the middle of a game.

---

## If something goes wrong

- **The Render log shows an error during build:** make sure `package.json` is at the top level of the repository (see the check in Part 1).
- **The page loads but says it lost connection:** the server may be waking up. Wait 30–60 seconds and refresh.
- **"No match found with that code":** the server probably went to sleep or restarted, which ends matches. Create a new one.

## Playing locally still works

Nothing about putting it online changes the local version. You can still run `npm install` and `npm start` (or `npm.cmd …` in PowerShell) on your own computer and play over your Wi‑Fi exactly as before.
